import {iamPolicyFields,runtimePolicyFields,runtimePolicyDefaults} from '../../contracts/public/iam-policy.mjs';
import {uuid} from '../../contracts/public/diagnosis-policy.mjs';
import {fail,paginate,exactIds} from '../../contracts/primitives.mjs';
const runtimeOwners={
 iamConcurrency:'iam',agentTokenDefaultSeconds:'iam',agentTokenMaxSeconds:'iam',agentTokenMaxActive:'iam',
 adminSessionSeconds:'iam',adminSessionMaxActive:'iam',jwksCacheMs:'iam',
 netConcurrency:'net',networkResponseBytes:'net',
 databaseConcurrency:'database',identityQueryTimeoutMs:'database',identityNodeMaxActive:'database',
 identityReplicaHealthMs:'database',identityReplicaMaxLagMs:'database',
 cleanupBatch:'task',cleanupRounds:'task',cleanupLeaseSeconds:'task',
 mcpConcurrency:'mcp',
 auditCompletionTimeoutMs:'diagnosis',diagnosisConcurrency:'diagnosis',
 diagnosisTimeoutMs:'diagnosis',diagnosisAdminConcurrency:'diagnosis',
 uiProgressDelayMs:'ui',
 controlPlanSeconds:'system',
 providerHealthMaxAgeMs:'net',providerProbeTimeoutMs:'net',observationSamplePermille:'net',
 supplierMaxActive:'net',supplierBreakerFailures:'net',supplierBreakerCooldownMs:'net',
 observationRetentionDays:'database',observationWriteTimeoutMs:'database',
 observationWriteConcurrency:'database',identityBreakerFailures:'database',identityBreakerCooldownMs:'database',
 localFlushMs:'storage',localSnapshotEvery:'storage',localStorageWarningPercent:'storage',
 localRoomCacheLimit:'storage',storageUserQuotaGB:'storage',storageMember1QuotaGB:'storage',
 storagePageSize:'storage',storageConcurrency:'storage',chatWindowSize:'storage',
 storageMaxDirectBytes:'storage',storageOutboxMaxRetries:'storage',storageOutboxBaseMs:'storage',
 storageReplayHorizonHours:'storage',storageDeletedRetentionHours:'storage',storagePerPrincipalMaxActive:'storage',
 storageLruBatchMs:'storage',localCacheWarningMB:'storage',
 storagePointerPlanSeconds:'storage',storageSyncMaxParallelVPs:'storage',storageForceMaxFiles:'storage'
};
const baseResetTargets=[
 ...iamPolicyFields.map(f=>({id:'parameter.iam.policy.'+f.key.toLowerCase(),module:'iam',key:f.key,value:f.value,group:'iam'})),
 ...runtimePolicyFields.map(f=>({id:'parameter.runtime.edge.'+f.key.toLowerCase(),module:runtimeOwners[f.key]??'runtime',key:f.key,value:f.value,group:'runtime'})),
 {id:'system.api.identity',module:'system',group:'identities'},
 {id:'net.provider.google.oauth',module:'net',group:'providers'},
 {id:'storage.provider.storage.metadata',module:'storage',group:'storageProviders',capability:'storage.metadata'},
 {id:'storage.provider.storage.objects',module:'storage',group:'storageProviders',capability:'storage.objects'}
];

const status=(configured,enabled)=>configured===null?'unknown':!configured?'unconfigured':enabled?'enabled':'disabled';
export function createGlobalControl({call,registry,providers,probe,networkMetrics=()=>[],stats,manifest,commands,effective}){
 const resetTargets=[...baseResetTargets,...providers.list().filter(p=>p.capability.endsWith('.oauth')&&p.capability!=='google.oauth').map(p=>({id:'net.provider.'+p.capability,module:'net',group:'providers'}))];
 const byId=new Map(resetTargets.map(t=>[t.id,t]));
 const db=(op,args,ctx)=>call('database.control.'+op,args,ctx);
 const state=ctx=>db('get',{},ctx);
 const admin=ctx=>{if(ctx.actor?.role!=='admin'||ctx.actor.actorType!=='admin')fail('PERMISSION_DENIED','Human administrator required.');};
 const readProviders=async ctx=>{
  const snap=await state(ctx);
  return {revision:snap.revision,items:providers.list().map(p=>{
   const password=p.capability==='password.verify';
   const storageCap=p.capability==='storage.metadata'||p.capability==='storage.objects';
   const enabled=p.configured===null?null:p.configured&&!snap.disabled[password?'password.verify.'+p.id:p.capability];
   const active=password
     ?enabled&&p.id===(snap.selected?.['password.verify']??'cloudflare')
     :storageCap
       ?enabled&&(!snap.selected?.[p.capability]||p.id===snap.selected[p.capability])
       :enabled;
   return {...p,enabled,active,status:status(p.configured,enabled),health:enabled===true?p.health:'unknown',...(p.id==='google'?{routes:networkMetrics()}: {})};
  })};
 };
 const selectors=(scope,a)=>scope==='global'?[]:[...new Set((scope==='precise'?a.target:a.module).map(s=>s.toLowerCase()))].sort();
 function targets(scope,selected){
  if(scope==='precise'){if(selected.length!==1||!byId.has(selected[0]))fail('UNKNOWN_RESET_TARGET','Unknown exact reset target.');return [byId.get(selected[0])];}
  if(scope==='partial'&&(!selected.length||selected.some(m=>m!=='runtime'&&!resetTargets.some(t=>t.module===m))))fail('UNKNOWN_MODULE','Unknown reset module.');
  return resetTargets.filter(t=>scope==='global'||selected.includes(t.module)||selected.includes('runtime')&&t.group==='runtime');
 }
 async function reset(scope,a,ctx){
  admin(ctx);const selected=selectors(scope,a),items=targets(scope,selected);
  if(a.dryrun){const snapshot=await state(ctx),plan={version:1,scope,selectors:selected,targets:items.map(t=>t.id),revision:snapshot.revision,snapshot,runtime:{},iam:{},resetIdentities:false,resetProviders:false,providers:[]};
   for(const t of items){
    if(t.group==='identities')plan.resetIdentities=true;
    else if(t.group==='providers')plan.providers.push(t.id.slice('net.provider.'.length));
    else if(t.group==='storageProviders')plan.providers.push(t.capability);
    else plan[t.group][t.key]=t.value;
   }
   const {id,expiresAt,revision,targets:ids}=await db('plan',{id:crypto.randomUUID(),owner:ctx.actor.id,plan,seconds:effective().controlPlanSeconds??runtimePolicyDefaults.controlPlanSeconds},ctx);
   return {id,expiresAt,revision,scope,targets:ids,desiredOnly:true,snapshot:{revision:snapshot.revision,runtimeRevision:snapshot.runtimeRevision,iamRevision:snapshot.iamRevision}};
  }
  if(!a.confirm||scope==='global'&&!a.confirmglobal)fail('CONFIRM_REQUIRED','Confirm exact reset plan.');
  if(!uuid(a.plan)||!Number.isInteger(a.revision))fail('INVALID_REQUEST','Plan and revision required.');
  return db('reset',{id:a.plan,owner:ctx.actor.id,revision:a.revision,scope,selectors:selected},ctx);
 }
 async function identity(a,ctx,restore){
  admin(ctx);if(!a.confirm)fail('CONFIRM_REQUIRED','Confirm identity change.');
  const snap=await state(ctx);if(snap.revision!==a.revision)fail('REVISION_CONFLICT','Refresh control state.');
  const identities={...snap.identities};const ids=exactIds(a.id);
  for(const id of ids){const c=registry.identity(id),next=restore?c.defaultIdentity:a.type;if(!c.allowedIdentities.includes(next))fail('IDENTITY_LOCKED',id);if(next===c.defaultIdentity)delete identities[id];else identities[id]=next;}
  const next=await db('configure',{revision:a.revision,identities},ctx);
  registry.replaceState(next);return {revision:next.revision,items:ids.map(id=>registry.identity(id))};
 }
 async function capability(action,a,ctx){
  admin(ctx);if(!a.confirm)fail('CONFIRM_REQUIRED','Confirm capability change.');
  const snap=await state(ctx);if(snap.revision!==a.revision)fail('REVISION_CONFLICT','Refresh control state.');
  const matches=providers.list().filter(p=>p.capability===a.capability),selected=matches.find(p=>p.id===a.provider&&p.configured);
  if(!selected)fail('UNKNOWN_PROVIDER','Provider is not registered and configured.');
  // The currently deployed password verifier is a single authority. No secret
  // reads/writes or reset operations are admitted here.
  const disabled={...snap.disabled},selection={...snap.selected};
  if(a.capability==='password.verify'){
   const active=selection['password.verify']??'cloudflare',key='password.verify.'+selected.id;
   if(action==='switch'){
    if(selected.id===active&&!disabled[key])return {revision:snap.revision,provider:selected.id,status:'unchanged'};
    if(!matches.some(p=>p.id!==selected.id&&p.configured))fail('CAPABILITY_UNAVAILABLE','No independent alternative password verifier.');
    if(disabled[key])fail('CAPABILITY_UNAVAILABLE','Enable the selected password provider first.');
    selection['password.verify']=selected.id;
   }else if(action==='disable'){
    if(selected.id===active||!matches.some(p=>p.id!==selected.id&&p.configured&&!disabled['password.verify.'+p.id]))fail('CAPABILITY_UNAVAILABLE','Cannot disable the active or last password verifier.');
    disabled[key]=true;
   }else delete disabled[key];
   return db('configure',{revision:a.revision,disabled,selected:selection},ctx);
  }
  if(a.capability==='storage.metadata'||a.capability==='storage.objects'){
   if(action==='switch'){
    selection[a.capability]=selected.id;
    delete disabled[a.capability];
    return db('configure',{revision:a.revision,disabled,selected:selection},ctx);
   }
   if(action==='disable')disabled[a.capability]=true;else delete disabled[a.capability];
   return db('configure',{revision:a.revision,disabled,selected:selection},ctx);
  }
  if(selected.kind!=='identity'||!a.capability.endsWith('.oauth'))fail('CAPABILITY_UNAVAILABLE','Capability is deployment-managed.');
  if(action==='disable')disabled[a.capability]=true;else delete disabled[a.capability];
  return db('configure',{revision:a.revision,disabled},ctx);
 }

 const membership=(op,write=false)=>async(a,ctx)=>{admin(ctx);if(write&&!a.confirm)fail('CONFIRM_REQUIRED','Add -Confirm.');const {confirm,...args}=a;return db(op,args,ctx);};
 async function probeCapability(a,ctx){
  admin(ctx);const item=(await readProviders(ctx)).items.find(p=>p.capability===a.capability&&(!a.provider||p.id===a.provider)&&p.enabled&&p.probe);
  if(!item?.enabled||!item.probe)fail('CAPABILITY_UNAVAILABLE','No enabled read-only probe for this capability.');
  // Each request owns its probe and cancellation. A Worker cannot await an
  // unresolved fetch created by a different invocation; admin admission already
  // bounds the number of concurrent probes.
  let outcome='ok';try{await probe(a.capability,ctx,item.id);}catch{outcome=ctx.signal?.aborted?'cancelled':'failed';}
  return {outcome,items:providers.list().filter(p=>p.capability===a.capability)};
 }
 const handlers={
  'diagnosis.supplier.provider.probe':probeCapability,
  'diagnosis.log.observation.list':(a,ctx)=>{admin(ctx);return db('observationquery',a,ctx);},
  'diagnosis.supplier.observations.durable':(a,ctx)=>db('observationmetrics',{minutes:a.minutes},ctx),
  'diagnosis.supplier.observations.query':a=>{if(!Number.isInteger(a.minutes)||a.minutes<5||a.minutes>43200)fail('INVALID_REQUEST','Invalid observation window.');return providers.metrics(a.minutes);},
  'diagnosis.iam.level.list':membership('memberlevels'),
  'diagnosis.iam.level.register':membership('memberregister',true),
  'diagnosis.iam.identity.get':membership('principal'),
  'diagnosis.iam.identity.set':membership('principalset',true),
  'diagnosis.system.config.status':async(_a,ctx)=>{const desired=await state(ctx);registry.replaceState(desired);const applied=effective();return {desired,applied,convergence:applied.runtimeRevision===desired.runtimeRevision&&applied.apiRevision===desired.revision?'current-instance-current':'pending-refresh',scope:'current-instance-only'};},
  'diagnosis.system.module.list':async(_a,ctx)=>{registry.replaceState(await state(ctx));return manifest({apiList:registry.list,commands,resetTargets,stats});},
  'diagnosis.api.identity.set':(a,ctx)=>identity(a,ctx,false),
  'diagnosis.api.identity.reset':(a,ctx)=>identity(a,ctx,true),
  'diagnosis.reset.list':(a)=>paginate(resetTargets.filter(t=>!a.module||a.module.includes(t.module)||a.module.includes('runtime')&&t.group==='runtime'),a,'global-reset-v1'),
  'diagnosis.reset.describe':a=>exactIds(a.target).map(id=>{if(!byId.has(id))fail('UNKNOWN_RESET_TARGET',id);return byId.get(id);}),
  'diagnosis.reset.precise':(a,ctx)=>reset('precise',a,ctx),
  'diagnosis.reset.partial':(a,ctx)=>reset('partial',a,ctx),
  'diagnosis.reset.global':(a,ctx)=>reset('global',a,ctx),
  'diagnosis.reset.status':(a,ctx)=>{if(!uuid(a.id))fail('INVALID_REQUEST','Invalid job ID.');return db('status',{id:a.id,owner:ctx.actor.id},ctx);},
  'diagnosis.reset.history':(a,ctx)=>{const limit=a.limit??20;if(!Number.isInteger(limit)||limit<1||limit>100||a.cursor&&!uuid(a.cursor))fail('INVALID_REQUEST','Invalid page.');return db('history',{owner:ctx.actor.id,limit,cursor:a.cursor},ctx);},
  'diagnosis.supplier.metrics.query':(a,ctx)=>db('metrics',{minutes:a.minutes},ctx),
  'diagnosis.supplier.provider.list':(_a,ctx)=>readProviders(ctx),
  'diagnosis.supplier.capability.status':async(a,ctx)=>{const p=await readProviders(ctx);return {...p,items:p.items.filter(x=>x.capability===a.capability)};},
  ...Object.fromEntries(['enable','disable','switch'].map(action=>['diagnosis.supplier.capability.'+action,(a,ctx)=>capability(action,a,ctx)]))
 };
 return handlers;
}
