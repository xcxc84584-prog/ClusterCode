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
export function createSystem({authorize=()=>null,initial,persist,audit=()=>{},fabricLimits={}}={}){
  let auditErrors=0;
  const management=new Map();
  const record=event=>{try{audit({...event,ts:new Date().toISOString()});}catch{auditErrors++;}};
  const tree=createModuleTree(JSON.parse(readFileSync(new URL('../config/module-tree.json',import.meta.url),'utf8')));
  const fabric=createFabric({tree,resolver:createAddressResolver(tree),audit:record,limits:fabricLimits});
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
      record({event:'system.management.request',operation:def.operation,actor:actor.id,traceId,mutation});
      try{
        if(external?.def.mutation&&reset.busy())fail('RESET_BUSY','Wait for reset completion.');
        const result=external?await api.invokeInternal(external.apiId,args,{actor,signal,traceId}):await api.invokeInternal('system.'+def.operation.replaceAll(' ','.'),args,{actor,signal,traceId});
        record({event:'system.management.result',operation:def.operation,actor:actor.id,traceId,mutation,durationMs:Date.now()-started,outcome:'ok'});
        return result;
      }catch(error){
        record({event:'system.management.result',operation:def.operation,actor:actor.id,traceId,mutation,durationMs:Date.now()-started,outcome:'failed',code:error.code??'ERROR'});
        throw error;
      }
    }};
  }
  for(const def of fabricCommands){
    const id='fabric.'+def.operation;
    const operation=def.operation==='topology'?()=>fabric.describe():def.operation==='stats'?()=>fabric.stats():args=>{api.identity(args.id);return fabric.resolve(args.id);};
    const validated=(raw)=>operation(validateArgs(def,raw??{}));
    management.set(def.path,{def,apiId:id});
    const request=def.operation==='resolve'?{id:'database.query'}:{};
    const response=def.operation==='resolve'?{id:'API ID',address:'logical API address',owner:'module ID',path:'direct-child module path'}:def.operation==='stats'?{ports:'per-owner request counters',auditErrors:'integer'}:{topology:'module tree',ports:'integer'};
    const example=def.operation==='resolve'?fabric.resolve('database.query'):def.operation==='stats'?{ports:[],auditErrors:0}:fabric.describe();
    api.register(apiContract(id,def.description,fields(def),response,{request,response:example}),validated);
  }
  // Caller authentication for extensions is the host's responsibility. No
  // unrestricted invocation command or API handler references are exposed.
  return {source,registerApi,registerReset,registerManagement(def,handler){if(!/^diagnosis (?!system )[a-z][a-z0-9-]*(?: [a-z][a-z0-9-]*){1,6}$/.test(def.path)||commands.has(def.path)||management.has(def.path)||typeof handler!=='function')fail('INVALID_COMMAND','Invalid management registration.');management.set(def.path,{def,apiId:def.path.slice(10).replaceAll(' ','.')});return (raw,context={})=>{if(def.mutation&&reset.busy())fail('RESET_BUSY','Wait for reset completion.');if(context.signal?.aborted)fail('CANCELLED','Request cancelled.');return handler(validateArgs(def,raw??{}),context);};},invokeInternal:api.invokeInternal,bindApi:api.bind,bindReset:reset.bind,invokeExtension:api.invokeExtension,stats:()=>({auditErrors})};
}
