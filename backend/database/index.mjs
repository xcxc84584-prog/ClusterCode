import {apiContract} from '../../ui/api-contract.mjs';
import {databaseCommands} from '../../ui/database-commands.mjs';
import {createAdapters} from './adapters.mjs';
import {createNeonAdapter} from './neon.mjs';
import {createCoordinator} from './coordinator.mjs';
import {fail} from '../api-registry.mjs';
const errors=['INVALID_REQUEST','PERMISSION_DENIED','SERVICE_UNAVAILABLE','REVISION_CONFLICT','CONFIRM_REQUIRED','DATABASE_BUSY','NODE_UNAVAILABLE','NO_ELIGIBLE_NODE','DATABASE_REQUEST_FAILED','CHECKSUM_MISMATCH','BACKPRESSURE','INVALID_TARGET'];
const page={items:'array',total:'integer',nextCursor:'string|null',revision:'integer'};
const examples={
 'provider.list':{limit:10},'cluster.list':{limit:10},'cluster.describe':{id:'DB02'},'node.list':{cluster:['DB02']},'node.describe':{id:['node01']},
 'node.register':{id:'node01',cluster:'DB02',provider:'neon',group:'storage01',endpoint:'ep-example.neon.tech',credential:'DATABASE_URL',role:'primary',revision:0,confirm:true},
 'node.validate':{id:'node01',revision:1,confirm:true},'node.health':{id:'node01'},'node.drain':{id:'node01',revision:2,confirm:true},'node.remove':{id:'node01',revision:3,confirm:true},
 'shard.list':{cluster:'DB02'},'shard.locate':{cluster:'DB02',namespace:'example',key:'record'},'shard.migrate':{cluster:'DB02',shard:7,target:'node02',revision:4,confirm:true},
 'routing.configure':{maxactive:8,revision:4,confirm:true},'storage.purge':{id:'cache01',revision:4,confirm:true},'backup.create':{shard:7,target:'backup01',revision:4,confirm:true},
 'backup.verify':{id:'backup-id'},'backup.restore':{id:'backup-id',target:'node02',revision:5,confirm:true},'backup.delete':{id:'backup-id',revision:5,confirm:true},
 'metrics.query':{x:'time',y:'database.request.latency',range:'1h'}
};
const nodeSchema={id:'string',cluster:'DB01|DB02|DB03',provider:'string',group:'string',endpoint:'string',role:'primary|replica',status:'pending|online|draining',observation:'runtime health, active, request and failure counts, latency, capacity and last check; nullable unknowns'};
const nodeExample={id:'node01',cluster:'DB02',provider:'neon',group:'storage01',endpoint:'ep-example.neon.tech',role:'primary',status:'pending',observation:{health:'unknown',active:0,requests:0,failures:0,streak:0,latency:null,checked:null,until:0,usedBytes:null,capacityBytes:null}};
const configSchema={maxActive:8,healthMaxAge:60000,breakerMs:30000,maxFailures:3,weights:[35,35,20,10]};
const responses={
 'cluster.describe':{id:'DB01|DB02|DB03',nodes:'NodeView[]',revision:'integer'},
 'node.register':{node:nodeSchema,revision:'integer'},'node.validate':{node:nodeSchema,revision:'integer'},'node.health':nodeSchema,
 'node.drain':{revision:'integer'},'node.remove':{revision:'integer'},
 'topology.get':{revision:'integer',shards:'map of cluster:shard to primary ID',nodes:'NodeView[]'},
 'shard.locate':{cluster:'DB01|DB02',shard:'integer',node:'string|null',revision:'integer'},
 'shard.migrate':{revision:'integer',checksum:'SHA-256 hex',count:'integer',sourceRetained:'boolean'},
 'routing.status':{revision:'integer',active:'integer',maintenance:'boolean',config:'RoutingConfig',nodes:'NodeView[]'},
 'routing.configure':{revision:'integer',config:'RoutingConfig'},'storage.purge':{deleted:'integer 0–1000'},
 'backup.create':{id:'UUID',revision:'integer',count:'integer',checksum:'SHA-256 hex'},
 'backup.verify':{id:'UUID',verified:'boolean'},
 'backup.restore':{id:'UUID',target:'node ID',verified:'boolean',routeChanged:'boolean',revision:'integer'},
 'backup.delete':{revision:'integer'},'metrics.query':{points:'{x:number|string,y:number}[] (up to 120)'}
};
const listItems={'provider.list':'{id,capabilities[]}','cluster.list':'{id,nodes,storageGroups,healthy}','node.list':'NodeView','node.describe':'NodeView','shard.list':'{id,node}','backup.list':'{id,node,shard,created,checksum,count}'};
const response=op=>listItems[op]?{...page,items:listItems[op]+'[]'}:responses[op];
const examplesOut={
 'cluster.describe':{id:'DB02',nodes:[],revision:0},
 'node.register':{node:nodeExample,revision:1},'node.validate':{node:{...nodeExample,status:'online',observation:{...nodeExample.observation,health:'healthy'}},revision:2},
 'node.health':{...nodeExample,status:'online',observation:{...nodeExample.observation,health:'healthy'}},
 'node.drain':{revision:3},'node.remove':{revision:4},
 'topology.get':{revision:0,shards:{},nodes:[]},'shard.locate':{cluster:'DB02',shard:7,node:null,revision:0},
 'shard.migrate':{revision:5,checksum:'<sha256>',count:10,sourceRetained:true},
 'routing.status':{revision:0,active:0,maintenance:false,config:configSchema,nodes:[]},'routing.configure':{revision:5,config:configSchema},
 'storage.purge':{deleted:0},'backup.create':{id:'backup-id',revision:5,count:10,checksum:'<sha256>'},
 'backup.verify':{id:'backup-id',verified:true},'backup.restore':{id:'backup-id',target:'node02',verified:true,routeChanged:false,revision:5},'backup.delete':{revision:6},
 'metrics.query':{points:[]}
};
const sample=op=>listItems[op]?{items:[],total:0,nextCursor:null,revision:0}:examplesOut[op];
export function installDatabase(system,{adapter=createNeonAdapter(),initial,persist,audit,now,healthIntervalMs=0}={}){
  const providers=createAdapters();providers.register('neon',adapter);
  const db=createCoordinator({adapters:providers,initial,persist,audit,now});
  for(const def of databaseCommands){
    const op=def.operation,id='database.'+op,handler=db.operations[op];
    const request=Object.fromEntries(def.params.map(p=>[p.name.toLowerCase(),{type:p.type,required:!!p.required,...(p.values?{enum:p.values}:{})}]));
    system.registerApi(apiContract(id,def.description,request,response(op),{request:examples[op]??{},response:sample(op)},{errors}),handler);
    system.registerManagement(def,handler);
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
  for(const target of ['balancer','topology-cache','health','metrics','connections'])system.registerReset({id:'database.'+target,module:'database',description:'Reset '+target+' without deleting database records or topology.',scopes:['precise','partial','global']},()=>db.reset(target));
  let pending;const timer=healthIntervalMs>0?setInterval(()=>{if(!pending)pending=db.refreshDue().finally(()=>{pending=null;});},healthIntervalMs):null;timer?.unref();
  return {async close(){if(timer)clearInterval(timer);await pending;await db.close();}};
}
