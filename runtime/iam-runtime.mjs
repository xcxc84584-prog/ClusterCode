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
import {createRuntimeCore} from './core.mjs';
import {identityHandler} from '../modules/database/identity-capability.mjs';
import {runtimePolicyDefaults as defaults,runtimePolicyFields} from '../contracts/public/iam-policy.mjs';
import {iamContracts} from '../contracts/public/iam-apis.mjs';
import {createNetwork} from '../modules/net/transport.mjs';
import {createIam} from '../modules/iam/service.mjs';
import {createGoogleProvider,googleRoutes} from '../providers/google/oidc.mjs';
import {createGateway} from '../modules/net/gateway.mjs';
export function createIamRuntime({store,origin,google,passwordHash,fetcher,edge=false,now=Date.now,audit,limits={iam:defaults.iamConcurrency,net:defaults.netConcurrency,database:defaults.databaseConcurrency,services:defaults.mcpConcurrency},policy=defaults}){
  const {fabric,api:registry}=createRuntimeCore({limits,audit,now}),invoke=registry.invokeInternal;
  let effective={...defaults,...policy},revision=-1,refresh=null,refreshAt=0;
  const network=createNetwork({fetcher,maxResponseBytes:()=>effective.networkResponseBytes});if(google)for(const route of googleRoutes)network.register(...route);
  const providers=google?[createGoogleProvider({...google,redirectUri:origin+'/api/auth/google/callback',request:(args,ctx)=>invoke('net.request.execute',args,ctx),now,shareInflight:!edge,jwksCacheMs:()=>effective.jwksCacheMs})]:[];
  const providerManifest=createProviderManifest({google,passwordConfigured:createEdgeVerifier(passwordHash).configured,neonConfigured:typeof store.policy==='function',edge,now,audit,freshMs:()=>effective.providerHealthMaxAgeMs});
  const observe=(capability,handler)=>handler&&(async(args,ctx={})=>providerManifest.observe(capability,()=>handler(args,ctx),ctx));
  const dbObserved=id=>id.startsWith('database.identity.')?identityHandler(store,id):observe('database.identity',identityHandler(store,id));
  const sharedControl=typeof store.controlGet==='function';
  const readControl=ctx=>invoke('database.control.get',{},ctx);
  const enabled=async(id,ctx)=>!sharedControl||!(await readControl(ctx)).disabled[id+'.oauth'];
  const iam=createIam({call:invoke,providers,enabled,now});
  const handlers={'iam.telemetry.accept':createTelemetryHandler({resolveIdentity:iam.ensure,audit}),'iam.visitor.ensure':iam.ensure,'iam.oauth.begin':iam.begin,'iam.oauth.complete':iam.complete,'iam.session.revoke':iam.logout,'iam.provider.list':iam.providers,'net.provider.list':network.list,'net.request.execute':(args,ctx)=>providerManifest.observe('google.oauth',()=>network.request(args,ctx),ctx)};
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
  const cleanup=(args,ctx)=>createCleanupTask({call:invoke,rounds:effective.cleanupRounds,batch:effective.cleanupBatch})(args,ctx);
  for(const c of taskContracts)registry.register(c,c.id.startsWith('database.task.')?dbObserved(c.id):c.id==='task.cleanup.run'?cleanup:(args,ctx)=>invoke('database.task.status',args,ctx));
  for(const c of runtimePolicyContracts){
    const handler=c.id==='iam.config.get'?async(_a,ctx)=>{const p=await invoke('database.runtime.get',{},ctx);return {revision:p.revision,uiProgressDelayMs:p.values.uiProgressDelayMs};}:dbObserved(c.id);
    registry.register(c,c.id==='database.runtime.configure'&&handler?async(args,ctx)=>{const v=await handler(args,ctx);refreshAt=0;return v;}:handler);
  }
  for(const c of controlContracts)registry.register(c,dbObserved(c.id));
  // A small per-instance cache prevents repeated policy SQL requests. Only
  // admission of new calls changes; running calls keep their existing limits.
  async function refreshPolicy(ctx={},force=false){
    if(!store.runtimeGet||!force&&now()<refreshAt)return;
    async function read(){
      try{
        const next=await invoke('database.runtime.get',{},ctx);
        if(next.revision>revision){
          if(!runtimePolicyFields.every(f=>Number.isInteger(next.values[f.key])&&next.values[f.key]>=f.min&&next.values[f.key]<=f.max))throw Error('Invalid runtime policy');
          effective={...effective,...next.values};revision=next.revision;
          fabric.configure({...limits,iam:effective.iamConcurrency,net:effective.netConcurrency,database:effective.databaseConcurrency,services:effective.mcpConcurrency});
          store.setRuntimePolicy?.(effective);
        }
      }catch{try{audit?.({event:'runtime.policy.refresh',traceId:ctx.traceId,outcome:'failed',code:'POLICY_UNAVAILABLE'});}catch{}}
      finally{refreshAt=now()+effective.policyCacheMs;}
    }
    // Cache only completed policy data at the edge; each invocation owns its
    // Neon fetch and cancellation. In-flight promises belong to the local
    // (non-Workers) profile only, where cross-request I/O is supported.
    if(edge){await read();return;}
    if(!refresh)refresh=read().finally(()=>{refresh=null;});
    await refresh;
  }
  const identity=createDiagnosisIdentity({call:invoke,resolveBrowser:iam.ensure,passwordHash,policy:()=>effective,now,auditSink:audit,observePassword:(work,ctx)=>providerManifest.observe('password.verify',work,ctx)});
  const identityHandlers={'iam.admin.authenticate':identity.authenticate,'iam.admin.logout':identity.logout,'iam.diagnosis.resolve':identity.resolve,'iam.agent.token.create':identity.create,'iam.agent.token.validate':identity.validate,'iam.agent.token.list':identity.list,'iam.agent.token.describe':identity.describe,'iam.agent.token.revoke':identity.revoke,'iam.agent.token.history':identity.history};
  for(const c of diagnosisIdentityContracts)registry.register(c,(c.id.startsWith('database.diagnosis.')||c.id.startsWith('database.identity.'))?dbObserved(c.id):identityHandlers[c.id]);
  const controlHandlers=sharedControl?createGlobalControl({call:invoke,registry,providers:providerManifest,probe:async(capability,ctx)=>{
    const timeout=AbortSignal.timeout(effective.providerProbeTimeoutMs);ctx={...ctx,signal:ctx.signal?AbortSignal.any([ctx.signal,timeout]):timeout,deadlineAt:Math.min(ctx.deadlineAt??Infinity,Date.now()+effective.providerProbeTimeoutMs)};
    if(capability==='google.oauth')return invoke('net.request.execute',{id:'google.jwks',timeoutMs:Math.min(effective.providerProbeTimeoutMs,60000)},ctx);
    if(capability==='database.identity')return invoke('database.iam.policy',{},ctx);
    throw Object.assign(Error('No safe active probe for this capability'),{code:'CAPABILITY_UNAVAILABLE'});
  },networkMetrics:network.metrics,stats:fabric.stats,manifest:opts=>moduleManifest({...opts,commands:engine.catalog({}, {actor:{role:'admin',actorType:'admin',scopes:['identity.read','log.read','agent.manage','system.read','parameter.read','parameter.write','iam.manage','net.read','task.read','task.run']}}).commands}),commands:controlCommands,effective:()=>({runtimeRevision:revision,controlPlanSeconds:effective.controlPlanSeconds})}):{};
  const apiList=async(a,view,visible,ctx)=>{if(sharedControl)registry.replaceState(await readControl(ctx));return registry.list(a,view,visible);};
  const membershipBindings={'diagnosis.iam.level.list':'database.control.memberlevels','diagnosis.iam.level.register':'database.control.memberregister','diagnosis.iam.identity.get':'database.control.principal','diagnosis.iam.identity.set':'database.control.principalset'};
  const engine=createDiagnosisEngine({call:invoke,apiList,controlHandlers,policy:()=>effective,stats:fabric.stats,audit,available:id=>membershipBindings[id]?!!identityHandler(store,membershipBindings[id]):id==='diagnosis.supplier.metrics.query'?!!identityHandler(store,'database.control.metrics'):!id.startsWith('database.identity.')||!!identityHandler(store,id)});
  const engineHandlers={'diagnosis.execute':engine.execute,'diagnosis.catalog':engine.catalog,'diagnosis.complete':engine.complete,...engine.handlers};
  for(const c of engineContracts)registry.register(c,engineHandlers[c.id]);
  registry.register(diagnosisContract('mcp.dispatch','Dispatch authenticated stateless MCP Diagnosis JSON-RPC.',{message:'JSON-RPC request',version:'MCP version?'},{status:'HTTP status',body:'JSON-RPC reply or null'},{message:{jsonrpc:'2.0',id:1,method:'tools/list'}},{status:200,body:{jsonrpc:'2.0',id:1,result:{tools:[]}}},['diagnosis.execute','diagnosis.complete']),createMcpDispatcher(invoke));
  const diagnosisGateway=createDiagnosisGateway({origin,invoke,policy:()=>effective,prepare:ctx=>refreshPolicy(ctx,true)});
  const gateway=createGateway({origin,invoke,audit,prepare:refreshPolicy});
  return {async handle(request){const path=new URL(request.url).pathname;const ctx={traceId:crypto.randomUUID(),signal:request.signal};const run=()=>path.startsWith('/api/diagnosis/')||path==='/mcp/diagnosis'?diagnosisGateway(request,ctx):gateway(request,ctx);return edge?providerManifest.observe('edge.runtime',run,ctx):run();},
    async invokeExtension(principal,id,args,ctx={}){if(principal?.role==='blacklist'||principal?.type==='blacklist')throw Object.assign(Error('Blocked principal'),{code:'PERMISSION_DENIED'});if(sharedControl)registry.replaceState(await readControl(ctx));return registry.invokeExtension(principal,id,args,ctx);},async runScheduled(){await refreshPolicy();return invoke('task.cleanup.run',{});},invoke,stats:fabric.stats};
}
