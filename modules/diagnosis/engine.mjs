import {createCommandRegistry,tokenize} from '../../contracts/public/command-parser.mjs';
import {diagnosisCommands,diagnosisContract as c} from '../../contracts/public/diagnosis-identity-apis.mjs';
import {controlCommands} from '../../contracts/public/control-apis.mjs';
import {systemCommands} from '../../contracts/public/system-commands.mjs';
import {iamCommands} from '../../contracts/public/iam-apis.mjs';
import {taskCommands} from '../../contracts/public/task-apis.mjs';
import {iamPolicyFields,runtimePolicyFields} from '../../contracts/public/iam-policy.mjs';
import {auditFilters,publicActor} from '../../contracts/public/diagnosis-policy.mjs';
import {fail} from '../../contracts/primitives.mjs';
const catalogOps=new Set(['api list','api describe','api example','api dependency','api validate','api identity get']);
const catalog=systemCommands.filter(d=>catalogOps.has(d.operation)).map(d=>({...d,scope:'identity.read',apiId:'diagnosis.'+d.operation.replaceAll(' ','.')}));
const iam=iamCommands.map(d=>({...d,scope:'iam.manage',admin:true,apiId:'diagnosis.iam.'+d.operation}));
const tasks=taskCommands.map(d=>({...d,scope:'task.read',admin:true,apiId:'task.status'}));
const cleanup={path:'diagnosis task cleanup run',description:'Run bounded durable IAM cleanup.',params:[{name:'Confirm',type:'switch'}],scope:'task.run',admin:true,apiId:'diagnosis.task.cleanup'};
const defs=[...diagnosisCommands,...catalog,...iam,...tasks,cleanup,...controlCommands];
const allowed=(d,a)=>!!a&&a.scopes.includes(d.scope)&&(!d.admin||a.role==='admin')&&(!d.human||a.actorType!=='agent');
const spec=d=>Object.fromEntries(d.params.map(p=>[p.name.toLowerCase(),{type:p.type,required:!!p.required}]));
const sample=p=>p.type==='integer'?0:p.type==='switch'?true:p.type==='list'?['<id>']:p.type==='enum'?p.values[0]:'<'+p.name.toLowerCase()+'>';
const requiredExample=d=>Object.fromEntries(d.params.filter(p=>p.required).map(p=>[p.name.toLowerCase(),sample(p)]));
const examples={
 'diagnosis.parameter.get':{request:{id:'runtime.edge.netConcurrency'},response:{id:'runtime.edge.netConcurrency',value:32,revision:0}},
 'diagnosis.reset.global':{request:{dryrun:true},response:{id:'<plan-id>',scope:'global',revision:0,targets:['system.api.identity']}},
 'diagnosis.reset.precise':{request:{target:['system.api.identity'],dryrun:true},response:{id:'<plan-id>',revision:0,scope:'precise'}},
 'diagnosis.reset.partial':{request:{module:['net'],dryrun:true},response:{id:'<plan-id>',revision:0,scope:'partial'}},
 'diagnosis.identity.get':{request:{},response:{id:'<uuid>',role:'visitor',actorType:'user',scopes:['identity.read']}},
 'diagnosis.log.query':{request:{self:true,window:'12h'},response:{items:[],nextCursor:null}},
 'diagnosis.parameter.set':{request:{id:'runtime.edge.netConcurrency',value:'32',revision:0,confirm:true},response:{revision:1,value:32}},
 'diagnosis.task.cleanup':{request:{confirm:true},response:{status:'paused',checkpoint:{batches:1}}}
};
const deps={
 'diagnosis.log.observation.list':['database.control.observationquery'],'diagnosis.supplier.observations.durable':['database.control.observationmetrics'],'diagnosis.system.config.status':['database.control.get','database.runtime.get'],'diagnosis.supplier.metrics.query':['database.control.metrics'],
 'diagnosis.supplier.capability.switch':['database.control.get','database.control.configure'],'diagnosis.supplier.capability.enable':['database.control.get','database.control.configure'],'diagnosis.supplier.capability.disable':['database.control.get','database.control.configure'],
 'diagnosis.iam.level.list':['database.control.memberlevels'],'diagnosis.iam.level.register':['database.control.memberregister'],'diagnosis.iam.identity.get':['database.control.principal'],'diagnosis.iam.identity.set':['database.control.principalset'],
 'diagnosis.log.query':['database.diagnosis.logs'],
 'diagnosis.health':['database.iam.policy','database.runtime.get'],
 'diagnosis.parameter.list':['database.iam.policy','database.runtime.get'],
 'diagnosis.parameter.get':['database.iam.policy','database.runtime.get'],
 'diagnosis.parameter.set':['database.iam.configure','database.runtime.configure'],
 'diagnosis.iam.policy':['database.iam.policy'],'diagnosis.iam.configure':['database.iam.configure'],'diagnosis.iam.logs':['database.iam.logs'],
 'diagnosis.task.cleanup':['task.cleanup.run']
};
export const engineContracts=[
 c('diagnosis.execute','Execute one registered command under verified actor context.',{line:'bounded command string'},{result:'command result'}, {line:'whoami'},{result:{role:'visitor'}},['database.diagnosis.audit']),
 c('diagnosis.catalog','List executable command definitions for authenticated identity.',{}, {commands:'command metadata[]'}, {},{commands:[]}),
 c('diagnosis.complete','Return authorized command completions.',{line:'command prefix'},{items:'string[]'},{line:'agent token '},{items:['create','list']}),
 ...[...new Map(defs.filter(d=>d.apiId.startsWith('diagnosis.')).map(d=>[d.apiId,d])).values()].map(d=>{
  const e=examples[d.apiId]??{request:requiredExample(d),response:{result:'<contract result>'}};
  return c(d.apiId,d.description,spec(d),{result:'command-specific structured result'},e.request,e.response,deps[d.apiId]??[]);
 })
];
const fieldEntries=[
 ...iamPolicyFields.map(f=>({...f,id:'iam.policy.'+f.key,group:'iam'})),
 ...runtimePolicyFields.map(f=>({...f,id:'runtime.edge.'+f.key,group:'runtime'}))
];
const fieldById=id=>fieldEntries.find(f=>f.id.toLowerCase()===String(id).toLowerCase());
const windowHours=value=>{if(value===undefined)return 12;const m=/^(\d{1,3})(h|d)$/.exec(value);if(!m)fail('INVALID_REQUEST','Use an hour or day window.');return Number(m[1])*(m[2]==='d'?24:1);};
export function createDiagnosisEngine({call,apiList,policy,stats,audit=()=>{},available=()=>true,controlHandlers={}}){
 const readGroup=(f,ctx)=>call(f.group==='iam'?'database.iam.policy':'database.runtime.get',{},ctx);
 const current=(f,p)=>({id:f.id,value:f.group==='iam'?p[f.key]:p.values[f.key],revision:p.revision,defaultValue:f.value,min:f.min,max:f.max,mode:'dynamic',description:f.description});
 const handlers={...controlHandlers,
  'diagnosis.identity.get':(_a,ctx)=>publicActor(ctx.actor),
  'diagnosis.log.query':(a,ctx)=>{
   if(ctx.actor.role!=='admin'&&a.user&&a.user!==ctx.actor.id)fail('PERMISSION_DENIED','Only your own logs are available.');
   return call('database.diagnosis.logs',auditFilters({user:a.self||ctx.actor.role!=='admin'?ctx.actor.id:a.user,actorType:a.actortype,tokenId:a.agent,traceId:a.trace,transport:a.transport,event:a.event,provider:a.provider,at:a.at,hours:windowHours(a.window),limit:a.limit,cursor:a.cursor,consistency:a.consistency}),ctx);
  },
  'diagnosis.health':async(_a,ctx)=>({edge:'active',iamPolicyRevision:(await call('database.iam.policy',{},ctx)).revision,runtimePolicyRevision:(await call('database.runtime.get',{},ctx)).revision,instanceStats:stats()}),
  'diagnosis.parameter.list':async(a,ctx)=>{
   const fields=fieldEntries.filter(f=>!a.module||f.group===a.module.toLowerCase());
   const groups=await Promise.all([...new Set(fields.map(f=>f.group))].map(async group=>[group,await readGroup({group},ctx)]));
   const map=new Map(groups);return {items:fields.map(f=>current(f,map.get(f.group)))};
  },
  'diagnosis.parameter.get':async(a,ctx)=>{const f=fieldById(a.id);if(!f)fail('INVALID_REQUEST','Unknown edge parameter.');return current(f,await readGroup(f,ctx));},
  'diagnosis.parameter.set':async(a,ctx)=>{
   const f=fieldById(a.id),value=Number(a.value);if(!a.confirm)fail('CONFIRM_REQUIRED','Add -Confirm.');
   if(!f||!/^\d+$/.test(a.value)||!Number.isInteger(value)||value<f.min||value>f.max)fail('INVALID_REQUEST','Invalid parameter value.');
   const p=await call(f.group==='iam'?'database.iam.configure':'database.runtime.configure',f.group==='iam'?{revision:a.revision,[f.key]:value}:{revision:a.revision,patch:{[f.key]:value}},ctx);
   return current(f,p);
  },
  'diagnosis.iam.policy':(_a,ctx)=>call('database.iam.policy',{},ctx),
  'diagnosis.iam.logs':(a,ctx)=>call('database.iam.logs',a,ctx),
  'diagnosis.iam.configure':(a,ctx)=>{
   if(!a.confirm)fail('CONFIRM_REQUIRED','Add -Confirm.');const patch={revision:a.revision};
   for(const f of iamPolicyFields)if(a[f.arg]!==undefined){if(a[f.arg]<f.min||a[f.arg]>f.max)fail('INVALID_REQUEST','Invalid '+f.key);patch[f.key]=a[f.arg];}
   if(Object.keys(patch).length===1)fail('INVALID_REQUEST','Supply a policy value.');
   return call('database.iam.configure',patch,ctx);
  },
  'diagnosis.task.cleanup':(a,ctx)=>{if(!a.confirm)fail('CONFIRM_REQUIRED','Add -Confirm.');return call('task.cleanup.run',{},ctx);},
  'diagnosis.storage.branch.list':(a,ctx)=>{if(ctx.actor.actorType==='agent'&&!ctx.actor.scopes.includes('storage.read'))fail('PERMISSION_DENIED','Missing storage.read scope.');return call('storage.file.branches',{path:a.path,includeArchived:Boolean(a.archived),accountId:a.account??null},ctx);},
  'diagnosis.storage.pointer.get':(a,ctx)=>{if(ctx.actor.actorType==='agent'&&!ctx.actor.scopes.includes('storage.read'))fail('PERMISSION_DENIED','Missing storage.read scope.');return call('storage.pointer.get',{path:a.path,scope:(a.scope??'device').toLowerCase(),deviceId:a.device??null,accountId:a.account??null},ctx);},
  'diagnosis.storage.pointer.select':(a,ctx)=>{
   if(ctx.actor.actorType==='agent'&&!ctx.actor.scopes.includes('storage.write'))fail('PERMISSION_DENIED','Missing storage.write scope.');
   const sc=(a.scope??'device').toLowerCase();
   if(!['device','account'].includes(sc))fail('INVALID_REQUEST','Scope must be device or account.');
   return call('storage.pointer.select',{path:a.path,branchId:a.branch,revision:a.revision??null,scope:sc,deviceId:a.device??null,accountId:a.account??null,plan:a.plan??null,confirm:Boolean(a.confirm)},ctx);
  },
  'diagnosis.storage.pointer.reset':(a,ctx)=>{
   if(ctx.actor.actorType==='agent'&&!ctx.actor.scopes.includes('storage.write'))fail('PERMISSION_DENIED','Missing storage.write scope.');
   const sc=(a.scope??'device').toLowerCase();
   if(!['device','account'].includes(sc))fail('INVALID_REQUEST','Scope must be device or account.');
   return call('storage.pointer.reset',{path:a.path,scope:sc,deviceId:a.device??null,accountId:a.account??null,plan:a.plan??null,confirm:Boolean(a.confirm)},ctx);
  },
  'diagnosis.storage.pointer.status':(a,ctx)=>{if(ctx.actor.actorType==='agent'&&!ctx.actor.scopes.includes('storage.read'))fail('PERMISSION_DENIED','Missing storage.read scope.');return call('storage.pointer.op.status',{id:a.id,accountId:a.account??null},ctx);},
  'diagnosis.storage.pointer.cancel':(a,ctx)=>{if(ctx.actor.actorType==='agent'&&!ctx.actor.scopes.includes('storage.write'))fail('PERMISSION_DENIED','Missing storage.write scope.');return call('storage.pointer.op.cancel',{id:a.id,accountId:a.account??null},ctx);},
  'diagnosis.storage.device.list':(a,ctx)=>{if(ctx.actor.actorType==='agent'&&!ctx.actor.scopes.includes('storage.read'))fail('PERMISSION_DENIED','Missing storage.read scope.');return call('storage.device.list',{accountId:a.account??null},ctx);},
  'diagnosis.storage.device.revoke':(a,ctx)=>{if(ctx.actor.actorType==='agent'&&!ctx.actor.scopes.includes('storage.write'))fail('PERMISSION_DENIED','Missing storage.write scope.');if(!a.confirm)fail('CONFIRM_REQUIRED','Add -Confirm.');return call('storage.device.revoke',{deviceId:a.device,accountId:a.account??null},ctx);}
 };
 for(const d of catalog)handlers[d.apiId]=(a,ctx)=>{
  const view=d.operation==='api identity get'?'list':d.operation.split(' ')[1];
  const ids=new Set(defs.filter(x=>allowed(x,ctx.actor)).map(x=>x.apiId));
  const all=ctx.actor.role==='admin'&&ctx.actor.actorType==='admin';
  return apiList(a,view,contract=>all||ids.has(contract.id),ctx);
 };
 function commandDefs(actor){return defs.filter(d=>allowed(d,actor)&&available(d.apiId)&&(!controlCommands.includes(d)||!!controlHandlers[d.apiId]||!!handlers[d.apiId]));}
 const registries=new Map();
 function registry(actor){
  const key=JSON.stringify([actor.role,actor.actorType,[...actor.scopes].sort()]);
  if(registries.has(key))return registries.get(key);
  const r=createCommandRegistry();
  for(const d of commandDefs(actor))r.register({...d,run:async(args,ctx)=>{
    const actor=ctx.actor;
    // Audit start before side effects, and finish without command text/credentials.
    const event={principalId:actor.id,principalType:actor.role,actorType:actor.actorType,tokenId:actor.tokenId,transport:ctx.transport,operation:d.apiId,traceId:ctx.traceId};
    await call('database.diagnosis.audit',{...event,outcome:'started'},ctx);
    try{
      const result=handlers[d.apiId]?await handlers[d.apiId](args,ctx):await call(d.apiId,args,ctx);
      // An audit failure after successful mutation must not cause automatic replay.
      try{await call('database.diagnosis.audit',{...event,targetId:d.apiId==='iam.agent.token.create'?result?.id:d.apiId==='iam.agent.token.revoke'?args.id:undefined,outcome:'ok'},{...ctx,signal:undefined,deadlineAt:Date.now()+(policy?.().auditCompletionTimeoutMs??2000)});}catch{try{audit({...event,event:'diagnosis.audit.failure',outcome:'failed'});}catch{}}
      return result;
    }catch(e){try{await call('database.diagnosis.audit',{...event,outcome:e.code==='OUTCOME_UNKNOWN'?'unknown':'failed'},{...ctx,signal:undefined,deadlineAt:Date.now()+(policy?.().auditCompletionTimeoutMs??2000)});}catch{}throw e;}
  }});
  if(registries.size>=64)registries.delete(registries.keys().next().value);registries.set(key,r);
  return r;
 }
 function check(ctx){if(!ctx.actor)fail('INVALID_IDENTITY','Diagnosis identity required.');}
 return {
  handlers,
  catalog(_a,ctx){check(ctx);return {commands:commandDefs(ctx.actor).map(({path,description,params,scope,apiId})=>({path,description,params,scope,apiId}))};},
  complete({line},ctx){check(ctx);if(typeof line!=='string'||line.length>2048)fail('INVALID_REQUEST','Invalid command prefix.');return {items:registry(ctx.actor).complete(line)};},
  async execute({line},ctx){check(ctx);
   if(typeof line!=='string'||line.length>8192||/[\r\n]/.test(line))fail('INVALID_REQUEST','One bounded command required.');
   try{const words=tokenize(line);if(!words.length)return null;
   if(words.length===1&&words[0].toLowerCase()==='whoami')line='diagnosis whoami';
   return await registry(ctx.actor).execute(line,ctx);}catch(e){if(['UNKNOWN_COMMAND','INVALID_PARAMETER','INVALID_SYNTAX','MISSING_PARAMETER','INVALID_VALUE','MISSING_VALUE'].includes(e.code)){try{await call('database.diagnosis.audit',{principalId:ctx.actor.id,principalType:ctx.actor.role,actorType:ctx.actor.actorType,tokenId:ctx.actor.tokenId,transport:ctx.transport,operation:'diagnosis.execute',outcome:'rejected',traceId:ctx.traceId},ctx);}catch{}}throw e;}
  }
 };
}
