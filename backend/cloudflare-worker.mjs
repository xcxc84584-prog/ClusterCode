import {createNeonStorageStore} from '../providers/neon/storage-store.mjs';
import {createR2BlockStore} from '../providers/cloudflare/storage.mjs';
import {createIamRuntime} from '../runtime/iam-runtime.mjs';
import {createIdentityProfile} from '../runtime/identity-profile.mjs';
import {serveAsset} from '../providers/cloudflare/entry.mjs';
import {safeLogEvent} from './edge-log.mjs';
export {safeErrorEvent,safeLogEvent} from './edge-log.mjs';
const runtimes=new WeakMap();
let instanceId;
function logEvent(event){
  const record=safeLogEvent(event);if(!record)return;
  const line=JSON.stringify({ts:new Date().toISOString(),instanceId,...record});
  try{if(['failed','rejected','cancelled'].includes(record.outcome))console.error(line);else console.info(line);}catch{/* logging must not break an invocation */}
}
function runtime(env){
  // Workers disallow random values during module evaluation; initialize within a handler.
  instanceId??=crypto.randomUUID();
  if(!runtimes.has(env)){
    const store=createIdentityProfile({url:env.DATABASE_URL_2,edge:true});
    const google=env.GOOGLE_CLIENT_ID&&env.GOOGLE_CLIENT_SECRET?{clientId:env.GOOGLE_CLIENT_ID,clientSecret:env.GOOGLE_CLIENT_SECRET}:null;
    runtimes.set(env,createIamRuntime({store,storageMetadata:env.CLOUD_STORAGE&&env.DATABASE_URL_2?createNeonStorageStore({url:env.DATABASE_URL_2}):undefined,storageObjects:createR2BlockStore(env.CLOUD_STORAGE),edge:true,origin:env.CLUSTER_ORIGIN,google,passwordHash:env.CLUSTER_ADMIN_PASSWORD_HASH,passwordProviders:env.CLUSTER_ADMIN_PASSWORD_SECONDARY_HASH?[{id:'cloudflare-secondary',hash:env.CLUSTER_ADMIN_PASSWORD_SECONDARY_HASH}]:[],audit:logEvent}));
  }return runtimes.get(env);
}
function rejectedIngress(stage){
  const traceId=crypto.randomUUID();logEvent({event:'edge.ingress.rejected',outcome:'rejected',code:'BACKPRESSURE',cause:stage,traceId,status:429});
  return new Response(JSON.stringify({code:'BACKPRESSURE'}),{status:429,headers:{'Content-Type':'application/json','Cache-Control':'no-store','X-CC-Trace-ID':traceId,'Retry-After':'60'}});
}
export default {
 async fetch(request,env,executionContext){
  const path=new URL(request.url).pathname;
  if(path.startsWith('/api/')||path==='/mcp/diagnosis'){
    try{
      if(path==='/api/diagnosis/admin'&&env.ADMIN_RATE_LIMITER){const result=await env.ADMIN_RATE_LIMITER.limit({key:request.headers.get('CF-Connecting-IP')??'unknown'});if(!result.success)return rejectedIngress('EDGE_ADMIN_RATE_LIMIT');}
      const diagnosis=path.startsWith('/api/diagnosis/')||path==='/mcp/diagnosis',storage=path.startsWith('/api/storage/'),limiter=storage?env.STORAGE_RATE_LIMITER:diagnosis?env.DIAGNOSIS_RATE_LIMITER:env.AUTH_RATE_LIMITER;
      if(limiter&&request.method==='POST'){const result=await limiter.limit({key:(request.headers.get('CF-Connecting-IP')??'unknown')+(storage?':storage':path==='/api/auth/telemetry'?':telemetry':diagnosis?(path==='/api/diagnosis/admin'||path==='/api/diagnosis/logout'||request.headers.get('x-cc-diagnosis-mode')==='admin'?':diagnosis-admin':':diagnosis'):':auth')});if(!result.success)return rejectedIngress(storage?'EDGE_STORAGE_RATE_LIMIT':diagnosis?'EDGE_DIAGNOSIS_RATE_LIMIT':'EDGE_AUTH_RATE_LIMIT');}
      return await runtime(env).handle(request,{waitUntil:executionContext?.waitUntil?.bind(executionContext)});
    }catch{logEvent({event:'edge.ingress.failed',outcome:'failed',code:'SERVICE_UNAVAILABLE',stage:'INGRESS',status:503});return new Response(JSON.stringify({code:'SERVICE_UNAVAILABLE'}),{status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store'}});}
  }
  return serveAsset(request,env.ASSETS);
 },
 async scheduled(_event,env){await runtime(env).runScheduled();}
};
