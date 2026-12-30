import {apiContract} from '../../contracts/public/api-contract.mjs';
import {databaseCommands} from '../../contracts/public/database-commands.mjs';
import {createAdapters} from '../../dcam/data/adapters.mjs';
import {createNeonControlPlane} from '../../providers/neon/neon-control.mjs';
import {createNeonAdapter} from '../../providers/neon/neon.mjs';
import {createCoordinator,parameterGroups} from './coordinator.mjs';
import {fail} from '../../contracts/primitives.mjs';
const errors=['INVALID_REQUEST','INVALID_CONFIG','PERMISSION_DENIED','SERVICE_UNAVAILABLE','REVISION_CONFLICT','CONFIRM_REQUIRED','DATABASE_BUSY','NODE_UNAVAILABLE','NO_ELIGIBLE_NODE','DATABASE_REQUEST_FAILED','CHECKSUM_MISMATCH','BACKPRESSURE','INVALID_TARGET','CAPABILITY_UNAVAILABLE','TOPOLOGY_FAULTED','BACKUP_NOT_READY','CONTROL_PLANE_UNCONFIGURED','PROVIDER_CONTROL_FAILED','REPLICA_UNVERIFIED'];
const page={items:'array',total:'integer',nextCursor:'string|null',revision:'integer'};
const examples={
 'provider.describe':{id:'neon'},'provider.discover':{id:'node01'},'provider.metrics':{id:'node01'},'topology.reload':{revision:0,confirm:true},'backup.policy.configure':{keep:2,maxagehours:168,intervalminutes:60,revision:0,confirm:true},'backup.reconcile':{id:'backup-id',revision:0,confirm:true},'backup.retention.apply':{id:['backup-id'],revision:0,confirm:true},
 'provider.list':{limit:10},'cluster.list':{limit:10},'cluster.describe':{id:'DB02'},'node.list':{cluster:['DB02']},'node.describe':{id:['node01']},
 'node.register':{id:'node01',cluster:'DB02',provider:'neon',group:'storage01',endpoint:'ep-example.neon.tech',credential:'DATABASE_URL',role:'primary',revision:0,confirm:true},
 'node.validate':{id:'node01',revision:1,confirm:true},'node.health':{id:'node01'},'node.drain':{id:'node01',revision:2,confirm:true},'node.remove':{id:'node01',revision:3,confirm:true},
 'shard.list':{cluster:'DB02'},'shard.locate':{cluster:'DB02',namespace:'example',key:'record'},'shard.rebalance.plan':{cluster:'DB02',limit:10},'shard.migrate':{cluster:'DB02',shard:7,target:'node02',revision:4,confirm:true},
 'routing.configure':{maxactive:8,revision:4,confirm:true},'storage.purge':{id:'cache01',revision:4,confirm:true},'backup.create':{shard:7,target:'backup01',revision:4,confirm:true},
 'backup.verify':{id:'backup-id'},'backup.restore':{id:'backup-id',target:'node02',revision:5,confirm:true},'backup.delete':{id:'backup-id',revision:5,confirm:true},
 'metrics.query':{x:'time',y:'database.request.latency',range:'1h'}
};
const nodeSchema={id:'string',cluster:'DB01|DB02|DB03',provider:'string',group:'string',endpoint:'string',role:'primary|replica',status:'pending|online|draining',observation:'runtime health, active, request and failure counts, latency, capacity and last check; nullable unknowns'};
const nodeExample={id:'node01',cluster:'DB02',provider:'neon',group:'storage01',endpoint:'ep-example.neon.tech',role:'primary',status:'pending',observation:{health:'unknown',active:0,requests:0,failures:0,streak:0,latency:null,checked:null,until:0,usedBytes:null,capacityBytes:null}};
const configSchema={maxActive:8,globalMaxActive:1024,healthMaxAge:60000,breakerMs:30000,maxFailures:3,weights:[35,35,20,10]};
const policy={keep:'integer 1–100',maxAgeHours:'integer 1–87600',intervalMinutes:'0 (disabled) or 5–43200'};
const storeStatus={revision:'integer',mode:'single-writer',durable:'boolean',reloadable:'boolean',faulted:'boolean'};
const responses={
 'provider.describe':{id:'provider ID',capabilities:'{id,status:supported|unavailable}[]'},'provider.discover':{project:'provider project ID',endpoints:'{id,branch,endpoint,role}[]'},'provider.metrics':{usedBytes:'number|null',capacityBytes:'number|null',replicationLagMs:'number|null',transferInBytes:'number|null',transferOutBytes:'number|null',connectionCount:'number|null'},
 'topology.status':storeStatus,'topology.reload':storeStatus,'backup.policy.get':{revision:'integer',policy},'backup.policy.configure':{revision:'integer',policy},'backup.maintenance.plan':{revision:'integer',policy,lastFullBackup:'timestamp|null',fullBackupDue:'boolean',deleteCandidates:'ID[]',pending:'ID[]'},'backup.retention.apply':{revision:'integer',deleted:'ID[]'},'backup.reconcile':{id:'UUID',status:'ready|missing|corrupt|deleting|removed',revision:'integer'},'metrics.describe':{source:'runtime',sampleLimit:'integer',metrics:'{id,status}[]'},
 'cluster.describe':{id:'DB01|DB02|DB03',nodes:'NodeView[]',revision:'integer'},
 'node.register':{node:nodeSchema,revision:'integer'},'node.validate':{node:nodeSchema,revision:'integer'},'node.health':nodeSchema,
 'node.drain':{revision:'integer'},'node.remove':{revision:'integer'},
 'topology.get':{revision:'integer',shards:'map of cluster:shard to primary ID',nodes:'NodeView[]'},
 'shard.locate':{cluster:'DB01|DB02',shard:'integer',node:'string|null',revision:'integer'},
 'shard.rebalance.plan':{revision:'integer',strategy:'logical-shard-count',proposals:'{cluster,shard,source,target}[]',excludedNodes:'node ID[]'},'shard.migrate':{revision:'integer',checksum:'SHA-256 hex',count:'integer',sourceRetained:'boolean'},
 'routing.status':{revision:'integer',active:'integer',maintenance:'boolean',maintenanceScopes:'string[]',probes:'integer',config:'RoutingConfig',nodes:'NodeView[]'},
 'routing.configure':{revision:'integer',config:'RoutingConfig'},'storage.purge':{deleted:'integer 0–1000'},
 'backup.create':{id:'UUID',revision:'integer',count:'integer',checksum:'SHA-256 hex',status:'ready'},
 'backup.verify':{id:'UUID',verified:'boolean'},
 'backup.restore':{id:'UUID',target:'node ID',verified:'boolean',routeChanged:'boolean',revision:'integer'},
 'backup.delete':{revision:'integer'},'metrics.query':{points:'{x:number|string,y:number}[] (up to 120)'}
};
const listItems={'provider.list':'{id,capabilities[]}','cluster.list':'{id,nodes,storageGroups,healthy,eligible}','node.list':'NodeView','node.describe':'NodeView','shard.list':'{id,node}','backup.list':'{id,node,shard,created,checksum,count,status}'};
const response=op=>listItems[op]?{...page,items:listItems[op]+'[]'}:responses[op];
const policyExample={keep:2,maxAgeHours:168,intervalMinutes:0};
const topologyExample={revision:0,mode:'single-writer',durable:true,reloadable:true,faulted:false};
const examplesOut={
 'provider.describe':{id:'neon',capabilities:[{id:'health',status:'supported'}]},'provider.discover':{project:'example',endpoints:[]},'provider.metrics':{usedBytes:null,capacityBytes:null,replicationLagMs:null,transferInBytes:null,transferOutBytes:null,connectionCount:null},'topology.status':topologyExample,'topology.reload':topologyExample,'backup.policy.get':{revision:0,policy:policyExample},'backup.policy.configure':{revision:1,policy:{...policyExample,intervalMinutes:60}},'backup.maintenance.plan':{revision:0,policy:policyExample,lastFullBackup:null,fullBackupDue:false,deleteCandidates:[],pending:[]},'backup.retention.apply':{revision:2,deleted:['backup-id']},'backup.reconcile':{id:'backup-id',status:'ready',revision:2},'metrics.describe':{source:'runtime',sampleLimit:2000,metrics:[{id:'database.capacity.used',status:'observed-when-available'}]},
 'cluster.describe':{id:'DB02',nodes:[],revision:0},
 'node.register':{node:nodeExample,revision:1},'node.validate':{node:{...nodeExample,status:'online',observation:{...nodeExample.observation,health:'healthy'}},revision:2},
 'node.health':{...nodeExample,status:'online',observation:{...nodeExample.observation,health:'healthy'}},
 'node.drain':{revision:3},'node.remove':{revision:4},
 'topology.get':{revision:0,shards:{},nodes:[]},'shard.locate':{cluster:'DB02',shard:7,node:null,revision:0},
 'shard.rebalance.plan':{revision:0,strategy:'logical-shard-count',proposals:[],excludedNodes:[]},'shard.migrate':{revision:5,checksum:'<sha256>',count:10,sourceRetained:true},
 'routing.status':{revision:0,active:0,maintenance:false,maintenanceScopes:[],probes:0,config:configSchema,nodes:[]},'routing.configure':{revision:5,config:configSchema},
 'storage.purge':{deleted:0},'backup.create':{id:'backup-id',revision:5,count:10,checksum:'<sha256>',status:'ready'},
 'backup.verify':{id:'backup-id',verified:true},'backup.restore':{id:'backup-id',target:'node02',verified:true,routeChanged:false,revision:5},'backup.delete':{revision:6},
 'metrics.query':{points:[]}
};
const sample=op=>listItems[op]?{items:[],total:0,nextCursor:null,revision:0}:examplesOut[op];
export function installDatabase(system,{adapter=createNeonAdapter({controlPlane:createNeonControlPlane()}),initial,persist,topologyStore,audit,now,healthIntervalMs=0,parameters}={}){
  const providers=createAdapters();providers.register('neon',adapter);
  const db=createCoordinator({adapters:providers,initial,persist,topologyStore,audit,now,healthIntervalMs:healthIntervalMs||5000});
  for(const def of databaseCommands){
    const op=def.operation,id='database.'+op,handler=db.operations[op];
    const request=Object.fromEntries(def.params.map(p=>[p.name.toLowerCase(),{type:p.type,required:!!p.required,...(p.values?{enum:p.values}:{})}]));
    const validated=system.registerManagement(def,handler);
    system.registerApi(apiContract(id,def.description,request,response(op),{request:examples[op]??{},response:sample(op)},{errors}),validated);
  }
  const key={cluster:'DB01|DB02 (default DB02)',namespace:'trusted namespace',key:'string'};
  const write={...key,value:'JSON up to 64 KiB',ttlMs:'required for DB01'};
  const storageKey={cluster:key.cluster,key:key.key};
  for(const [op,request,reply,example,exampleReply,mapi] of [
    ['query',{...key,consistency:'strong|eventual?'},{found:'boolean',value:'JSON if found'},{namespace:'example',key:'record'},{found:false},false],
    ['execute',{...write,type:'put|delete'},{committed:'boolean',count:'integer'},{namespace:'example',key:'record',type:'put',value:1},{committed:true,count:1},false],
    ['transaction',{operations:'1–100 same-shard put/delete operations'},{committed:'boolean',count:'integer'},{operations:[{namespace:'example',key:'record',type:'put',value:1}]},{committed:true,count:1},false],
    ['storage.read',storageKey,{found:'boolean',value:'JSON if found'},{key:'record'},{found:false},true],
    ['storage.write',{...storageKey,value:write.value,ttlMs:write.ttlMs},{committed:'boolean',count:'integer'},{key:'record',value:1},{committed:true,count:1},true],
    ['storage.delete',storageKey,{committed:'boolean',count:'integer'},{key:'record'},{committed:true,count:1},true]
  ]){
    system.registerApi(apiContract('database.'+op,'Managed storage '+op,request,reply,{request:example,response:exampleReply},{errors,...(mapi?{defaultIdentity:'mapi',allowedIdentities:['sapi','mapi']}:{})}),(args,ctx={})=>{
      if(!args||typeof args!=='object'||Array.isArray(args))fail('INVALID_REQUEST','Expected argument object.');
      if(mapi&&ctx.principal?.kind!=='extension')fail('PERMISSION_DENIED','Authenticated extension namespace required.');
      if(mapi&&Object.keys(args).some(k=>!['cluster','key','value','ttlMs'].includes(k)))fail('INVALID_REQUEST','Unexpected storage argument.');
      return db.operations[op](args,ctx);
    });
  }
  for(const [op,handler] of [['register',a=>db.registerProvider(a.id,a.adapter)],['unregister',a=>db.removeProvider(a.id)]]){
    system.registerApi(apiContract('database.provider.'+op,'Trusted host provider '+op,{id:'provider ID',...(op==='register'?{adapter:'trusted adapter implementation'}:{})},'void',{request:{id:'future-provider',...(op==='register'?{adapter:'<trusted implementation>'}:{})},response:null},{errors}),handler);
  }
  // Future distributed/streaming interfaces remain declarations, not fake handlers.
  for(const [id,description,request,response,example] of [
    ['database.backup.incremental.create','Future provider-native incremental backup.',{base:'verified backup ID',target:'backup node ID',revision:'integer',confirm:'boolean'},{id:'backup ID',base:'backup ID',checksum:'string'},{base:'backup-id',target:'archive',revision:0,confirm:true}],
    ['database.backup.incremental.restore','Future incremental-chain restore to isolated target.',{id:'backup ID',target:'node ID',revision:'integer',confirm:'boolean'},{verified:'boolean',routeChanged:'boolean'},{id:'backup-id',target:'restore',revision:0,confirm:true}],
    ['database.coordinator.lease.acquire','Future distributed fenced routing lease; no active implementation.',{owner:'trusted coordinator ID',ttlMs:'integer'},{lease:'opaque token',fence:'monotonic integer',expiresAt:'timestamp'},{owner:'coordinator-a',ttlMs:10000}],
    ['database.coordinator.lease.renew','Future distributed fenced lease renewal.',{lease:'opaque token',fence:'integer',ttlMs:'integer'},{expiresAt:'timestamp'},{lease:'<token>',fence:1,ttlMs:10000}],
    ['database.coordinator.lease.release','Future distributed fenced lease release.',{lease:'opaque token',fence:'integer'},{released:'boolean'},{lease:'<token>',fence:1}]
  ])system.registerApi(apiContract(id,description,request,response,{request:example,response:{code:'SERVICE_UNAVAILABLE'}},{errors}));
  for(const target of ['balancer','backup-policy','topology-cache','health','metrics','connections'])system.registerReset({id:'database.'+target,module:'database',description:'Reset '+target+' without deleting database records or topology.',scopes:['precise','partial','global']},()=>db.reset(target));

  if(parameters){
    for(const {group,fields,get,set} of parameterGroups){
      const contracts=fields.map(([key,argument,defaultValue,validate,description])=>({id:group+'.'+key,defaultValue,validate:key==='healthMaxAge'?v=>validate(v)&&v>=8*(healthIntervalMs||5000):validate,description,mode:'dynamic',type:Array.isArray(defaultValue)?'integer[]':'integer'}));
      async function read(){const result=await system.invokeInternal('database.'+get,{}),values=result.config??result.policy;return {revision:result.revision,values:Object.fromEntries(fields.map(([key])=>[group+'.'+key,values[key]]))};}
      const argsFor=(patch,revision)=>{const args={revision,confirm:true};for(const [key,arg] of fields)if(Object.hasOwn(patch,group+'.'+key))args[arg]=key==='weights'?patch[group+'.'+key].join(','):patch[group+'.'+key];return args;};
      parameters.register(group,{contracts,read,async apply(patch,revision){await system.invokeInternal('database.'+set,argsFor(patch,revision));return read();},async reset(patch,revision){await db.operations[set](argsFor(patch,revision));return read();}});
    }
  }
  let pending;const timer=healthIntervalMs>0?setInterval(()=>{if(!pending)pending=db.refreshDue().finally(()=>{pending=null;});},healthIntervalMs):null;timer?.unref();
  return {async close(){if(timer)clearInterval(timer);await pending;await db.close();}};
}
