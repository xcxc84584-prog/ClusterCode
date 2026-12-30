// Leaf adapter: fixed, parameterized PostgreSQL statements; no client-supplied SQL.
import {fail} from '../../contracts/primitives.mjs';
const schema=[
  'CREATE SCHEMA IF NOT EXISTS cluster_code',
  'CREATE TABLE IF NOT EXISTS cluster_code.identity (singleton boolean PRIMARY KEY CHECK(singleton), storage_group text NOT NULL)',
  'CREATE TABLE IF NOT EXISTS cluster_code.records (shard integer NOT NULL, namespace text NOT NULL, key text NOT NULL, value jsonb NOT NULL, expires bigint, PRIMARY KEY(shard,namespace,key))',
  'CREATE TABLE IF NOT EXISTS cluster_code.backups (id text PRIMARY KEY, manifest jsonb NOT NULL, payload jsonb NOT NULL, created bigint NOT NULL)'
];
const upsert='INSERT INTO cluster_code.records(shard,namespace,key,value,expires) VALUES($1,$2,$3,$4::jsonb,$5) ON CONFLICT(shard,namespace,key) DO UPDATE SET value=excluded.value,expires=excluded.expires';
const remove='DELETE FROM cluster_code.records WHERE shard=$1 AND namespace=$2 AND key=$3';
export function createNeonAdapter({resolveSecret=name=>process.env[name],loadDriver=()=>import('@neondatabase/serverless'),controlPlane,verifyReplica=controlPlane?.verifyReplica??(async()=>false)}={}){
  async function connect(node){
    const secret=resolveSecret(node.credential);
    let url;try{url=new URL(secret);}catch{fail('CREDENTIAL_UNAVAILABLE','Neon connection reference unavailable.');}
    if(!['postgres:','postgresql:'].includes(url.protocol)||!url.hostname.endsWith('.neon.tech')||!url.username||!url.password||url.searchParams.get('sslmode')==='disable')fail('INVALID_CREDENTIAL','Expected a Neon TLS connection string.');
    const endpoint=url.hostname.replace(/-pooler(?=\.)/,'');
    if(endpoint!==node.endpoint)fail('ENDPOINT_MISMATCH','Connection does not match the registered endpoint.');
    try{const {neon}=await loadDriver();return neon(secret,{fetchOptions:{signal:AbortSignal.timeout(15000)}});}
    catch{fail('DRIVER_UNAVAILABLE','Neon driver could not be initialized.');}
  }
  async function run(node,work){
    const sql=await connect(node);
    try{return await work(sql);}
    catch(e){if(e.code==='STORAGE_IDENTITY_MISMATCH'||e.code==='BACKUP_LIMIT'||e.code==='ROLE_MISMATCH'||e.code==='TARGET_NOT_EMPTY')throw e;fail('DATABASE_REQUEST_FAILED','Neon operation failed or commit outcome is unknown. Do not blindly retry writes.');}
  }
  async function verifiedReplica(node,primary){if(!primary)return false;let a,b;try{a=new URL(resolveSecret(node.credential));b=new URL(resolveSecret(primary.credential));}catch{return false;}return a.pathname===b.pathname&&await verifyReplica(node,primary);}
  const statement=(sql,shard,op)=>op.type==='delete'?sql.query(remove,[shard,op.namespace,op.key]):sql.query(upsert,[shard,op.namespace,op.key,JSON.stringify(op.value),op.expires??null]);
  return {
    capabilities:['health','managed-storage','transaction','snapshot','logical-backup','read-replica','ttl',...(controlPlane?['topology-discovery']:[])],
    ...(controlPlane?{discoverTopology:node=>controlPlane.discoverTopology(node)}:{}),
    async validate(node,{primary}={}){if(node.role==='replica'&&!await verifiedReplica(node,primary))fail('REPLICA_UNVERIFIED','Replica branch membership requires trusted provider topology verification.');return run(node,async sql=>{
      const [role]=await sql.query("SELECT current_setting('transaction_read_only') AS readonly");
      if((role.readonly==='on')!==(node.role==='replica'))fail('ROLE_MISMATCH','Database role differs from registration.');
      if(node.role==='primary')await sql.transaction([...schema.map(q=>sql.query(q)),sql.query('INSERT INTO cluster_code.identity(singleton,storage_group) VALUES(true,$1) ON CONFLICT DO NOTHING',[node.group])]);
      const [identity]=await sql.query('SELECT storage_group FROM cluster_code.identity WHERE singleton=true');
      if(identity?.storage_group!==node.group)fail('STORAGE_IDENTITY_MISMATCH','Database belongs to another storage group.');
      return {usedBytes:Number((await sql.query('SELECT pg_database_size(current_database())::text AS bytes'))[0].bytes),capacityBytes:null};
    });},
    async health(node,{primary}={}){if(node.role==='replica'&&!await verifiedReplica(node,primary))fail('REPLICA_UNVERIFIED','Replica branch membership requires trusted provider topology verification.');return run(node,async sql=>{
      const [row]=await sql.query("SELECT storage_group,current_setting('transaction_read_only') AS readonly,pg_database_size(current_database())::text AS bytes FROM cluster_code.identity WHERE singleton=true");
      if(row?.storage_group!==node.group)fail('STORAGE_IDENTITY_MISMATCH','Storage group changed.');
      if((row.readonly==='on')!==(node.role==='replica'))fail('ROLE_MISMATCH','Database role changed.');
      return {usedBytes:Number(row.bytes),capacityBytes:null};
    });},
    read:(node,shard,namespace,key,now)=>run(node,async sql=>(await sql.query('SELECT value FROM cluster_code.records WHERE shard=$1 AND namespace=$2 AND key=$3 AND (expires IS NULL OR expires>$4)',[shard,namespace,key,now]))[0]??null),
    write:(node,shard,ops)=>run(node,async sql=>{await sql.transaction(ops.map(op=>statement(sql,shard,op)));return {committed:true,count:ops.length};}),
    purge:(node,now)=>run(node,async sql=>{const [r]=await sql.query('WITH expired AS (SELECT shard,namespace,key FROM cluster_code.records WHERE expires<=$1 LIMIT 1000), gone AS (DELETE FROM cluster_code.records r USING expired e WHERE (r.shard,r.namespace,r.key)=(e.shard,e.namespace,e.key) RETURNING 1) SELECT count(*)::int AS count FROM gone',[now]);return r.count;}),
    snapshot:(node,shard)=>run(node,async sql=>{
      // Guard the aggregate before fetching data, including against oversized individual values.
      const [size]=await sql.query('SELECT count(*)::int AS count,coalesce(sum(octet_length(value::text)+octet_length(namespace)+octet_length(key)+128),0)::text AS bytes FROM cluster_code.records WHERE shard=$1',[shard]);
      if(size.count>10000||Number(size.bytes)>4000000)fail('BACKUP_LIMIT','Shard exceeds V1 snapshot limit.');
      return sql.query('SELECT namespace,key,value,expires::text AS expires FROM cluster_code.records WHERE shard=$1 ORDER BY namespace COLLATE "C",key COLLATE "C"',[shard]);
    }),
    importShard:(node,shard,rows)=>run(node,async sql=>{
      // Single SQL statement, insert only into an empty shard. Conflict aborts the entire transaction.
      const [r]=await sql.query('WITH inserted AS (INSERT INTO cluster_code.records(shard,namespace,key,value,expires) SELECT $1,x.namespace,x.key,x.value,x.expires FROM jsonb_to_recordset($2::jsonb) AS x(namespace text,key text,value jsonb,expires bigint) WHERE NOT EXISTS (SELECT 1 FROM cluster_code.records WHERE shard=$1) RETURNING 1) SELECT count(*)::int AS count FROM inserted',[shard,JSON.stringify(rows)]);
      if(r.count!==rows.length)fail('TARGET_NOT_EMPTY','Target shard already contains records.');
    }),
    saveBackup:(node,id,manifest,payload)=>run(node,sql=>sql.query('INSERT INTO cluster_code.backups(id,manifest,payload,created) VALUES($1,$2::jsonb,$3::jsonb,$4)',[id,JSON.stringify(manifest),JSON.stringify(payload),manifest.created])),
    loadBackup:(node,id)=>run(node,async sql=>(await sql.query('SELECT manifest,payload FROM cluster_code.backups WHERE id=$1',[id]))[0]??null),
    listBackups:(node,limit)=>run(node,sql=>sql.query('SELECT id,manifest FROM cluster_code.backups ORDER BY created DESC,id LIMIT $1',[limit])),
    deleteBackup:(node,id)=>run(node,sql=>sql.query('DELETE FROM cluster_code.backups WHERE id=$1',[id])),
    close:async()=>{} // HTTP driver has no retained socket pool.
  };
}
