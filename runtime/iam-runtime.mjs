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
export function createIamRuntime({store,origin,google,passwordHash,fetcher,now=Date.now,audit,limits={iam:defaults.iamConcurrency,net:defaults.netConcurrency,database:defaults.databaseConcurrency,services:defaults.mcpConcurrency},policy=defaults}){
  const {fabric,api:registry}=createRuntimeCore({limits,audit,now}),invoke=registry.invokeInternal;
  let effective={...defaults,...policy},revision=-1,refresh=null,refreshAt=0;
  const network=createNetwork({fetcher,maxResponseBytes:()=>effective.networkResponseBytes});for(const route of googleRoutes)network.register(...route);
  const providers=google?[createGoogleProvider({...google,redirectUri:origin+'/api/auth/google/callback',request:(args,ctx)=>invoke('net.request.execute',args,ctx),now,jwksCacheMs:()=>effective.jwksCacheMs})]:[];
  const iam=createIam({call:invoke,providers,now});
  const handlers={'iam.telemetry.accept':createTelemetryHandler({resolveIdentity:iam.ensure,audit}),'iam.visitor.ensure':iam.ensure,'iam.oauth.begin':iam.begin,'iam.oauth.complete':iam.complete,'iam.session.revoke':iam.logout,'iam.provider.list':iam.providers,'net.provider.list':network.list,'net.request.execute':network.request};
  // Coalesce the read-mostly IAM policy across concurrent requests. A failed
  // refresh is not treated as verified policy; the next call may retry.
  let iamCached=null,iamRefresh=null,iamExpires=0;
  const readPolicy=identityHandler(store,'database.iam.policy');
  function cachedPolicy(args,ctx){
    if(iamCached&&now()<iamExpires)return iamCached;
    if(!iamRefresh)iamRefresh=Promise.resolve().then(()=>readPolicy(args,{...ctx,signal:undefined})).then(value=>{iamCached=value;iamExpires=now()+5000;return value;}).finally(()=>{iamRefresh=null;});
    return iamRefresh;
  }
  for(const c of iamContracts){
    let handler=c.id.startsWith('database.iam.')?identityHandler(store,c.id):handlers[c.id];
    if(c.id==='database.iam.policy'&&handler)handler=cachedPolicy;
    if(c.id==='database.iam.configure'&&handler){const write=handler;handler=async(args,ctx)=>{const value=await write(args,ctx);iamCached=null;iamExpires=0;return value;};}
    registry.register(c,handler);
  }
  const cleanup=(args,ctx)=>createCleanupTask({call:invoke,rounds:effective.cleanupRounds,batch:effective.cleanupBatch})(args,ctx);
  for(const c of taskContracts)registry.register(c,c.id.startsWith('database.task.')?identityHandler(store,c.id):c.id==='task.cleanup.run'?cleanup:(args,ctx)=>invoke('database.task.status',args,ctx));
  for(const c of runtimePolicyContracts)registry.register(c,identityHandler(store,c.id));
  // A small per-instance cache prevents repeated policy SQL requests. Only
  // admission of new calls changes; running calls keep their existing limits.
  async function refreshPolicy(){
    if(!store.runtimeGet||now()<refreshAt)return;
    if(!refresh)refresh=(async()=>{
      try{
        const next=await invoke('database.runtime.get',{});
        if(next.revision!==revision){
          if(!runtimePolicyFields.every(f=>Number.isInteger(next.values[f.key])&&next.values[f.key]>=f.min&&next.values[f.key]<=f.max))throw Error('Invalid runtime policy');
          effective={...effective,...next.values};revision=next.revision;
          fabric.configure({...limits,iam:effective.iamConcurrency,net:effective.netConcurrency,database:effective.databaseConcurrency,services:effective.mcpConcurrency});
          store.setRuntimePolicy?.(effective);
        }
      }catch{try{audit?.({event:'runtime.policy.refresh',outcome:'failed',code:'POLICY_UNAVAILABLE'});}catch{}}
      finally{refreshAt=now()+5000;refresh=null;}
    })();
    await refresh;
  }
  const identity=createDiagnosisIdentity({call:invoke,resolveBrowser:iam.ensure,passwordHash,policy:()=>effective,now,auditSink:audit});
  const identityHandlers={'iam.admin.authenticate':identity.authenticate,'iam.admin.logout':identity.logout,'iam.diagnosis.resolve':identity.resolve,'iam.agent.token.create':identity.create,'iam.agent.token.validate':identity.validate,'iam.agent.token.list':identity.list,'iam.agent.token.describe':identity.describe,'iam.agent.token.revoke':identity.revoke,'iam.agent.token.history':identity.history};
  for(const c of diagnosisIdentityContracts)registry.register(c,(c.id.startsWith('database.diagnosis.')||c.id.startsWith('database.identity.'))?identityHandler(store,c.id):identityHandlers[c.id]);
  const engine=createDiagnosisEngine({call:invoke,apiList:registry.list,policy:()=>effective,stats:fabric.stats,audit,available:id=>!id.startsWith('database.identity.')||!!identityHandler(store,id)});
  const engineHandlers={'diagnosis.execute':engine.execute,'diagnosis.catalog':engine.catalog,'diagnosis.complete':engine.complete,...engine.handlers};
  for(const c of engineContracts)registry.register(c,engineHandlers[c.id]);
  registry.register(diagnosisContract('mcp.dispatch','Dispatch authenticated stateless MCP Diagnosis JSON-RPC.',{message:'JSON-RPC request',version:'MCP version?'},{status:'HTTP status',body:'JSON-RPC reply or null'},{message:{jsonrpc:'2.0',id:1,method:'tools/list'}},{status:200,body:{jsonrpc:'2.0',id:1,result:{tools:[]}}},['diagnosis.execute','diagnosis.complete']),createMcpDispatcher(invoke));
  const diagnosisGateway=createDiagnosisGateway({origin,invoke,policy:()=>effective});
  const gateway=createGateway({origin,invoke,audit});
  return {async handle(request){await refreshPolicy();const path=new URL(request.url).pathname;return path.startsWith('/api/diagnosis/')||path==='/mcp/diagnosis'?diagnosisGateway(request):gateway(request);},async runScheduled(){await refreshPolicy();return invoke('task.cleanup.run',{});},invoke,stats:fabric.stats};
}
