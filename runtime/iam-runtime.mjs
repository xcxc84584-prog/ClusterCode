import {edgeAdmissionLeaseMs,edgeMaintenanceBatch,createAdmission} from '../contracts/admission.mjs';
import {storageContracts} from '../contracts/public/storage-apis.mjs';
import {createStorageService} from '../modules/storage/service.mjs';
import {observationRow,observationLimit} from '../contracts/public/observations.mjs';
import {controlCommands,controlContracts} from '../contracts/public/control-apis.mjs';
import {createGlobalControl} from '../modules/diagnosis/control.mjs';
import {moduleManifest} from '../dcam/module/manifest-registry.mjs';
import {createProviderManifest} from './provider-manifest.mjs';
import {createEdgeVerifier} from '../modules/iam/edge-password.mjs';
import {diagnosisIdentityContracts,diagnosisContract} from '../contracts/public/diagnosis-identity-apis.mjs';
import {createDiagnosisIdentity} from '../modules/iam/diagnosis-identity.mjs';
import {createDiagnosisEngine,engineContracts} from '../modules/diagnosis/engine.mjs';
import {createDiagnosisGateway,createMcpDispatcher} from '../modules/net/diagnosis-gateway.mjs';
import {createTelemetryHandler} from '../modules/iam/telemetry.mjs';
import {runtimePolicyContracts} from '../contracts/public/runtime-policy-apis.mjs';
import {taskContracts} from '../contracts/public/task-apis.mjs';
import {createCleanupTask} from '../modules/task/cleanup.mjs';
import {createStorageJobRunner} from '../modules/task/storage-jobs.mjs';
import {createRuntimeCore} from './core.mjs';
import {identityHandler} from '../modules/database/identity-capability.mjs';
import {runtimePolicyDefaults as defaults,runtimePolicyFields} from '../contracts/public/iam-policy.mjs';
import {iamContracts} from '../contracts/public/iam-apis.mjs';
import {createNetwork} from '../modules/net/transport.mjs';
import {createIam} from '../modules/iam/service.mjs';
import {createGoogleProvider,googleRoutes} from '../providers/google/oidc.mjs';
import {createGateway} from '../modules/net/gateway.mjs';
export function createIamRuntime({
  store,origin,google,passwordHash,passwordProviders=[],oauthProviders=[],
  storageMetadata,storageObjects,storageMetadataProviders=[],storageObjectProviders=[],
  fetcher,edge=false,now=Date.now,audit,
  limits={iam:defaults.iamConcurrency,net:defaults.netConcurrency,database:defaults.databaseConcurrency,services:defaults.mcpConcurrency},
  policy=defaults
}){
  const {fabric,api:registry}=createRuntimeCore({limits:{storage:policy.storageConcurrency??defaults.storageConcurrency,...limits},audit,now,edge}),invoke=registry.invokeInternal;
  let effective={...defaults,...policy},revision=-1,refresh=null,refreshAt=0,refreshEpoch=0,verifiedAt=null;
  const observationAdmission=createAdmission({now,leaseMs:edge?edgeAdmissionLeaseMs:0});
  const network=createNetwork({fetcher,maxResponseBytes:()=>effective.networkResponseBytes});if(google)for(const route of googleRoutes)network.register(...route);
  const googleProviders=google?[createGoogleProvider({...google,redirectUri:origin+'/api/auth/google/callback',request:(args,ctx)=>invoke('net.request.execute',args,ctx),now,shareInflight:!edge,jwksCacheMs:()=>effective.jwksCacheMs})]:[];
  // Trusted deployment-only adapter registration; no network-facing API can
  // supply an endpoint, executable verifier or credential.
  if(!Array.isArray(passwordProviders)||passwordProviders.length>4||!Array.isArray(oauthProviders)||oauthProviders.length>16)throw Error('Invalid provider registration');
  const passwordRegistry=new Map([['cloudflare',createEdgeVerifier(passwordHash)]]);
  for(const p of passwordProviders){if(!/^[a-z][a-z0-9-]{0,31}$/.test(p.id)||passwordRegistry.has(p.id))throw Error('Invalid password provider registration');passwordRegistry.set(p.id,createEdgeVerifier(p.hash));}
  const oauthRegistry=new Map();
  for(const p of oauthProviders){if(!/^[a-z][a-z0-9-]{0,31}$/.test(p.id)||p.id==='google'||oauthRegistry.has(p.id)||typeof p.authorize!=='function'||typeof p.exchange!=='function'||p.probe!==undefined&&typeof p.probe!=='function')throw Error('Invalid OAuth provider registration');oauthRegistry.set(p.id,p);}
  const metaRegistry=new Map();
  if(storageMetadata)metaRegistry.set('neon-storage',storageMetadata);
  for(const p of storageMetadataProviders){
    if(!/^[a-z][a-z0-9-]{0,31}$/.test(p.id)||metaRegistry.has(p.id)||!p.store)throw Error('Invalid storage metadata provider');
    metaRegistry.set(p.id,p.store);
  }
  const objRegistry=new Map();
  if(storageObjects)objRegistry.set('r2',storageObjects);
  for(const p of storageObjectProviders){
    if(!/^[a-z][a-z0-9-]{0,31}$/.test(p.id)||objRegistry.has(p.id)||!p.store)throw Error('Invalid storage object provider');
    objRegistry.set(p.id,p.store);
  }
  const primaryMeta=storageMetadata??metaRegistry.values().next().value??null;
  const primaryObj=storageObjects??objRegistry.values().next().value??null;
  const providerManifest=createProviderManifest({google,passwordConfigured:passwordRegistry.get('cloudflare').configured,neonConfigured:typeof store.policy==='function',edge,now,audit,freshMs:()=>effective.providerHealthMaxAgeMs,admission:()=>({maxActive:effective.supplierMaxActive,maxFailures:effective.supplierBreakerFailures,cooldownMs:effective.supplierBreakerCooldownMs}),additional:[
    ...[...passwordRegistry].filter(([id])=>id!=='cloudflare').map(([id,v])=>({id,capability:'password.verify',kind:'identity',configured:v.configured,probe:false})),
    ...[...oauthRegistry].map(([id,p])=>({id,capability:id+'.oauth',kind:'identity',configured:true,probe:!!p.probe})),
    ...[...metaRegistry].map(([id,s])=>({id,capability:'storage.metadata',kind:'database',configured:true,probe:typeof s.probe==='function'})),
    ...(!metaRegistry.size?[{id:'neon-storage',capability:'storage.metadata',kind:'database',configured:false,probe:false}]:[]),
    ...[...objRegistry].map(([id,s])=>({id,capability:'storage.objects',kind:'database',configured:true,probe:typeof s.probe==='function'})),
    ...(!objRegistry.size?[{id:'r2',capability:'storage.objects',kind:'database',configured:false,probe:false}]:[])
  ]});
  const providers=[...googleProviders,...[...oauthRegistry].map(([id,p])=>({id,authorize:a=>p.authorize(a),exchange:(a,ctx)=>providerManifest.observe(id+'.oauth',()=>p.exchange(a,ctx),ctx)}))];
  const observe=(capability,handler)=>handler&&(async(args,ctx={})=>providerManifest.observe(capability,()=>handler(args,ctx),ctx));
  const dbObserved=id=>id.startsWith('database.identity.')?identityHandler(store,id):observe('database.identity',identityHandler(store,id));
  const sharedControl=typeof store.controlGet==='function';
  const readControl=ctx=>invoke('database.control.get',{},ctx);
  const enabled=async(id,ctx)=>!sharedControl||!(await readControl(ctx)).disabled[id+'.oauth'];
  // One control snapshot per storage operation, including parallel object work.
  // No cross-invocation I/O promise and no stale global authorization cache.
  const storageControl=Symbol('storage control snapshot');
  const storageSnapshot=ctx=>{const memo=ctx[storageControl];return memo?(memo.pending??=readControl(ctx)):readControl(ctx);};
  const isStorageDisabled=async(cap,ctx)=>sharedControl&&Boolean((await storageSnapshot(ctx)).disabled[cap]);
  const selectStorageProvider=async(cap,ctx)=>sharedControl?((await storageSnapshot(ctx)).selected?.[cap]??null):null;
  async function selectVerifier(ctx){
    const snap=sharedControl?await readControl(ctx):{disabled:{}},id=snap.selected?.['password.verify']??'cloudflare';
    if(snap.disabled['password.verify.'+id])return null;
    return {id,epoch:snap.passwordEpoch??0,verifier:passwordRegistry.get(id)};
  }
  const iam=createIam({call:invoke,providers,enabled,now});
  const cloudStorage=createStorageService({
    metadata:primaryMeta,
    objects:primaryObj,
    metadataProviders:metaRegistry,
    objectProviders:objRegistry,
    isDisabled:isStorageDisabled,
    selectProvider:selectStorageProvider,
    edge,
    observe:(cap,work,ctx,id)=>providerManifest.observe(cap,work,ctx,undefined,id),
    policy:()=>effective
  });
  for(const c of storageContracts)registry.register(c,cloudStorage.handlers[c.id]&&((args,ctx)=>cloudStorage.handlers[c.id](args,{...ctx,[storageControl]:{}})));
  const observationAvailable=typeof store.controlObservationappend==='function';
  const appendObservation=(batch,ctx={})=>{const timeout=effective.observationWriteTimeoutMs,signal=AbortSignal.timeout(timeout);return invoke('database.control.observationappend',batch,{...ctx,admissionLane:'normal',signal:ctx.signal?AbortSignal.any([ctx.signal,signal]):signal,deadlineAt:Math.min(ctx.deadlineAt??Infinity,Date.now()+timeout)});};
  const handlers={'iam.telemetry.accept':createTelemetryHandler({resolveIdentity:iam.ensure,audit,persist:observationAvailable?appendObservation:undefined}),'iam.visitor.ensure':iam.ensure,'iam.oauth.begin':iam.begin,'iam.oauth.complete':iam.complete,'iam.session.revoke':iam.logout,'iam.provider.list':iam.providers,'net.provider.list':network.list,'net.request.execute':(args,ctx)=>providerManifest.observe('google.oauth',()=>network.request(args,ctx),ctx)};
  // Coalesce the read-mostly IAM policy across concurrent requests. A failed
  // refresh is not treated as verified policy; the next call may retry.
  let iamCached=null,iamRefresh=null,iamExpires=0,iamEpoch=0;
  const readPolicy=dbObserved('database.iam.policy');
  function cachedPolicy(args,ctx){
    if(sharedControl||ctx?.actor?.role==='admin')return readPolicy(args,ctx);
    if(iamCached&&now()<iamExpires)return iamCached;
    // An edge invocation must not wait for an unfinished I/O operation
    // owned by another request, which may have already been cancelled.
    const epoch=iamEpoch,cache=value=>{
      if(epoch===iamEpoch&&(!iamCached||value.revision>=iamCached.revision)){iamCached=value;iamExpires=now()+effective.policyCacheMs;}
      return value;
    };
    if(edge)return Promise.resolve(readPolicy(args,ctx)).then(cache);
    if(!iamRefresh){
      const pending=Promise.resolve().then(()=>readPolicy(args,{...ctx,signal:undefined})).then(cache).finally(()=>{if(iamRefresh===pending)iamRefresh=null;});
      iamRefresh=pending;
    }
    return iamRefresh;
  }
  for(const c of iamContracts){
    let handler=c.id.startsWith('database.iam.')?dbObserved(c.id):handlers[c.id];
    if(c.id==='database.iam.policy'&&handler)handler=cachedPolicy;
    if(c.id==='database.iam.configure'&&handler){const write=handler;handler=async(args,ctx)=>{const value=await write(args,ctx);iamEpoch++;iamCached=null;iamRefresh=null;iamExpires=0;return value;};}
    registry.register(c.id==='iam.provider.list'?{...c,allowedIdentities:['sapi','mapi'],defaultIdentity:'mapi'}:c,handler);
  }
  const cleanup=(args,ctx)=>createCleanupTask({call:invoke,rounds:edge?1:effective.cleanupRounds,batch:effective.cleanupBatch,leaseSeconds:effective.cleanupLeaseSeconds})(args,ctx);
  const runStorageJobs=(args,ctx)=>createStorageJobRunner({call:invoke,policy:()=>effective,audit,leaseSeconds:effective.cleanupLeaseSeconds,batchSize:edge?edgeMaintenanceBatch:200})(args,ctx);
  for(const c of taskContracts){
    const handler=c.id.startsWith('database.task.')
      ?dbObserved(c.id)
      :c.id==='task.cleanup.run'
        ?cleanup
        :c.id==='task.storage.run'
          ?runStorageJobs
          :(args,ctx)=>invoke('database.task.status',args,ctx);
    registry.register(c,handler);
  }
  for(const c of runtimePolicyContracts){
    const handler=c.id==='iam.config.get'?async(_a,ctx)=>{
      const p=await invoke('database.runtime.get',{},ctx);
      return {
        revision:p.revision,
        uiProgressDelayMs:p.values.uiProgressDelayMs,
        localFlushMs:p.values.localFlushMs,
        localSnapshotEvery:p.values.localSnapshotEvery,
        localStorageWarningPercent:p.values.localStorageWarningPercent,
        localRoomCacheLimit:p.values.localRoomCacheLimit,
        chatWindowSize:p.values.chatWindowSize,
        storageOutboxMaxRetries:p.values.storageOutboxMaxRetries,
        storageOutboxBaseMs:p.values.storageOutboxBaseMs,
        localCacheWarningMB:p.values.localCacheWarningMB,
        storagePointerPlanSeconds:p.values.storagePointerPlanSeconds,
        storageSyncMaxParallelVPs:p.values.storageSyncMaxParallelVPs,
        storageForceMaxFiles:p.values.storageForceMaxFiles
      };
    }:dbObserved(c.id);
    registry.register(c,c.id==='database.runtime.configure'&&handler?async(args,ctx)=>{const v=await handler(args,ctx);refreshEpoch++;refreshAt=0;try{applyPolicy(v);}catch{try{audit?.({event:'runtime.policy.refresh',traceId:ctx.traceId,outcome:'failed',code:'POLICY_UNAVAILABLE'});}catch{}}return v;}:handler);
  }
  for(const c of controlContracts){
    const handler=c.id==='database.control.observationappend'?identityHandler(store,c.id):dbObserved(c.id);
    registry.register(c,c.id==='database.control.reset'&&handler?async(args,ctx)=>{
      const value=await handler(args,ctx);refreshEpoch++;refreshAt=0;iamEpoch++;iamCached=null;iamRefresh=null;iamExpires=0;
      if(value.desired)registry.replaceState(value.desired);return value;
    }:handler);
  }
  function applyPolicy(next){
    if(next.revision<revision)return;
    if(!runtimePolicyFields.every(f=>Number.isInteger(next.values[f.key])&&next.values[f.key]>=f.min&&next.values[f.key]<=f.max))throw Error('Invalid runtime policy');
    if(next.revision>revision){
      effective={...effective,...next.values};revision=next.revision;
      fabric.configure({...limits,iam:effective.iamConcurrency,net:effective.netConcurrency,database:effective.databaseConcurrency,services:effective.mcpConcurrency,storage:effective.storageConcurrency});
      store.setRuntimePolicy?.(effective);
    }
    verifiedAt=now();
  }
  // A small per-instance cache prevents repeated policy SQL requests. Only
  // admission of new calls changes; running calls keep their existing limits.
  async function refreshPolicy(ctx={},force=false){
    if(!store.runtimeGet||!force&&now()<refreshAt)return;
    const epoch=refreshEpoch;
    async function read(){
      try{applyPolicy(await invoke('database.runtime.get',{},{...ctx,admissionLane:'normal'}));}
      catch{try{audit?.({event:'runtime.policy.refresh',traceId:ctx.traceId,outcome:'failed',code:'POLICY_UNAVAILABLE'});}catch{}}
      finally{if(epoch===refreshEpoch)refreshAt=now()+effective.policyCacheMs;}
    }
    // Cache only completed policy data at the edge; each invocation owns its
    // Neon fetch and cancellation. In-flight promises belong to the local
    // (non-Workers) profile only, where cross-request I/O is supported.
    if(edge){await read();return;}
    if(!refresh)refresh=read().finally(()=>{refresh=null;});
    await refresh;
  }
  const identity=createDiagnosisIdentity({call:invoke,resolveBrowser:iam.ensure,passwordHash,selectVerifier,policy:()=>effective,now,auditSink:audit,observePassword:(work,ctx,id)=>providerManifest.observe('password.verify',work,ctx,value=>value?'ok':'rejected',id)});
  const identityHandlers={'iam.admin.authenticate':identity.authenticate,'iam.admin.logout':identity.logout,'iam.diagnosis.resolve':identity.resolve,'iam.agent.token.create':identity.create,'iam.agent.token.validate':identity.validate,'iam.agent.token.list':identity.list,'iam.agent.token.describe':identity.describe,'iam.agent.token.revoke':identity.revoke,'iam.agent.token.history':identity.history};
  for(const c of diagnosisIdentityContracts)registry.register(c,(c.id.startsWith('database.diagnosis.')||c.id.startsWith('database.identity.'))?dbObserved(c.id):identityHandlers[c.id]);
  const controlHandlers=sharedControl?createGlobalControl({call:invoke,registry,providers:providerManifest,probe:async(capability,ctx,id)=>{
    const timeout=AbortSignal.timeout(effective.providerProbeTimeoutMs);ctx={...ctx,signal:ctx.signal?AbortSignal.any([ctx.signal,timeout]):timeout,deadlineAt:Math.min(ctx.deadlineAt??Infinity,Date.now()+effective.providerProbeTimeoutMs)};
    if(capability==='google.oauth')return invoke('net.request.execute',{id:'google.jwks',timeoutMs:Math.min(effective.providerProbeTimeoutMs,60000)},ctx);
    if(capability==='database.identity')return invoke('database.iam.policy',{},ctx);
    if(capability==='storage.metadata'){
      const target=metaRegistry.get(id)??primaryMeta;
      if(typeof target?.probe==='function')return providerManifest.observe(capability,()=>target.probe(ctx),ctx,undefined,id);
    }
    if(capability==='storage.objects'){
      const target=objRegistry.get(id)??primaryObj;
      if(typeof target?.probe==='function')return providerManifest.observe(capability,()=>target.probe(ctx),ctx,undefined,id);
    }
    const other=oauthRegistry.get(id);if(other?.probe&&capability===id+'.oauth')return providerManifest.observe(capability,()=>other.probe(ctx),ctx);
    throw Object.assign(Error('No safe active probe for this capability'),{code:'CAPABILITY_UNAVAILABLE'});
  },networkMetrics:network.metrics,stats:fabric.stats,manifest:opts=>moduleManifest({...opts,commands:engine.catalog({}, {actor:{role:'admin',actorType:'admin',scopes:['identity.read','log.read','agent.manage','system.read','parameter.read','parameter.write','iam.manage','net.read','task.read','task.run']}}).commands}),commands:controlCommands,effective:()=>({runtimeRevision:revision,apiRevision:registry.revision(),verifiedAt,controlPlanSeconds:effective.controlPlanSeconds})}):{};
  const apiList=async(a,view,visible,ctx)=>{if(sharedControl)registry.replaceState(await readControl(ctx));return registry.list(a,view,visible);};
  const membershipBindings={'diagnosis.iam.level.list':'database.control.memberlevels','diagnosis.iam.level.register':'database.control.memberregister','diagnosis.iam.identity.get':'database.control.principal','diagnosis.iam.identity.set':'database.control.principalset','diagnosis.log.observation.list':'database.control.observationquery','diagnosis.supplier.observations.durable':'database.control.observationmetrics'};
  const available=id=>membershipBindings[id]?!!identityHandler(store,membershipBindings[id]):id==='diagnosis.supplier.metrics.query'?!!identityHandler(store,'database.control.metrics'):!id.startsWith('database.identity.')||!!identityHandler(store,id);
  const engine=createDiagnosisEngine({call:invoke,apiList,controlHandlers,policy:()=>effective,stats:fabric.stats,audit,available});
  const engineHandlers={'diagnosis.execute':engine.execute,'diagnosis.catalog':engine.catalog,'diagnosis.complete':engine.complete,...engine.handlers};
  for(const c of engineContracts)registry.register(c,available(c.id)?engineHandlers[c.id]:undefined);
  registry.register(diagnosisContract('mcp.dispatch','Dispatch authenticated stateless MCP Diagnosis JSON-RPC.',{message:'JSON-RPC request',version:'MCP version?'},{status:'HTTP status',body:'JSON-RPC reply or null'},{message:{jsonrpc:'2.0',id:1,method:'tools/list'}},{status:200,body:{jsonrpc:'2.0',id:1,result:{tools:[]}}},['diagnosis.execute','diagnosis.complete']),createMcpDispatcher(invoke));
  const diagnosisGateway=createDiagnosisGateway({origin,invoke,policy:()=>effective,prepare:ctx=>refreshPolicy(ctx,ctx.admissionLane==='identity'),edge,now});
  const gateway=createGateway({origin,invoke,audit,prepare:refreshPolicy});
  // Request-local collection: no unresolved cross-invocation promise or shared
  // pending queue. Successful samples are probabilistic; failures always qualify.
  async function flushObservations(traceId,rows){
    if(!rows.length)return;
    const permit=observationAdmission.acquire('observations',effective.observationWriteConcurrency);
    if(!permit){try{audit?.({event:'observation.write.dropped',outcome:'rejected',code:'BACKPRESSURE',traceId});}catch{}return;}
    try{const timeout=effective.observationWriteTimeoutMs;await appendObservation({traceId,kind:'provider',rows},{traceId,signal:AbortSignal.timeout(timeout),deadlineAt:Date.now()+timeout});}
    catch{try{audit?.({event:'observation.write.failed',outcome:'failed',code:'OBSERVATION_UNAVAILABLE',traceId});}catch{}}
    finally{permit.release();}
  }
  return {async handle(request,{waitUntil}={}){
    const path=new URL(request.url).pathname,traceId=crypto.randomUUID(),rows=[];let sealed=false;
    const rate=effective.observationSamplePermille,sampled=parseInt(traceId.slice(0,8),16)/0x100000000*1000<rate;
    const lifetime=edge?Math.max(60000,effective.diagnosisTimeoutMs,effective.identityQueryTimeoutMs*2):null;
    const signal=lifetime?AbortSignal.any([request.signal,AbortSignal.timeout(lifetime)]):request.signal;
    const ctx={traceId,signal,...(lifetime?{deadlineAt:Date.now()+lifetime}:{}),admissionLane:path.startsWith('/api/auth/')&&path!=='/api/auth/telemetry'&&path!=='/api/auth/config'?'identity':'normal',...(observationAvailable?{recordObservation:event=>{
      if(sealed||!sampled&&!['failed','cancelled'].includes(event.outcome))return;
      if(rows.length>=observationLimit){if(event.outcome!=='failed')return;const index=rows.findIndex(r=>r.outcome!=='failed');if(index<0)return;rows.splice(index,1);}
      rows.push(observationRow(event,'provider',event.outcome==='failed'||event.outcome==='cancelled'?1000:rate));
    }}:{})};
    const run=()=>path.startsWith('/api/diagnosis/')||path==='/mcp/diagnosis'?diagnosisGateway(request,ctx):gateway(request,ctx);
    try{return await (edge?providerManifest.observe('edge.runtime',run,ctx,value=>value.status>=500?'failed':value.status>=400?'rejected':'ok'):run());}
    finally{sealed=true;if(rows.length){const pending=flushObservations(traceId,rows);if(waitUntil){try{waitUntil(pending);}catch{await pending;}}else await pending;}}
  },
    async invokeExtension(principal,id,args,ctx={}){
      if(principal?.role==='blacklist'||principal?.type==='blacklist'){
        throw Object.assign(Error('Blocked principal'),{code:'PERMISSION_DENIED'});
      }
      if(id.startsWith('storage.')){
        const scopes=Array.isArray(principal?.scopes)?principal.scopes:[];
        const readIds=new Set([
          'storage.account.usage','storage.index.page','storage.scope.head','storage.manifest.read',
          'storage.file.download','storage.file.branches','storage.file.latest','storage.pointer.get',
          'storage.pointer.op.status','storage.device.list','storage.job.status','storage.job.list'
        ]);
        const needed=readIds.has(id)?'storage.read':'storage.write';
        if(!scopes.includes(needed)){
          throw Object.assign(Error('Missing required storage delegation scope: '+needed),{code:'PERMISSION_DENIED'});
        }
      }
      if(sharedControl)registry.replaceState(await readControl(ctx));
      return registry.invokeExtension(principal,id,args,{...ctx,actor:ctx.actor??principal});
    },
    async runScheduled(ctx={}){
      ctx={...ctx,admissionLane:'normal'};
      if(edge){const budget=effective.cleanupLeaseSeconds*1000,timeout=AbortSignal.timeout(budget);ctx={...ctx,deadlineAt:Math.min(ctx.deadlineAt??Infinity,Date.now()+budget),signal:ctx.signal?AbortSignal.any([ctx.signal,timeout]):timeout};}
      await refreshPolicy(ctx);
      const result=await invoke('task.cleanup.run',{},ctx);
      if(cloudStorage.configured){
        await invoke('storage.cleanup.staging',{},ctx);
        if(typeof primaryMeta?.jobClaim==='function')await invoke('task.storage.run',{maxJobs:edge?1:4},ctx);
      }
      return result;
    },
    invoke,
    stats:fabric.stats
  };
}
