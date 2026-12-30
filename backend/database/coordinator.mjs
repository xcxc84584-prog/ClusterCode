import {createHash,randomUUID} from 'node:crypto';
import {fail,paginate} from '../api-registry.mjs';
import {createRouting,defaults,shardOf} from './routing.mjs';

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
export const emptyTopology=()=>({revision:0,nodes:{},shards:{},backups:{},routing:copy(defaults)});
function checkConfig(c){if(!integer(c.maxActive,1,64)||!integer(c.healthMaxAge,1000,3600000)||!integer(c.breakerMs,1000,3600000)||!integer(c.maxFailures,1,100)||!Array.isArray(c.weights)||c.weights.length!==4||!c.weights.every(w=>integer(w,0,100))||!c.weights.some(Boolean))fail('INVALID_CONFIG','Invalid routing configuration.');}
function checkNode(n){
  if(!validId(n.id)||!validId(n.provider)||!validId(n.group)||!clusters.includes(n.cluster)||!['primary','replica'].includes(n.role)||!['pending','online','draining'].includes(n.status)||typeof n.endpoint!=='string'||!/^[a-z0-9][a-z0-9.-]{0,252}$/.test(n.endpoint)||typeof n.credential!=='string'||!/^DATABASE_URL(?:_[A-Z0-9_]{1,64})?$/.test(n.credential))fail('INVALID_NODE','Invalid node metadata or credential reference.');
  for(const name of ['project','branch','compute'])if(n[name]!==undefined&&!validId(n[name]))fail('INVALID_NODE','Invalid provider topology identifier.');
  if(n.cluster!=='DB02'&&n.role==='replica')fail('INVALID_NODE','Replica role is supported only in DB02.');
}
function validateState(s){
  if(!s||!integer(s.revision,0,Number.MAX_SAFE_INTEGER)||!s.nodes||!s.shards||!s.backups||Object.keys(s.nodes).length>128||Object.keys(s.shards).length>512||Object.keys(s.backups).length>128)fail('INVALID_STATE','Invalid topology.');
  checkConfig(s.routing);const endpoints=new Set(),groups=new Map();
  for(const [id,n] of Object.entries(s.nodes)){checkNode(n);if(id!==n.id||endpoints.has(n.endpoint))fail('INVALID_STATE','Duplicate endpoint.');endpoints.add(n.endpoint);const g=groups.get(n.group);if(g&&(g.cluster!==n.cluster||g.provider!==n.provider||g.primary&&n.role==='primary'))fail('INVALID_STATE','Storage group conflict.');groups.set(n.group,{cluster:n.cluster,provider:n.provider,primary:g?.primary||n.role==='primary'});}
  for(const [k,id] of Object.entries(s.shards)){const n=own(s.nodes,id),[c,sh]=k.split(':');if(!n||n.role!=='primary'||!['DB01','DB02'].includes(c)||n.cluster!==c||!/^\d{1,3}$/.test(sh)||!integer(Number(sh),0,255)||k!==shardKey(c,Number(sh)))fail('INVALID_STATE','Invalid shard route.');}
  for(const [id,b] of Object.entries(s.backups)){if(id!==b.id||own(s.nodes,b.node)?.cluster!=='DB03'||!integer(b.created,0,Number.MAX_SAFE_INTEGER))fail('INVALID_STATE','Invalid backup index.');}
}
export function createCoordinator({adapters,initial=emptyTopology(),persist=()=>{},audit=()=>{},now=Date.now}){
  validateState(initial);let topology=copy(initial),exclusive=false,active=0;
  const routing=createRouting({now,config:topology.routing});
  const node=id=>{const n=own(topology.nodes,id);if(!n)fail('UNKNOWN_NODE','Node not registered.');return n;};
  const adapter=n=>adapters.get(n.provider);
  function update(next){next.revision=topology.revision+1;validateState(next);persist(copy(next),topology.revision);topology=next;}
  function revision(args){if(args.confirm!==true)fail('CONFIRM_REQUIRED','Add -Confirm.');if(args.revision!==topology.revision)fail('REVISION_CONFLICT','Refresh topology revision.');}
  function event(operation,outcome,details={}){try{audit({event:'database.'+operation,outcome,...details});}catch{/* logging must not turn a committed write into a failure */}}
  async function lock(work){if(exclusive||active)fail('DATABASE_BUSY','Retry after current operations finish.');exclusive=true;try{return await work();}finally{exclusive=false;}}
  function view(n){const {credential,...metadata}=n;return {...metadata,observation:routing.state(n.id)};}
  const page=(rows,args)=>({...paginate(rows,args,String(topology.revision)),revision:topology.revision});
  function selectNodes(c){return Object.values(topology.nodes).filter(n=>n.cluster===c);}
  function filterRows(rows,args){return rows.filter(n=>(!args.id||args.id.includes(n.id))&&(!args.cluster||args.cluster.map(x=>String(x).toUpperCase()).includes(n.cluster))&&(!args.search||n.id.includes(args.search.toLowerCase())));}
  async function probe(n,validate=false){try{const observation=await adapter(n)[validate?'validate':'health'](n);routing.health(n.id,observation);event('health','ok',{node:n.id});return view(n);}catch(e){routing.health(n.id,null);event('health','failed',{node:n.id,code:e.code??'ERROR'});throw e;}}
  function choose(c){const counts=new Map();for(const id of Object.values(topology.shards))counts.set(id,(counts.get(id)??0)+1);const n=routing.choose(selectNodes(c).filter(n=>n.role==='primary').map(n=>({...n,assigned:counts.get(n.id)??0})));if(!n)fail('NO_ELIGIBLE_NODE','No healthy writable node; validate or refresh nodes.');return node(n.id);}
  function placement(c,s,allocate){const k=shardKey(c,s),id=own(topology.shards,k);if(id)return node(id);if(!allocate)return null;const n=choose(c),next=copy(topology);next.shards[k]=n.id;update(next);return n;}
  async function run(n,work){if(exclusive)fail('DATABASE_BUSY','Maintenance is running.');if(active>=128)fail('BACKPRESSURE','Global request limit reached.');if(!routing.eligible(n))fail('NODE_UNAVAILABLE','Pinned node is not currently eligible; refresh health.');active++;try{return await routing.run(n,work);}finally{active--;}}
  function dataArgs(a,principal){
    const c=cluster(a.cluster??'DB02');if(c==='DB03')fail('PERMISSION_DENIED','Backup cluster is not a business store.');
    const namespace=principal?'extension:'+principal.id:a.namespace;
    if(!goodKey(namespace)||!goodKey(a.key))fail('INVALID_REQUEST','Valid namespace and key required.');
    return {c,namespace,key:a.key,s:shardOf(namespace,a.key)};
  }
  async function read(a,principal){const {c,namespace,key,s}=dataArgs(a,principal);const primary=placement(c,s,false);if(!primary)return {found:false};
    let n=primary;if(a.consistency==='eventual'&&c==='DB02')n=routing.choose(selectNodes(c).filter(r=>r.group===primary.group&&r.role==='replica'))??primary;
    try{const row=await run(n,()=>adapter(n).read(n,s,namespace,key,now()));event('read','ok',{node:n.id});return row?{found:true,value:row.value}:{found:false};}catch(e){event('read','failed',{node:n.id,code:e.code??'ERROR'});throw e;}}
  async function write(a,principal,kind='put'){
    if(exclusive)fail('DATABASE_BUSY','Maintenance is running.');
    if(!['put','delete','batch'].includes(kind))fail('INVALID_REQUEST','Use put or delete.');
    const requests=kind==='batch'?a.operations:[{...a,type:kind}];if(!Array.isArray(requests)||!requests.length||requests.length>100)fail('INVALID_REQUEST','Use 1–100 operations.');
    let route;const ops=requests.map(r=>{const d=dataArgs({...a,...r},principal);if(route&&(route.c!==d.c||route.s!==d.s))fail('CROSS_SHARD_TRANSACTION','Transactions must stay within one shard.');route=d;if(!['put','delete'].includes(r.type))fail('INVALID_REQUEST','Unknown operation.');
      let value;if(r.type==='put'){try{value=JSON.stringify(r.value);}catch{}if(value===undefined||Buffer.byteLength(value)>65536)fail('INVALID_REQUEST','Value must be JSON and at most 64 KiB.');}
      if(d.c==='DB01'&&r.type==='put'&&!integer(r.ttlMs,1000,86400000))fail('INVALID_TTL','DB01 writes require TTL 1 second–24 hours.');
      if(d.c==='DB02'&&r.ttlMs!==undefined)fail('INVALID_TTL','DB02 does not accept expiration.');
      return {namespace:d.namespace,key:d.key,type:r.type,...(r.type==='put'?{value:JSON.parse(value),expires:d.c==='DB01'?now()+r.ttlMs:null}:{})};
    });
    if(Buffer.byteLength(JSON.stringify(ops))>1000000)fail('REQUEST_LIMIT','Batch exceeds 1 MB.');
    const n=placement(route.c,route.s,ops.some(o=>o.type==='put'));if(!n)return {committed:true,count:0};
    try{const result=await run(n,()=>adapter(n).write(n,route.s,ops));event('write','ok',{node:n.id,count:ops.length});return result;}catch(e){event('write','failed',{node:n.id,code:e.code??'ERROR'});throw e;}
  }
  async function snapshot(n,s){const rows=normalizeRows(await adapter(n).snapshot(n,s));if(rows.length>10000||Buffer.byteLength(JSON.stringify(rows))>4000000)fail('BACKUP_LIMIT','Snapshot exceeds V1 bounds.');return rows;}
  async function copyVerified(target,s,rows){const existing=await snapshot(target,s);if(existing.length&&digest(existing)!==digest(rows))fail('TARGET_NOT_EMPTY','Target contains different data.');if(!existing.length&&rows.length)await adapter(target).importShard(target,s,rows);if(digest(await snapshot(target,s))!==digest(rows))fail('CHECKSUM_MISMATCH','Target verification failed.');}
  function backupRef(id){const b=own(topology.backups,id);if(!b)fail('UNKNOWN_BACKUP','Backup not indexed.');return b;}
  async function load(id){const b=backupRef(id),n=node(b.node);const loaded=await adapter(n).loadBackup(n,id);if(!loaded||loaded.manifest?.id!==id||digest(loaded.payload)!==b.checksum||loaded.manifest.checksum!==b.checksum||loaded.manifest.shard!==b.shard)fail('CHECKSUM_MISMATCH','Backup integrity failed.');return loaded;}
  const operations={
    'provider.list':a=>page(adapters.list(),a),
    'cluster.list':a=>page(clusters.map(id=>{const nodes=selectNodes(id),groups=new Set(nodes.map(n=>n.group));return {id,nodes:nodes.length,storageGroups:groups.size,healthy:nodes.filter(n=>routing.eligible(n)).length};}),a),
    'cluster.describe':a=>({id:cluster(a.id),nodes:selectNodes(cluster(a.id)).map(view),revision:topology.revision}),
    'node.list':a=>page(filterRows(Object.values(topology.nodes).map(view),a),a),
    'node.describe':a=>page(a.id.map(id=>view(node(id))),a),
    'node.register':a=>lock(async()=>{revision(a);const n={id:a.id,cluster:cluster(a.cluster),provider:a.provider??'neon',group:a.group,endpoint:a.endpoint,credential:a.credential,role:a.role??'primary',status:'pending',...(a.project?{project:a.project}:{}),...(a.branch?{branch:a.branch}:{}),...(a.compute?{compute:a.compute}:{})};checkNode(n);adapter(n);if(own(topology.nodes,n.id))fail('NODE_EXISTS','Node already registered.');const next=copy(topology);next.nodes[n.id]=n;update(next);return {node:view(n),revision:topology.revision};}),
    'node.validate':a=>lock(async()=>{revision(a);const n=node(a.id);await probe(n,true);const next=copy(topology);next.nodes[n.id].status='online';update(next);return {node:view(node(n.id)),revision:topology.revision};}),
    'node.health':a=>lock(async()=>probe(node(a.id))),
    'node.drain':a=>lock(async()=>{revision(a);node(a.id);const next=copy(topology);next.nodes[a.id].status='draining';update(next);return {revision:topology.revision};}),
    'node.remove':a=>lock(async()=>{revision(a);const n=node(a.id);if(n.status!=='draining'||Object.values(topology.shards).includes(n.id)||Object.values(topology.backups).some(b=>b.node===n.id)||Object.values(topology.nodes).some(r=>r.id!==n.id&&r.group===n.group&&n.role==='primary'))fail('NODE_IN_USE','Drain and relocate all routes, backups and replicas before removal.');const next=copy(topology);delete next.nodes[n.id];update(next);routing.forget(n.id);return {revision:topology.revision};}),
    'topology.get':()=>({revision:topology.revision,shards:copy(topology.shards),nodes:Object.values(topology.nodes).map(view)}),
    'shard.list':a=>page(Object.entries(topology.shards).filter(([k])=>!a.cluster||k.startsWith(cluster(a.cluster)+':')).map(([id,node])=>({id,node})),a),
    'shard.locate':a=>{const d=dataArgs(a);return {cluster:d.c,shard:d.s,node:own(topology.shards,shardKey(d.c,d.s))??null,revision:topology.revision};},
    'shard.migrate':a=>lock(async()=>{revision(a);const c=cluster(a.cluster),s=shardId(a.shard),source=placement(c,s,false),target=node(a.target);if(!source||source.id===target.id||target.cluster!==c||target.role!=='primary'||!routing.eligible(target)||source.group===target.group)fail('INVALID_TARGET','Migration requires an eligible independent target.');const rows=await snapshot(source,s);await copyVerified(target,s,rows);const next=copy(topology);next.shards[shardKey(c,s)]=target.id;update(next);return {revision:topology.revision,checksum:digest(rows),count:rows.length,sourceRetained:true};}),
    'routing.status':()=>({revision:topology.revision,active,maintenance:exclusive,config:routing.config(),nodes:Object.values(topology.nodes).map(view)}),
    'routing.configure':a=>lock(async()=>{revision(a);const config={...topology.routing,...(a.maxactive===undefined?{}:{maxActive:a.maxactive}),...(a.healthms===undefined?{}:{healthMaxAge:a.healthms}),...(a.breakerms===undefined?{}:{breakerMs:a.breakerms}),...(a.failures===undefined?{}:{maxFailures:a.failures}),...(a.weights===undefined?{}:{weights:a.weights.split(',').map(x=>/^\d+$/.test(x)?Number(x):NaN)})};checkConfig(config);const next=copy(topology);next.routing=config;update(next);routing.configure(config);return {revision:topology.revision,config};}),
    'storage.purge':a=>lock(async()=>{revision(a);const n=node(a.id);if(n.cluster!=='DB01'||n.role!=='primary')fail('INVALID_TARGET','TTL cleanup is DB01 only.');return {deleted:await adapter(n).purge(n,now())};}),
    'backup.list':a=>page(Object.values(topology.backups),a),
    'backup.create':a=>lock(async()=>{revision(a);if(a.all===true&&a.shard!==undefined||a.all!==true&&a.shard===undefined)fail('INVALID_REQUEST','Choose -Shard or -All.');
      const s=a.all===true?null:shardId(a.shard),target=a.target?node(a.target):choose('DB03');
      const routes=Object.entries(topology.shards).filter(([k])=>k.startsWith('DB02:')&&(s===null||k===shardKey('DB02',s)));
      if(!routes.length||target.cluster!=='DB03'||target.role!=='primary'||!routing.eligible(target)||Object.keys(topology.backups).length>=128)fail('INVALID_TARGET','Backup requires DB02 data and independent healthy DB03 storage; max 128 backups.');
      let count=0,bytes=0;const payload=[];
      for(const [k,id] of routes){const source=node(id),shard=Number(k.split(':')[1]);if(source.group===target.group)fail('INVALID_TARGET','Backup must be independently stored.');const rows=await snapshot(source,shard);count+=rows.length;bytes+=Buffer.byteLength(JSON.stringify(rows))+64;if(count>10000||bytes>4000000)fail('BACKUP_LIMIT','Backup exceeds V1 bounds; use individual shards.');payload.push({shard,rows});}
      const id=randomUUID(),manifest={id,shard:s,node:target.id,created:now(),checksum:digest(payload),count,topology:{revision:topology.revision,shards:copy(topology.shards),nodes:Object.values(topology.nodes).map(({credential,...n})=>n)}};await adapter(target).saveBackup(target,id,manifest,payload);const next=copy(topology);next.backups[id]={id,node:target.id,shard:s,created:manifest.created,checksum:manifest.checksum,count};update(next);await load(id);return {id,revision:topology.revision,count,checksum:manifest.checksum};}),
    'backup.verify':a=>lock(async()=>{await load(a.id);return {id:a.id,verified:true};}),
    'backup.restore':a=>lock(async()=>{revision(a);const {manifest,payload}=await load(a.id),target=node(a.target);const s=manifest.shard===null?shardId(a.shard):manifest.shard;if(a.shard!==undefined&&a.shard!==s)fail('INVALID_SHARD','Backup does not match requested shard.');const records=payload.find(p=>p.shard===s)?.rows;if(!records)fail('INVALID_SHARD','Shard absent from backup.');if(target.cluster!=='DB02'||target.role!=='primary'||!routing.eligible(target)||own(topology.shards,shardKey('DB02',s))===target.id)fail('INVALID_TARGET','Restore requires an independent non-serving DB02 target.');if(a.activate){if(!a.acceptdataloss)fail('CONFIRM_REQUIRED','Restore activation requires -AcceptDataLoss.');const prior=placement('DB02',s,false);if(prior&&prior.status!=='draining')fail('INVALID_TARGET','Drain prior primary before activating a backup.');}await copyVerified(target,s,records);if(a.activate){const next=copy(topology);next.shards[shardKey('DB02',s)]=target.id;update(next);}return {id:a.id,target:target.id,verified:true,routeChanged:!!a.activate,revision:topology.revision};}),
    'backup.delete':a=>lock(async()=>{revision(a);const b=backupRef(a.id);await adapter(node(b.node)).deleteBackup(node(b.node),b.id);const next=copy(topology);delete next.backups[b.id];update(next);return {revision:topology.revision};}),
    'metrics.query':a=>{
      const windows={'5m':300000,'15m':900000,'1h':3600000,'24h':86400000,'7d':604800000,'30d':2592000000};if(!Object.hasOwn(windows,a.range)||a.x!=='time'&&a.x!=='database.node')fail('INVALID_REQUEST','Unsupported chart axes or range.');
      const samples=routing.samples().filter(s=>s.time>=now()-windows[a.range]&&(!a.node||s.node===a.node));const metric=a.y;
      const points=[];if(['database.capacity','database.capacity.used','database.capacity.total','database.capacity.remaining'].includes(metric)){for(const n of Object.values(topology.nodes).filter(n=>n.role==='primary'&&(!a.node||n.id===a.node))){const r=routing.state(n.id);if(r.checked===null||r.health!=='healthy')continue;const y=metric==='database.capacity.used'?r.usedBytes:metric==='database.capacity.remaining'?(r.capacityBytes===null||r.usedBytes===null?null:Math.max(0,r.capacityBytes-r.usedBytes)):r.capacityBytes;if(y!==null)points.push({x:a.x==='time'?r.checked:n.id,y});}}
      else if(metric==='database.request.active'){for(const n of Object.values(topology.nodes).filter(n=>!a.node||n.id===a.node)){points.push({x:a.x==='time'?now():n.id,y:routing.state(n.id).active});}}
      else if(['database.request.latency','database.request.count','database.request.failure-rate'].includes(metric)){const buckets=new Map();for(const s of samples){const width=Math.ceil(windows[a.range]/120),k=a.x==='time'?Math.floor(s.time/width)*width:s.node;const b=buckets.get(k)??{count:0,latency:0,failures:0};b.count++;b.latency+=s.latency;b.failures+=!s.ok;buckets.set(k,b);}for(const [x,b] of buckets)points.push({x,y:metric.endsWith('latency')?b.latency/b.count:metric.endsWith('count')?b.count:b.failures/b.count*100});}
      else fail('INVALID_REQUEST','Unsupported database metric.');return {points:points.sort((a,b)=>a.x>b.x?1:a.x<b.x?-1:0).slice(-120)};
    },
    'query':a=>read(a),'execute':a=>write(a,undefined,a.type),'transaction':a=>write(a,undefined,'batch'),
    'storage.read':(a,ctx)=>read(a,ctx.principal),'storage.write':(a,ctx)=>write(a,ctx.principal),'storage.delete':(a,ctx)=>write(a,ctx.principal,'delete')
  };
  // Refresh a bounded number of stale nodes; no queue and no overlap with maintenance.
  async function refreshDue(){if(exclusive||active)return;const due=Object.values(topology.nodes).filter(n=>n.status==='online').map(n=>({n,s:routing.state(n.id)})).filter(({s})=>s.until<=now()&&(s.checked===null||now()-s.checked>=Math.min(topology.routing.healthMaxAge/2,30000))).sort((a,b)=>(a.s.checked??-1)-(b.s.checked??-1)).slice(0,4);if(!due.length)return;active++;try{await Promise.allSettled(due.map(({n})=>probe(n)));}finally{active--;}}
  return {operations,refreshDue,registerProvider:(id,a)=>adapters.register(id,a),removeProvider:id=>{if(Object.values(topology.nodes).some(n=>n.provider===id))fail('PROVIDER_IN_USE','Provider has registered nodes.');adapters.remove(id);},
    reset:target=>lock(async()=>{if(target==='metrics')routing.resetMetrics();else if(target==='health')routing.resetHealth();else if(target==='balancer'){const next=copy(topology);next.routing=copy(defaults);update(next);routing.configure(defaults);}else if(target==='connections'){for(const n of Object.values(topology.nodes))await adapter(n).close(n);}else if(target==='topology-cache')validateState(topology);else fail('INVALID_TARGET','Unknown reset target.');}),close:()=>lock(async()=>{for(const n of Object.values(topology.nodes))await adapter(n).close(n);})};
}
