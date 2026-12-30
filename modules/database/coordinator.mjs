import {createHash,randomUUID} from 'node:crypto';
import {fail,paginate} from '../../contracts/primitives.mjs';
import {createRouting,defaults,shardOf} from '../../dcam/address/routing.mjs';
import {createMaintenance} from './maintenance.mjs';
import {createTopologyStore} from '../../dcam/address/topology-store.mjs';

const clusters=['DB01','DB02','DB03'],copy=structuredClone;
const own=(o,k)=>Object.hasOwn(o,k)?o[k]:undefined;
const validId=v=>typeof v==='string'&&/^[a-z][a-z0-9-]{0,63}$/.test(v)&&!['constructor','prototype'].includes(v);
const cluster=v=>{if(!clusters.includes(String(v).toUpperCase()))fail('INVALID_CLUSTER','Unknown cluster.');return String(v).toUpperCase();};
const shardKey=(c,id)=>c+':'+id;
const integer=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
const shardId=v=>{if(!integer(v,0,255))fail('INVALID_SHARD','Shard must be 0–255.');return v;};
const goodKey=v=>typeof v==='string'&&v.length>0&&v.length<=256&&!v.includes('\0');
const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
const digest=rows=>createHash('sha256').update(JSON.stringify(canonical(rows))).digest('hex');
const normalizeRows=rows=>rows.map(r=>({namespace:r.namespace,key:r.key,value:r.value,expires:r.expires===null?null:String(r.expires)})).sort((a,b)=>a.namespace<b.namespace?-1:a.namespace>b.namespace?1:a.key<b.key?-1:a.key>b.key?1:0);
const retentionDefaults={keep:2,maxAgeHours:168,intervalMinutes:0};
export const emptyTopology=()=>({revision:0,nodes:{},shards:{},backups:{},routing:copy(defaults),retention:copy(retentionDefaults)});
const range=(min,max)=>v=>integer(v,min,max);
export const parameterGroups=[
 {group:'database.routing',get:'routing.status',set:'routing.configure',fields:[
  ['maxActive','maxactive',defaults.maxActive,range(1,64),'Maximum active requests per node'],
  ['globalMaxActive','globalmaxactive',defaults.globalMaxActive,range(1,8192),'Maximum concurrent requests across this coordinator'],
  ['healthMaxAge','healthms',defaults.healthMaxAge,range(1000,3600000),'Health freshness in milliseconds'],
  ['breakerMs','breakerms',defaults.breakerMs,range(1000,3600000),'Circuit breaker cooldown in milliseconds'],
  ['maxFailures','failures',defaults.maxFailures,range(1,100),'Consecutive failures before opening circuit'],
  ['weights','weights',defaults.weights,v=>Array.isArray(v)&&v.length===4&&v.every(range(0,100))&&v.some(Boolean),'Capacity, concurrency, latency and failure weights']]},
 {group:'database.backup',get:'backup.policy.get',set:'backup.policy.configure',fields:[
  ['keep','keep',retentionDefaults.keep,range(1,100),'Minimum retained ready backups per scope'],
  ['maxAgeHours','maxagehours',retentionDefaults.maxAgeHours,range(1,87600),'Retention age threshold in hours'],
  ['intervalMinutes','intervalminutes',retentionDefaults.intervalMinutes,v=>v===0||range(5,43200)(v),'Backup due-plan interval, zero disables']]}
];
function checkConfig(c){if(!c||!parameterGroups[0].fields.every(([key,,,valid])=>valid(key==='globalMaxActive'&&!Object.hasOwn(c,key)?defaults.globalMaxActive:c[key])))fail('INVALID_CONFIG','Invalid routing configuration.');}
function checkNode(n){
  if(!validId(n.id)||!validId(n.provider)||!validId(n.group)||!clusters.includes(n.cluster)||!['primary','replica'].includes(n.role)||!['pending','online','draining'].includes(n.status)||typeof n.endpoint!=='string'||!/^[a-z0-9][a-z0-9.-]{0,252}$/.test(n.endpoint)||typeof n.credential!=='string'||!/^DATABASE_URL(?:_[A-Z0-9_]{1,64})?$/.test(n.credential))fail('INVALID_NODE','Invalid node metadata or credential reference.');
  for(const name of ['project','branch','compute'])if(n[name]!==undefined&&!validId(n[name]))fail('INVALID_NODE','Invalid provider topology identifier.');
  if(n.cluster!=='DB02'&&n.role==='replica')fail('INVALID_NODE','Replica role is supported only in DB02.');
}
function checkRetention(r){if(!r||!parameterGroups[1].fields.every(([key,,,valid])=>valid(r[key])))fail('INVALID_CONFIG','Invalid backup retention/schedule policy.');}
function validateState(s){
  if(!s||!integer(s.revision,0,Number.MAX_SAFE_INTEGER)||!s.nodes||!s.shards||!s.backups||Object.keys(s.nodes).length>128||Object.keys(s.shards).length>512||Object.keys(s.backups).length>128)fail('INVALID_STATE','Invalid topology.');
  checkConfig(s.routing);checkRetention(s.retention??retentionDefaults);const endpoints=new Set(),groups=new Map();
  for(const [id,n] of Object.entries(s.nodes)){checkNode(n);if(id!==n.id||endpoints.has(n.endpoint))fail('INVALID_STATE','Duplicate endpoint.');endpoints.add(n.endpoint);const g=groups.get(n.group);if(g&&(g.cluster!==n.cluster||g.provider!==n.provider||g.primary&&n.role==='primary'))fail('INVALID_STATE','Storage group conflict.');groups.set(n.group,{cluster:n.cluster,provider:n.provider,primary:g?.primary||n.role==='primary'});}
  for(const [k,id] of Object.entries(s.shards)){const n=own(s.nodes,id),[c,sh]=k.split(':');if(!n||n.role!=='primary'||!['DB01','DB02'].includes(c)||n.cluster!==c||!/^\d{1,3}$/.test(sh)||!integer(Number(sh),0,255)||k!==shardKey(c,Number(sh)))fail('INVALID_STATE','Invalid shard route.');}
  for(const [id,b] of Object.entries(s.backups)){if(id!==b.id||own(s.nodes,b.node)?.cluster!=='DB03'||!integer(b.created,0,Number.MAX_SAFE_INTEGER)||!['pending','ready','deleting','missing','corrupt'].includes(b.status??'ready')||!/^([a-f0-9]{64})$/.test(b.checksum)||!integer(b.count,0,10000)||b.shard!==null&&!integer(b.shard,0,255))fail('INVALID_STATE','Invalid backup index.');}
}
export function createCoordinator({adapters,initial=emptyTopology(),persist=()=>{},topologyStore,audit=()=>{},now=Date.now,healthIntervalMs=5000}){
  const store=createTopologyStore({initial,...(topologyStore??{compareAndSwap:persist})});
  validateState(store.snapshot());let topology=store.snapshot();const maintenance=createMaintenance();
  let routing=createRouting({now,config:topology.routing});
  const node=id=>{const n=own(topology.nodes,id);if(!n)fail('UNKNOWN_NODE','Node not registered.');return n;};
  const adapter=(n,...caps)=>adapters.requireCapabilities(n.provider,...caps);
  const supports=(n,caps)=>{try{adapter(n,...caps);return true;}catch(error){if(error.code==='UNKNOWN_PROVIDER'||error.code==='CAPABILITY_UNAVAILABLE')return false;throw error;}};
  function update(next){next.revision=topology.revision+1;validateState(next);store.commit(next,topology.revision);topology=next;}
  function revision(args){if(args.confirm!==true)fail('CONFIRM_REQUIRED','Add -Confirm.');if(args.revision!==topology.revision)fail('REVISION_CONFLICT','Refresh topology revision.');}
  function event(operation,outcome,details={}){try{audit({event:'database.'+operation,ts:new Date(now()).toISOString(),outcome,...details});}catch{/* logging must not turn a committed write into a failure */}}
  async function lock(work,{recovery=false,scopes=['*']}={}){if(!recovery)store.assertWritable();return maintenance.edit(scopes,work);}
  function view(n){const {credential,...metadata}=n;return {...metadata,observation:routing.state(n.id)};}
  const page=(rows,args)=>({...paginate(rows,args,String(topology.revision)),revision:topology.revision});
  function selectNodes(c){return Object.values(topology.nodes).filter(n=>n.cluster===c);}
  function filterRows(rows,args){return rows.filter(n=>(!args.id||args.id.includes(n.id))&&(!args.cluster||args.cluster.map(x=>String(x).toUpperCase()).includes(n.cluster))&&(!args.search||n.id.includes(args.search.toLowerCase())));}
  async function probe(n,validate=false){try{const primary=n.role==='replica'?selectNodes('DB02').find(r=>r.group===n.group&&r.role==='primary'&&r.status!=='pending'):undefined;if(n.role==='replica'&&!primary)fail('REPLICA_UNVERIFIED','Validated group primary required.');const observation=await adapter(n)[validate?'validate':'health'](n,{primary});if(!observation||typeof observation!=='object'||Array.isArray(observation))fail('DATABASE_REQUEST_FAILED','Provider returned no health observation.');routing.health(n.id,observation);event('health','ok',{node:n.id});return view(n);}catch(e){routing.health(n.id,null);event('health','failed',{node:n.id,code:e.code??'ERROR'});throw e;}}
  async function inspectNode(id,work){const n=node(id),release=maintenance.acquireProbe(n.cluster);if(!release)fail('DATABASE_BUSY','Node scope is under maintenance.');try{return await work(n);}finally{release();}}
  function choose(c,caps=[]){const counts=new Map();for(const id of Object.values(topology.shards))counts.set(id,(counts.get(id)??0)+1);const n=routing.choose(selectNodes(c).filter(n=>n.role==='primary'&&supports(n,caps)).map(n=>({...n,assigned:counts.get(n.id)??0})),{write:true});if(!n)fail('NO_ELIGIBLE_NODE','No healthy writable node; validate or refresh nodes.');return node(n.id);}
  function placement(c,s,allocate,caps=[]){const k=shardKey(c,s),id=own(topology.shards,k);if(id)return node(id);if(!allocate)return null;const n=choose(c,caps),next=copy(topology);next.shards[k]=n.id;update(next);return n;}
  function admission(c,s){maintenance.assertData(shardKey(c,s));if(maintenance.status().active>=(topology.routing.globalMaxActive??defaults.globalMaxActive))fail('BACKPRESSURE','Global request limit reached.');}
  async function run(n,s,work,{write=false}={}){store.assertWritable();admission(n.cluster,s);if(!routing.eligible(n,{write}))fail('NODE_UNAVAILABLE','Pinned node is not currently eligible; refresh health.');const release=maintenance.acquireData(shardKey(n.cluster,s));try{return await routing.run(n,work);}finally{release();}}
  function dataArgs(a,principal){
    const c=cluster(a.cluster??'DB02');if(c==='DB03')fail('PERMISSION_DENIED','Backup cluster is not a business store.');
    const namespace=principal?'extension:'+principal.id:a.namespace;
    if(!goodKey(namespace)||!goodKey(a.key))fail('INVALID_REQUEST','Valid namespace and key required.');
    return {c,namespace,key:a.key,s:shardOf(namespace,a.key)};
  }
  async function read(a,principal,traceId){store.assertWritable();if(a.consistency!==undefined&&!['strong','eventual'].includes(a.consistency))fail('INVALID_REQUEST','Invalid consistency.');const {c,namespace,key,s}=dataArgs(a,principal);maintenance.assertData(shardKey(c,s));const primary=placement(c,s,false);if(!primary)return {found:false};
    let n=primary;if(a.consistency==='eventual'&&c==='DB02')n=routing.choose(selectNodes(c).filter(r=>r.group===primary.group&&r.role==='replica'&&supports(r,['managed-storage','read-replica'])))??primary;
    const attempt=async target=>{try{const row=await run(target,s,()=>adapter(target,'managed-storage').read(target,s,namespace,key,now()));event('read','ok',{node:target.id,cluster:c,provider:target.provider,shard:s,traceId});return row?{found:true,value:row.value}:{found:false};}catch(e){event('read','failed',{node:target.id,cluster:c,provider:target.provider,shard:s,traceId,code:e.code??'ERROR'});throw e;}};
    try{return await attempt(n);}catch(e){
      // Only a side-effect-free eventual read can retry against its own primary.
      // Never redirect a pinned write or a strong read to unrelated storage.
      if(n.id===primary.id||!['DATABASE_REQUEST_FAILED','NODE_UNAVAILABLE','UNKNOWN_PROVIDER','CAPABILITY_UNAVAILABLE'].includes(e.code))throw e;
      const pinned=placement(c,s,false);
      if(pinned?.id!==primary.id)throw e;
      event('read.fallback','attempt',{node:n.id,target:primary.id,cluster:c,shard:s,traceId,code:e.code});
      return attempt(primary);
    }}
  async function write(a,principal,kind='put',traceId){
    store.assertWritable();
    if(!['put','delete','batch'].includes(kind))fail('INVALID_REQUEST','Use put or delete.');
    const requests=kind==='batch'?a.operations:[{...a,type:kind}];if(!Array.isArray(requests)||!requests.length||requests.length>100)fail('INVALID_REQUEST','Use 1–100 operations.');
    let route;const ops=requests.map(r=>{const d=dataArgs({...a,...r},principal);if(route&&(route.c!==d.c||route.s!==d.s))fail('CROSS_SHARD_TRANSACTION','Transactions must stay within one shard.');route=d;if(!['put','delete'].includes(r.type))fail('INVALID_REQUEST','Unknown operation.');
      let value;if(r.type==='put'){try{value=JSON.stringify(r.value);}catch{}if(value===undefined||Buffer.byteLength(value)>65536)fail('INVALID_REQUEST','Value must be JSON and at most 64 KiB.');}
      if(d.c==='DB01'&&r.type==='put'&&!integer(r.ttlMs,1000,86400000))fail('INVALID_TTL','DB01 writes require TTL 1 second–24 hours.');
      if(d.c==='DB02'&&r.ttlMs!==undefined)fail('INVALID_TTL','DB02 does not accept expiration.');
      return {namespace:d.namespace,key:d.key,type:r.type,...(r.type==='put'?{value:JSON.parse(value),expires:d.c==='DB01'?now()+r.ttlMs:null}:{})};
    });
    if(Buffer.byteLength(JSON.stringify(ops))>1000000)fail('REQUEST_LIMIT','Batch exceeds 1 MB.');
    const required=['managed-storage',...(ops.length>1?['transaction']:[])];
    admission(route.c,route.s);const n=placement(route.c,route.s,ops.some(o=>o.type==='put'),required);if(!n)return {committed:true,count:0};
    try{const result=await run(n,route.s,()=>adapter(n,...required).write(n,route.s,ops),{write:ops.some(o=>o.type==='put')});event('write','ok',{node:n.id,cluster:route.c,provider:n.provider,shard:route.s,traceId,count:ops.length});return result;}catch(e){event('write','failed',{node:n.id,cluster:route.c,provider:n.provider,shard:route.s,traceId,code:e.code??'ERROR'});throw e;}
  }
  async function snapshot(n,s){const raw=await adapter(n,'snapshot').snapshot(n,s);if(!Array.isArray(raw)||raw.length>10000)fail('BACKUP_LIMIT','Snapshot exceeds V1 bounds.');const keys=new Set();for(const r of raw){if(!r||!goodKey(r.namespace)||!goodKey(r.key)||shardOf(r.namespace,r.key)!==s||!Object.hasOwn(r,'value')||r.expires!==null&&(!/^\d+$/.test(String(r.expires))||!integer(Number(r.expires),0,Number.MAX_SAFE_INTEGER)))fail('INVALID_RESPONSE','Invalid shard snapshot record.');const k=JSON.stringify([r.namespace,r.key]);if(keys.has(k))fail('INVALID_RESPONSE','Duplicate snapshot key.');keys.add(k);}const rows=normalizeRows(raw);if(Buffer.byteLength(JSON.stringify(rows))>4000000)fail('BACKUP_LIMIT','Snapshot exceeds V1 bounds.');return rows;}
  async function copyVerified(target,s,rows){const existing=await snapshot(target,s);if(existing.length&&digest(existing)!==digest(rows))fail('TARGET_NOT_EMPTY','Target contains different data.');if(!existing.length&&rows.length)await adapter(target,'snapshot').importShard(target,s,rows);if(digest(await snapshot(target,s))!==digest(rows))fail('CHECKSUM_MISMATCH','Target verification failed.');}
  function backupRef(id){const b=own(topology.backups,id);if(!b)fail('UNKNOWN_BACKUP','Backup not indexed.');return b;}
  const backupState=b=>b.status??'ready';
  const checksum=(manifest,payload)=>{const {checksum:_,...metadata}=manifest;return digest({manifest:metadata,payload});};
  async function fetchBackup(b){return adapter(node(b.node),'logical-backup').loadBackup(node(b.node),b.id);}
  function validateBackup(b,loaded){
    const m=loaded?.manifest;
    if(!m||!Array.isArray(loaded.payload)||m.id!==b.id||m.node!==b.node||m.shard!==b.shard||m.created!==b.created||m.count!==b.count||m.checksum!==b.checksum)fail('CHECKSUM_MISMATCH','Backup integrity failed.');
    if(m.version!==2||checksum(m,loaded.payload)!==b.checksum)fail('CHECKSUM_MISMATCH','Backup manifest or payload checksum failed; legacy backups require offline conversion.');
    return loaded;
  }
  async function load(id){const b=backupRef(id);if(backupState(b)!=='ready')fail('BACKUP_NOT_READY','Reconcile the pending backup first.');return validateBackup(b,await fetchBackup(b));}
  function setBackup(id,record){const next=copy(topology);if(record)next.backups[id]=record;else delete next.backups[id];update(next);}
  async function deleteBackup(id){
    let b=backupRef(id);if(backupState(b)!=='deleting'){b={...b,status:'deleting'};setBackup(id,b);}
    await adapter(node(b.node),'logical-backup').deleteBackup(node(b.node),id);
    if(await fetchBackup(b))fail('BACKUP_DELETE_UNCONFIRMED','Backup still exists; reconcile before removing its index.');
    setBackup(id,null);
  }
  function maintenancePlan(){
    const policy=copy(topology.retention??retentionDefaults),ready=Object.values(topology.backups).filter(b=>backupState(b)==='ready'&&b.version===2).sort((a,b)=>b.created-a.created||b.id.localeCompare(a.id));
    const byScope=new Map(),candidates=[];
    for(const b of ready){const scope=String(b.shard),position=(byScope.get(scope)??0)+1;byScope.set(scope,position);if(position>policy.keep&&now()-b.created>=policy.maxAgeHours*3600000)candidates.push(b.id);}
    const last=ready.find(b=>b.shard===null)?.created??null;
    return {revision:topology.revision,policy,lastFullBackup:last,fullBackupDue:policy.intervalMinutes>0&&(last===null||now()-last>=policy.intervalMinutes*60000),deleteCandidates:candidates,pending:Object.values(topology.backups).filter(b=>backupState(b)!=='ready').map(b=>b.id)};
  }
  function rebalancePlan(a){
    const c=cluster(a.cluster);if(c==='DB03')fail('INVALID_CLUSTER','Backup storage has no business shards.');
    const limit=a.limit??20;if(!integer(limit,1,100))fail('INVALID_LIMIT','Limit must be 1–100.');
    const nodes=selectNodes(c).filter(n=>n.role==='primary'&&adapter(n).capabilities.includes('snapshot'));
    const eligible=nodes.filter(n=>routing.eligible(n,{write:true}));
    const routes=Object.entries(topology.shards).filter(([k])=>k.startsWith(c+':'));
    const counts=new Map(nodes.map(n=>[n.id,routes.filter(([,id])=>id===n.id).length]));
    const proposals=[],moved=new Set();
    while(proposals.length<limit&&eligible.length){
      const target=[...eligible].sort((a,b)=>counts.get(a.id)-counts.get(b.id)||a.id.localeCompare(b.id))[0];
      const source=[...nodes].filter(n=>n.id!==target.id&&counts.get(n.id)>0&&(n.status==='draining'||counts.get(n.id)-counts.get(target.id)>1)).sort((a,b)=>Number(b.status==='draining')-Number(a.status==='draining')||counts.get(b.id)-counts.get(a.id)||a.id.localeCompare(b.id))[0];
      if(!source)break;
      const route=routes.find(([k,id])=>id===source.id&&!moved.has(k));if(!route)break;
      const [key]=route;moved.add(key);counts.set(source.id,counts.get(source.id)-1);counts.set(target.id,counts.get(target.id)+1);
      proposals.push({cluster:c,shard:Number(key.split(':')[1]),source:source.id,target:target.id});
    }
    return {revision:topology.revision,strategy:'logical-shard-count',proposals,excludedNodes:selectNodes(c).filter(n=>n.role==='primary'&&!eligible.some(e=>e.id===n.id)).map(n=>n.id)};
  }
  const operations={
    'provider.list':a=>page(adapters.list(),a),
    'provider.describe':a=>adapters.describe(a.id),
    'provider.discover':a=>inspectNode(a.id,async n=>{const r=await adapter(n,'topology-discovery').discoverTopology(n);if(!validId(r?.project)||!Array.isArray(r.endpoints)||r.endpoints.length>128)fail('INVALID_RESPONSE','Invalid provider topology.');return {project:r.project,endpoints:r.endpoints.map(e=>{if(!validId(e?.id)||!validId(e.branch)||typeof e.endpoint!=='string'||! /^[a-z0-9.-]{1,253}$/.test(e.endpoint)||!['primary','replica'].includes(e.role))fail('INVALID_RESPONSE','Invalid endpoint metadata.');return {id:e.id,branch:e.branch,endpoint:e.endpoint,role:e.role};})};}),
    'provider.metrics':a=>inspectNode(a.id,async n=>{const r=await adapter(n,'provider-metrics').metrics(n);return Object.fromEntries(['usedBytes','capacityBytes','replicationLagMs','transferInBytes','transferOutBytes','connectionCount'].map(k=>[k,Number.isFinite(r?.[k])&&r[k]>=0?r[k]:null]));}),
    'cluster.list':a=>page(clusters.map(id=>{const nodes=selectNodes(id),groups=new Set(nodes.map(n=>n.group));return {id,nodes:nodes.length,storageGroups:groups.size,healthy:nodes.filter(n=>{const r=routing.state(n.id);return r.health==='healthy'&&r.checked!==null&&now()-r.checked<=topology.routing.healthMaxAge;}).length,eligible:nodes.filter(n=>routing.eligible(n)).length};}),a),
    'cluster.describe':a=>({id:cluster(a.id),nodes:selectNodes(cluster(a.id)).map(view),revision:topology.revision}),
    'node.list':a=>page(filterRows(Object.values(topology.nodes).map(view),a),a),
    'node.describe':a=>page(a.id.map(id=>view(node(id))),a),
    'node.register':a=>lock(async()=>{revision(a);const n={id:a.id,cluster:cluster(a.cluster),provider:a.provider??'neon',group:a.group,endpoint:a.endpoint,credential:a.credential,role:a.role??'primary',status:'pending',...(a.project?{project:a.project}:{}),...(a.branch?{branch:a.branch}:{}),...(a.compute?{compute:a.compute}:{})};checkNode(n);adapter(n,...(n.cluster==='DB03'?['logical-backup']:['managed-storage',...(n.cluster==='DB01'?['ttl']:[]),...(n.role==='replica'?['read-replica']:[])]));if(own(topology.nodes,n.id))fail('NODE_EXISTS','Node already registered.');const next=copy(topology);next.nodes[n.id]=n;update(next);return {node:view(n),revision:topology.revision};}),
    'node.validate':a=>lock(async()=>{revision(a);const n=node(a.id);await probe(n,true);const next=copy(topology);next.nodes[n.id].status='online';update(next);return {node:view(node(n.id)),revision:topology.revision};},{scopes:[node(a.id).cluster]}),
    'node.health':a=>inspectNode(a.id,n=>probe(n)),
    'node.drain':a=>lock(async()=>{revision(a);node(a.id);const next=copy(topology);next.nodes[a.id].status='draining';update(next);return {revision:topology.revision};}),
    'node.remove':a=>lock(async()=>{revision(a);const n=node(a.id);if(n.status!=='draining'||Object.values(topology.shards).includes(n.id)||Object.values(topology.backups).some(b=>b.node===n.id)||Object.values(topology.nodes).some(r=>r.id!==n.id&&r.group===n.group&&n.role==='primary'))fail('NODE_IN_USE','Drain and relocate all routes, backups and replicas before removal.');const next=copy(topology);delete next.nodes[n.id];update(next);routing.forget(n.id);return {revision:topology.revision};}),
    'topology.get':()=>({revision:topology.revision,shards:copy(topology.shards),nodes:Object.values(topology.nodes).map(view)}),
    'topology.status':()=>({revision:topology.revision,...store.status()}),
    'topology.reload':a=>lock(async()=>{revision(a);topology=store.reload(validateState);routing=createRouting({now,config:topology.routing});return {revision:topology.revision,...store.status()};},{recovery:true}),
    'shard.list':a=>page(Object.entries(topology.shards).filter(([k])=>!a.cluster||k.startsWith(cluster(a.cluster)+':')).map(([id,node])=>({id,node})),a),
    'shard.locate':a=>{const d=dataArgs(a);return {cluster:d.c,shard:d.s,node:own(topology.shards,shardKey(d.c,d.s))??null,revision:topology.revision};},
    'shard.rebalance.plan':a=>rebalancePlan(a),
    'shard.migrate':a=>lock(async()=>{revision(a);const c=cluster(a.cluster),s=shardId(a.shard),source=placement(c,s,false),target=node(a.target);if(!source||source.id===target.id||target.cluster!==c||target.role!=='primary'||!routing.eligible(target,{write:true})||source.group===target.group)fail('INVALID_TARGET','Migration requires an eligible independent target.');const rows=await snapshot(source,s);await copyVerified(target,s,rows);const next=copy(topology);next.shards[shardKey(c,s)]=target.id;update(next);return {revision:topology.revision,checksum:digest(rows),count:rows.length,sourceRetained:true};},{scopes:[shardKey(cluster(a.cluster),shardId(a.shard))]}),
    'routing.status':()=>({revision:topology.revision,...maintenance.status(),config:routing.config(),nodes:Object.values(topology.nodes).map(view)}),
    'routing.configure':a=>lock(async()=>{revision(a);const config={...defaults,...topology.routing,...(a.globalmaxactive===undefined?{}:{globalMaxActive:a.globalmaxactive}),...(a.maxactive===undefined?{}:{maxActive:a.maxactive}),...(a.healthms===undefined?{}:{healthMaxAge:a.healthms}),...(a.breakerms===undefined?{}:{breakerMs:a.breakerms}),...(a.failures===undefined?{}:{maxFailures:a.failures}),...(a.weights===undefined?{}:{weights:a.weights.split(',').map(x=>/^\d+$/.test(x)?Number(x):NaN)})};checkConfig(config);if(a.healthms!==undefined&&config.healthMaxAge<8*healthIntervalMs)fail('INVALID_CONFIG','Health freshness must cover two full 128-node probe sweeps at the configured interval.');const next=copy(topology);next.routing=config;update(next);routing.configure(config);return {revision:topology.revision,config};}),
    'storage.purge':a=>lock(async()=>{revision(a);const n=node(a.id);if(n.cluster!=='DB01'||n.role!=='primary')fail('INVALID_TARGET','TTL cleanup is DB01 only.');return {deleted:await adapter(n,'ttl').purge(n,now())};},{scopes:['DB01']}),
    'backup.list':a=>page(Object.values(topology.backups).map(b=>({...b,status:backupState(b)})),a),
    'backup.policy.get':()=>({revision:topology.revision,policy:copy(topology.retention??retentionDefaults)}),
    'backup.policy.configure':a=>lock(async()=>{revision(a);const policy={...(topology.retention??retentionDefaults),...(a.keep===undefined?{}:{keep:a.keep}),...(a.maxagehours===undefined?{}:{maxAgeHours:a.maxagehours}),...(a.intervalminutes===undefined?{}:{intervalMinutes:a.intervalminutes})};checkRetention(policy);const next=copy(topology);next.retention=policy;update(next);return {revision:topology.revision,policy};}),
    'backup.maintenance.plan':()=>maintenancePlan(),
    'backup.retention.apply':a=>lock(async()=>{revision(a);const allowed=new Set(maintenancePlan().deleteCandidates);if(!Array.isArray(a.id)||!a.id.length||a.id.some(id=>!allowed.has(id)))fail('INVALID_TARGET','Only current retention candidates can be deleted.');const ids=new Set(a.id),scopes=new Set([...ids].map(id=>String(backupRef(id).shard)));const retained=Object.values(topology.backups).filter(b=>backupState(b)==='ready'&&b.version===2&&scopes.has(String(b.shard))&&!ids.has(b.id)).sort((a,b)=>b.created-a.created||b.id.localeCompare(a.id));for(const scope of scopes){const protectedBackups=retained.filter(b=>String(b.shard)===scope).slice(0,(topology.retention??retentionDefaults).keep);for(const b of protectedBackups)await load(b.id);}for(const id of ids)await deleteBackup(id);return {revision:topology.revision,deleted:[...ids]};},{scopes:['DB03']}),
    'backup.reconcile':a=>lock(async()=>{revision(a);const b=backupRef(a.id),loaded=await fetchBackup(b);if(backupState(b)==='deleting'){if(!loaded){setBackup(b.id,null);return {id:b.id,status:'removed',revision:topology.revision};}return {id:b.id,status:'deleting',revision:topology.revision};}if(!loaded){if(backupState(b)!=='missing')setBackup(b.id,{...b,status:'missing'});return {id:b.id,status:'missing',revision:topology.revision};}try{validateBackup(b,loaded);}catch(e){if(backupState(b)!=='corrupt')setBackup(b.id,{...b,status:'corrupt'});throw e;}if(backupState(b)!=='ready')setBackup(b.id,{...b,status:'ready'});return {id:b.id,status:'ready',revision:topology.revision};},{scopes:['DB03']}),
    'backup.create':a=>lock(async()=>{revision(a);if(a.all===true&&a.shard!==undefined||a.all!==true&&a.shard===undefined)fail('INVALID_REQUEST','Choose -Shard or -All.');
      const s=a.all===true?null:shardId(a.shard),target=a.target?node(a.target):choose('DB03');
      const routes=Object.entries(topology.shards).filter(([k])=>k.startsWith('DB02:')&&(s===null||k===shardKey('DB02',s)));
      if(!routes.length||target.cluster!=='DB03'||target.role!=='primary'||!routing.eligible(target,{write:true})||Object.keys(topology.backups).length>=128)fail('INVALID_TARGET','Backup requires DB02 data and independent healthy DB03 storage; max 128 backups.');
      let count=0,bytes=0;const payload=[];
      for(const [k,id] of routes){const source=node(id),shard=Number(k.split(':')[1]);if(source.group===target.group)fail('INVALID_TARGET','Backup must be independently stored.');const rows=await snapshot(source,shard);count+=rows.length;bytes+=Buffer.byteLength(JSON.stringify(rows))+64;if(count>10000||bytes>4000000)fail('BACKUP_LIMIT','Backup exceeds V1 bounds; use individual shards.');payload.push({shard,rows});}
      const id=randomUUID(),manifest={version:2,id,shard:s,node:target.id,created:now(),count,topology:{revision:topology.revision,shards:copy(topology.shards),nodes:Object.values(topology.nodes).map(({credential,...n})=>n)}};manifest.checksum=checksum(manifest,payload);const record={version:2,id,node:target.id,shard:s,created:manifest.created,checksum:manifest.checksum,count,status:'pending'};setBackup(id,record);await adapter(target,'logical-backup').saveBackup(target,id,manifest,payload);validateBackup(record,await fetchBackup(record));setBackup(id,{...record,status:'ready'});return {id,revision:topology.revision,count,checksum:manifest.checksum,status:'ready'};},{scopes:[a.all===true?'DB02':shardKey('DB02',shardId(a.shard)),'DB03']}),
    'backup.verify':a=>lock(async()=>{await load(a.id);return {id:a.id,verified:true};},{scopes:['DB03']}),
    'backup.restore':a=>lock(async()=>{revision(a);const {manifest,payload}=await load(a.id),target=node(a.target);const s=manifest.shard===null?shardId(a.shard):manifest.shard;if(a.shard!==undefined&&a.shard!==s)fail('INVALID_SHARD','Backup does not match requested shard.');const records=payload.find(p=>p.shard===s)?.rows;if(!records)fail('INVALID_SHARD','Shard absent from backup.');if(target.cluster!=='DB02'||target.role!=='primary'||!routing.eligible(target,{write:true})||own(topology.shards,shardKey('DB02',s))===target.id)fail('INVALID_TARGET','Restore requires an independent non-serving DB02 target.');if(a.activate){if(!a.acceptdataloss)fail('CONFIRM_REQUIRED','Restore activation requires -AcceptDataLoss.');const prior=placement('DB02',s,false);if(prior&&prior.status!=='draining')fail('INVALID_TARGET','Drain prior primary before activating a backup.');}await copyVerified(target,s,records);if(a.activate){const next=copy(topology);next.shards[shardKey('DB02',s)]=target.id;update(next);}return {id:a.id,target:target.id,verified:true,routeChanged:!!a.activate,revision:topology.revision};},{scopes:[shardKey('DB02',backupRef(a.id).shard??shardId(a.shard)),'DB03']}),
    'backup.delete':a=>lock(async()=>{revision(a);await deleteBackup(a.id);return {revision:topology.revision};},{scopes:['DB03']}),
    'metrics.describe':()=>({source:'runtime',sampleLimit:2000,metrics:[...['database.request.active','database.request.count','database.request.latency','database.request.failure-rate','database.capacity.used'].map(id=>({id,status:'observed-when-available'})),...['database.capacity.total','database.capacity.remaining','database.replication.lag','database.transfer.in','database.transfer.out','database.connection.active'].map(id=>({id,status:'provider-dependent'})),{id:'database.backup.progress',status:'unavailable'}]}),
    'metrics.query':a=>{
      const windows={'5m':300000,'15m':900000,'1h':3600000,'24h':86400000,'7d':604800000,'30d':2592000000};if(!Object.hasOwn(windows,a.range)||a.x!=='time'&&a.x!=='database.node')fail('INVALID_REQUEST','Unsupported chart axes or range.');
      const c=a.cluster?cluster(a.cluster):null,selected=n=>(!a.node||n.id===a.node)&&(!c||n.cluster===c);
      const samples=routing.samples().filter(s=>s.time>=now()-windows[a.range]&&(!a.node||s.node===a.node)&&(!c||s.cluster===c));const metric=a.y;
      const points=[];if(['database.capacity','database.capacity.used','database.capacity.total','database.capacity.remaining'].includes(metric)){for(const n of Object.values(topology.nodes).filter(n=>n.role==='primary'&&selected(n))){const r=routing.state(n.id);if(r.checked===null||r.checked<now()-windows[a.range]||r.health!=='healthy')continue;const y=metric==='database.capacity.used'?r.usedBytes:metric==='database.capacity.remaining'?(r.capacityBytes===null||r.usedBytes===null?null:Math.max(0,r.capacityBytes-r.usedBytes)):r.capacityBytes;if(y!==null)points.push({x:a.x==='time'?r.checked:n.id,y});}}
      else if(metric==='database.request.active'){for(const n of Object.values(topology.nodes).filter(selected)){points.push({x:a.x==='time'?now():n.id,y:routing.state(n.id).active});}}
      else if(['database.request.latency','database.request.count','database.request.failure-rate'].includes(metric)){const buckets=new Map();for(const s of samples){const width=Math.ceil(windows[a.range]/120),k=a.x==='time'?Math.floor(s.time/width)*width:s.node;const b=buckets.get(k)??{count:0,latency:0,failures:0};b.count++;b.latency+=s.latency;b.failures+=!s.ok;buckets.set(k,b);}for(const [x,b] of buckets)points.push({x,y:metric.endsWith('latency')?b.latency/b.count:metric.endsWith('count')?b.count:b.failures/b.count*100});}
      else if(['database.replication.lag','database.transfer.in','database.transfer.out','database.connection.active'].includes(metric)){const field={'database.replication.lag':'replicationLagMs','database.transfer.in':'transferInBytes','database.transfer.out':'transferOutBytes','database.connection.active':'connectionCount'}[metric];for(const n of Object.values(topology.nodes).filter(selected)){const r=routing.state(n.id);if(r.checked!==null&&r.checked>=now()-windows[a.range]&&r.health==='healthy'&&Number.isFinite(r[field]))points.push({x:a.x==='time'?r.checked:n.id,y:r[field]});}}
      else if(metric!=='database.backup.progress')fail('INVALID_REQUEST','Unsupported database metric.');return {points:points.sort((a,b)=>a.x>b.x?1:a.x<b.x?-1:0).slice(-120)};
    },
    'query':(a,ctx={})=>read(a,undefined,ctx.traceId),'execute':(a,ctx={})=>{if(!['put','delete'].includes(a.type))fail('INVALID_REQUEST','Use put or delete.');return write(a,undefined,a.type,ctx.traceId);},'transaction':(a,ctx={})=>write(a,undefined,'batch',ctx.traceId),
    'storage.read':(a,ctx)=>read(a,ctx.principal,ctx.traceId),'storage.write':(a,ctx)=>write(a,ctx.principal,'put',ctx.traceId),'storage.delete':(a,ctx)=>write(a,ctx.principal,'delete',ctx.traceId)
  };
  // Refresh a bounded number of stale nodes; no queue and no overlap with maintenance.
  async function refreshDue(){if(maintenance.status().probes||store.status().faulted)return;const online=Object.values(topology.nodes).filter(n=>n.status==='online'&&maintenance.probeAllowed(n.cluster)),batch=Math.min(32,Math.max(4,Math.ceil(online.length*healthIntervalMs/Math.max(healthIntervalMs,Math.min(topology.routing.healthMaxAge/2,30000)))));const due=online.map(n=>({n,s:routing.state(n.id)})).filter(({s})=>s.until<=now()&&(s.checked===null||now()-s.checked>=Math.min(topology.routing.healthMaxAge/2,30000))).sort((a,b)=>(a.s.checked??-1)-(b.s.checked??-1)).slice(0,batch);if(!due.length)return;await Promise.allSettled(due.map(async({n})=>{const release=maintenance.acquireProbe(n.cluster);if(!release)return;try{return await probe(n);}finally{release();}}));}
  return {operations,refreshDue,registerProvider:(id,a)=>lock(async()=>adapters.register(id,a)),removeProvider:id=>lock(async()=>{if(Object.values(topology.nodes).some(n=>n.provider===id))fail('PROVIDER_IN_USE','Provider has registered nodes.');adapters.remove(id);}),
    reset:target=>lock(async()=>{if(target==='metrics')routing.resetMetrics();else if(target==='health')routing.resetHealth();else if(target==='balancer'){const next=copy(topology);next.routing=copy(defaults);update(next);routing.configure(defaults);}else if(target==='backup-policy'){const next=copy(topology);next.retention=copy(retentionDefaults);update(next);}else if(target==='connections'){for(const n of Object.values(topology.nodes))await adapter(n).close(n);}else if(target==='topology-cache')validateState(topology);else fail('INVALID_TARGET','Unknown reset target.');}),close:()=>lock(async()=>{for(const n of Object.values(topology.nodes))await adapter(n).close(n);},{recovery:true})};
}
