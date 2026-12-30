import {readFileSync} from 'node:fs';
import {createModuleTree} from '../dcam/module/dependency-tree.mjs';
import {createAddressResolver} from '../dcam/address/api-address.mjs';
import {createFabric} from '../fabric/dispatch.mjs';
import {fabricCommands} from '../contracts/public/fabric-commands.mjs';
import {randomUUID} from 'node:crypto';
import {apiContract} from '../contracts/public/api-contract.mjs';
import {systemCommands} from '../contracts/public/system-commands.mjs';
import {createApiRegistry,exactIds,fail} from '../dcam/module/api-registry.mjs';
import {createResetRegistry} from '../dcam/control/reset-registry.mjs';
import {uiContracts,uiResetContracts} from './ui-catalog.mjs';

const commands=new Map(systemCommands.map(c=>[c.path,c]));
const fields=def=>Object.fromEntries(def.params.map(p=>[p.name.toLowerCase(),{type:p.type,required:!!p.required,...(p.values?{enum:p.values}:{})}]));
const validateArgs=(def,raw)=>{
  if(!raw||typeof raw!=='object'||Array.isArray(raw))fail('INVALID_REQUEST','Expected argument object.');
  const result=Object.create(null);
  for(const p of def.params){
    const name=p.name.toLowerCase(),v=raw[name];
    if(v===undefined){if(p.required)fail('MISSING_PARAMETER',p.name);continue;}
    if(p.type==='string'&&(typeof v!=='string'||v.length>512)||
       p.type==='integer'&&(!Number.isSafeInteger(v)||v<0)||
       p.type==='enum'&&!p.values.includes(v)||
       p.type==='switch'&&typeof v!=='boolean'||
       p.type==='list'&&(!Array.isArray(v)||!v.length||v.length>100||!v.every(x=>typeof x==='string'&&x.length>0&&x.length<=128)))fail('INVALID_REQUEST',p.name);
    result[name]=v;
  }
  if(Object.keys(raw).some(k=>!def.params.some(p=>p.name.toLowerCase()===k)))fail('INVALID_REQUEST','Unknown arguments.');
  return result;
};
const sampleRequests={
  'api list':{module:['system'],limit:10},'api describe':{id:['system.api.list'],limit:1},
  'api example':{id:['system.api.list']},'api dependency':{id:['system.api.list']},'api validate':{module:['system']},
  'api identity get':{id:['system.api.list']},
  'api identity set':{id:['system.api.available'],type:'mapi',revision:0,confirm:true},
  'api identity reset':{id:['system.api.available'],revision:0,confirm:true},
  'reset list':{limit:10},'reset describe':{target:['system.api.identity']},
  'reset precise':{target:['system.api.identity'],dryrun:true},
  'reset partial':{module:['system'],dryrun:true},'reset global':{dryrun:true},
  'reset status':{id:'<job-id>'},'reset history':{limit:10}
};
const pageSchema={items:'array',total:'integer',nextCursor:'string|null',revision:'integer (API lists only)'};
export function createSystem({authorize=()=>null,initial,persist,audit=()=>{},fabricLimits={},fabricLimitState,fabricLimitPersist=()=>{},auditLog}={}){
  let auditErrors=0;
  const management=new Map();
  const record=event=>{try{if(audit({...event,ts:new Date().toISOString()})===false)auditErrors++;}catch{auditErrors++;}};
  const tree=createModuleTree(JSON.parse(readFileSync(new URL('../config/module-tree.json',import.meta.url),'utf8')));
  const portDefaults={database:0,extension:0};
  const validPortLimit=n=>Number.isSafeInteger(n)&&n>=0&&n<=8192;
  let portState=fabricLimitState??{revision:0,limits:{...portDefaults,...Object.fromEntries(Object.entries(fabricLimits).filter(([id])=>Object.hasOwn(portDefaults,id)))}};
  if(!Number.isSafeInteger(portState.revision)||portState.revision<0||!portState.limits||Object.keys(portState.limits).some(k=>!Object.hasOwn(portDefaults,k))||Object.keys(portDefaults).some(k=>!validPortLimit(portState.limits[k])))fail('INVALID_CONFIG','Invalid saved Fabric limits.');
  const limits=()=>({...fabricLimits,...portState.limits});
  const fabric=createFabric({tree,resolver:createAddressResolver(tree),audit:event=>{try{if(audit(event)===false)throw Error('Audit admission rejected');}catch(error){auditErrors++;throw error;}},limits:limits()});
  const api=createApiRegistry({initial,persist,dispatch:fabric.dispatch});
  const reset=createResetRegistry({revision:api.revision,audit:record});
  for(const c of uiContracts)api.register(c);
  for(const c of uiResetContracts)reset.register(c);
  reset.register({id:'system.api.identity',module:'system',description:'Restore persisted API identity defaults without deleting business data.',scopes:['precise','partial','global']},()=>api.resetAll(api.revision()));
  const operations={
    'api list':args=>api.list(args),
    'api describe':args=>api.list(args,'describe'),
    'api example':args=>api.list(args,'example'),
    'api dependency':args=>api.list(args,'dependency'),
    'api validate':args=>api.list(args,'validate'),
    'api identity get':args=>{const ids=exactIds(args.id);ids.forEach(api.identity);return api.list({...args,id:ids});},
    'api identity set':args=>identity(args,args.type),
    'api identity reset':args=>identity(args),
    'reset list':args=>reset.list(args),
    'reset describe':args=>reset.describe(args.target),
    'reset precise':(args,ctx)=>runReset('precise',args.target,args,ctx),
    'reset partial':(args,ctx)=>runReset('partial',args.module,args,ctx),
    'reset global':(args,ctx)=>runReset('global',[],args,ctx),
    'reset status':args=>reset.status(args.id),
    'reset history':args=>reset.history(args)
  };
  function identity(args,type) {
    if(reset.busy())fail('RESET_BUSY','Wait for reset completion.');
    if(args.confirm!==true)fail('CONFIRM_REQUIRED','Add -Confirm.');
    const ids=exactIds(args.id);
    for(const id of ids)api.identity(id); // reject partial updates / absent exact targets
    return api.setIdentity(ids,type,args.revision);
  }
  function runReset(scope,targets,args,ctx) {
    if(args.dryrun===true){
      if(args.plan||args.confirm||args.confirmglobal||args.revision!==undefined)fail('INVALID_REQUEST','Preview and execution are separate.');
      return reset.plan({scope,targets,owner:ctx.actor.id});
    }
    return reset.execute({scope,targets,planId:args.plan,expectedRevision:args.revision,confirm:args.confirm,confirmGlobal:args.confirmglobal,owner:ctx.actor.id});
  }
  // Bind management contracts to actual handlers. Aliases share one API.
  for(const def of systemCommands){
    if(def.operation!==def.path.slice('diagnosis system '.length))continue;
    const operation=def.operation,id='system.'+operation.replaceAll(' ','.');
    const response=operation.startsWith('reset ')&&!['reset list','reset history'].includes(operation)?{result:'reset target, preview or job record (operation-dependent)'}:pageSchema;
    const exampleResponse=operation.startsWith('reset ')&&!['reset list','reset history'].includes(operation)?
      (['reset precise','reset partial','reset global'].includes(operation)?{id:'<plan-id>',scope:operation.split(' ')[1],targets:['system.api.identity'],revision:0,skipped:[]}:{result:'<reset record>'}):
      {items:[],total:0,nextCursor:null,revision:0};
    api.register(apiContract(id,def.description,fields(def),response,{request:sampleRequests[operation]??{},response:exampleResponse}),(raw,ctx={})=>operations[operation](validateArgs(def,raw??{}),{...ctx,actor:ctx.actor??{id:'internal',role:'admin'}}));
  }
  api.register(apiContract('system.api.available','List only APIs granted to an authenticated extension.',
    {limit:'integer 1–100?',cursor:'string?'},pageSchema,{request:{limit:20},response:{items:[],total:0,nextCursor:null}},
    {defaultIdentity:'sapi',allowedIdentities:['sapi','mapi']}),(args,{principal})=>{if(!principal)fail('PERMISSION_DENIED','Extension identity required.');return api.listGranted(principal,args??{});});
  api.register(apiContract('system.api.register','Trusted deploy-time registration, returns a lease disposer.',
    {contract:'API contract',handler:'trusted function?'},'local disposer function',{request:{contract:'<contract>'},response:'<disposer>'}),(args)=>api.register(args.contract,args.handler));
  api.register(apiContract('system.api.access.check','Check a trusted authenticated extension principal against current identity and grants.',
    {principal:'authenticated principal',id:'API ID'},'boolean',{request:{id:'system.api.available',principal:{kind:'extension',id:'example',grants:[]}},response:false}),
    args=>api.checkExtension(args.principal,args.id));
  api.register(apiContract('system.reset.register','Trusted deploy-time reset registration, returns a lease disposer.',
    {contract:'reset target contract',handler:'trusted function?'},'local disposer function',{request:{contract:'<contract>'},response:'<disposer>'}),args=>reset.register(args.contract,args.handler));
  // Registration methods are injected into trusted deploy-time modules, never
  // reachable from the remote command tree or untrusted extension data.
  const registerApi=(contract,handler)=>api.register(contract,handler);
  const registerReset=(contract,handler)=>reset.register(contract,handler);
  function source(authContext){
    return {query(args,context){return this.execute({path:'diagnosis database metrics query',args:{x:args.x,y:args.y,range:args.range}},context);},async execute(request,{signal}={}){
      const actor=await authorize(authContext);
      if(!actor||actor.role!=='admin'||typeof actor.id!=='string'||!actor.id)fail('PERMISSION_DENIED','Administrator authorization required.');
      if(signal?.aborted)fail('CANCELLED','Request cancelled.');
      const external=management.get(request?.path);
      const def=commands.get(request?.path)??external?.def;
      if(!def)fail('SOURCE_UNAVAILABLE','Management operation not implemented.');
      const args=validateArgs(def,request.args??{});
      const mutation=external?.def.mutation===true||/^api identity (set|reset)$/.test(def.operation)||/^reset (precise|partial|global)$/.test(def.operation)&&!args.dryrun;
      const traceId=randomUUID(),started=Date.now();
      record({event:'system.management.request',operation:def.operation,actor:actor.id,principalId:actor.id,principalType:actor.role,traceId,mutation});
      try{
        if(external?.def.mutation&&reset.busy())fail('RESET_BUSY','Wait for reset completion.');
        const result=external?await api.invokeInternal(external.apiId,args,{actor,signal,traceId}):await api.invokeInternal('system.'+def.operation.replaceAll(' ','.'),args,{actor,signal,traceId});
        record({event:'system.management.result',operation:def.operation,actor:actor.id,principalId:actor.id,principalType:actor.role,traceId,mutation,durationMs:Date.now()-started,outcome:'ok'});
        return result;
      }catch(error){
        record({event:'system.management.result',operation:def.operation,actor:actor.id,principalId:actor.id,principalType:actor.role,traceId,mutation,durationMs:Date.now()-started,outcome:'failed',code:error.code??'ERROR'});
        throw error;
      }
    }};
  }
  const portRead=()=>structuredClone(portState);
  function portConfigure(args){
    if(args.confirm!==true)fail('CONFIRM_REQUIRED','Add -Confirm.');
    if(args.revision!==portState.revision)fail('REVISION_CONFLICT','Refresh Fabric revision.');
    if(!Object.keys(portDefaults).some(k=>args[k]!==undefined))fail('INVALID_REQUEST','Specify at least one port limit.');
    const next={revision:portState.revision+1,limits:{...portState.limits}};
    for(const key of Object.keys(portDefaults))if(args[key]!==undefined){if(!validPortLimit(args[key]))fail('INVALID_VALUE','Use 0–8192.');next.limits[key]=args[key];}
    fabricLimitPersist(next,portState.revision);portState=next;fabric.configure(limits());return portRead();
  }
  reset.register({id:'fabric.ports',module:'fabric',description:'Restore port admission limits without stopping active calls.',scopes:['precise','partial','global']},()=>portConfigure({revision:portState.revision,confirm:true,...portDefaults}));
  function registerFabricParameters(parameters){
    const group='fabric.port',keys=Object.keys(portDefaults);
    const read=()=>({revision:portState.revision,values:Object.fromEntries(keys.map(k=>[group+'.'+k,portState.limits[k]]))});
    const apply=(patch,revision)=>{portConfigure({revision,confirm:true,...Object.fromEntries(keys.filter(k=>Object.hasOwn(patch,group+'.'+k)).map(k=>[k,patch[group+'.'+k]]))});return read();};
    parameters.register(group,{contracts:keys.map(k=>({id:group+'.'+k,defaultValue:portDefaults[k],validate:validPortLimit,description:'Maximum active '+k+' Fabric calls; 0 disables the port-specific bound',mode:'dynamic',type:'integer'})),read,apply,reset:apply});
  }
  for(const def of fabricCommands){
    const id='fabric.'+def.operation;
    if(def.alias){management.set(def.path,{def,apiId:id});continue;}
    const operation=def.operation==='topology'?()=>fabric.describe():def.operation==='topology.check'?()=>fabric.check():def.operation==='stats'?()=>fabric.stats():def.operation==='limit.get'?portRead:def.operation==='limit.configure'?portConfigure:def.operation==='audit'?(args,ctx)=>{if(!auditLog)fail('SERVICE_UNAVAILABLE','No audit sink attached.');return auditLog.query(args,ctx);}:def.operation==='audit.stats'?()=>{if(!auditLog)fail('SERVICE_UNAVAILABLE','No audit sink attached.');return auditLog.stats();}:args=>{api.identity(args.id);return fabric.resolve(args.id);};
    const validated=(raw,ctx)=>operation(validateArgs(def,raw??{}),ctx);
    management.set(def.path,{def,apiId:id});
    const request=def.operation==='resolve'?{id:'database.query'}:def.operation==='limit.configure'?{database:256,revision:0,confirm:true}:def.operation==='audit'?{at:'2026-12-10T00:00:00+08:00',window:'12h',event:'fabric.result',limit:20}:{};
    const response=def.operation.startsWith('limit.')?{revision:'integer',limits:{database:'integer',extension:'integer'}}:def.operation==='resolve'?{id:'API ID',address:'logical API address',owner:'module ID',path:'direct-child module path'}:def.operation==='stats'?{ports:'per-owner request counters',auditErrors:'integer'}:def.operation==='audit'?{source:'runtime-recent | archive | legacy-jsonl',items:'audit event[]',from:'ISO timestamp (archive only)',to:'ISO timestamp (archive only)',nextCursor:'string|null (archive only)',scan:'bounded query diagnostics (archive only)'}:def.operation==='topology.check'?{valid:'boolean',instances:'integer',distributed:'boolean',nodeCount:'integer',portCount:'integer',maxDepth:'integer',missing:'module ID[]',unexpected:'module ID[]',owners:'{module,owner,path}[]'}:def.operation==='audit.stats'?{accepted:'integer',persisted:'integer',dropped:'integer',failed:'integer',writeErrors:'integer',inFlight:'integer',queued:'integer',recent:'integer',maxQueued:'integer',batchSize:'integer',recentLimit:'integer',archive:'runtime compression and query counters'}:{topology:'module tree',ports:'integer'};
    const example=def.operation.startsWith('limit.')?{revision:def.operation==='limit.configure'?1:0,limits:{database:def.operation==='limit.configure'?256:0,extension:0}}:def.operation==='resolve'?fabric.resolve('database.query'):def.operation==='stats'?{ports:[],auditErrors:0}:def.operation==='audit'?{source:'archive',from:'2026-12-09T04:00:00.000Z',to:'2026-12-09T16:00:00.000Z',items:[],nextCursor:null,scan:{frames:0,hours:12,bytesRead:0,corruptFrames:0}}:def.operation==='topology.check'?fabric.check():def.operation==='audit.stats'?{accepted:0,persisted:0,dropped:0,failed:0,writeErrors:0,inFlight:0,queued:0,recent:0,maxQueued:4096,batchSize:128,recentLimit:2000,archive:{batches:0,originalBytes:0,storedBytes:0,occurrences:0,uniqueBodies:0,activeQueries:0}}:fabric.describe();
    api.register(apiContract(id,def.description,fields(def),response,{request,response:example},{errors:['INVALID_REQUEST','PERMISSION_DENIED','SERVICE_UNAVAILABLE','INVALID_LIMIT','INVALID_TIME_RANGE','INVALID_FILTER','INVALID_CURSOR','STALE_CURSOR','CANCELLED','INVALID_VALUE','REVISION_CONFLICT','CONFIRM_REQUIRED','UNKNOWN_API','RESET_BUSY','BACKPRESSURE']}),validated);
  }
  // Caller authentication for extensions is the host's responsibility. No
  // unrestricted invocation command or API handler references are exposed.
  return {source,registerApi,registerReset,registerFabricParameters,registerManagement(def,handler){if(!/^diagnosis (?!system )[a-z][a-z0-9-]*(?: [a-z][a-z0-9-]*){1,6}$/.test(def.path)||commands.has(def.path)||management.has(def.path)||typeof handler!=='function')fail('INVALID_COMMAND','Invalid management registration.');management.set(def.path,{def,apiId:def.path.slice(10).replaceAll(' ','.')});return (raw,context={})=>{if(def.mutation&&reset.busy())fail('RESET_BUSY','Wait for reset completion.');if(context.signal?.aborted)fail('CANCELLED','Request cancelled.');return handler(validateArgs(def,raw??{}),context);};},invokeInternal:api.invokeInternal,bindApi:api.bind,bindReset:reset.bind,invokeExtension:api.invokeExtension,stats:()=>({auditErrors})};
}
