import {createIamRuntime} from '../runtime/iam-runtime.mjs';
import {createIdentityProfile} from '../runtime/identity-profile.mjs';
import {serveAsset} from '../providers/cloudflare/entry.mjs';
const runtimes=new WeakMap();
let instanceId;
// Durable IAM audit and in-memory provider counters are unchanged. Only
// bounded, structured error fields reach the optional Workers Logs sink.
export function safeErrorEvent(event){
  if(!['failed','rejected','cancelled'].includes(event?.outcome))return null;
  const out={outcome:event.outcome};
  for(const key of ['event','api','owner','capability','providerId','code','stage','cause']){
    const v=event[key];if(typeof v==='string'&&/^[a-zA-Z0-9_.-]{1,100}$/.test(v))out[key]=v;
  }
  if(/^[0-9a-f-]{36}$/i.test(event.traceId??''))out.traceId=event.traceId;
  for(const key of ['durationMs','status'])if(Number.isFinite(event[key])&&event[key]>=0)out[key]=event[key];
  return out;
}
function runtime(env){
  // Workers disallow random values during module evaluation; initialize within a handler.
  instanceId??=crypto.randomUUID();
  if(!runtimes.has(env)){
    const store=createIdentityProfile({url:env.DATABASE_URL_2});
    const google=env.GOOGLE_CLIENT_ID&&env.GOOGLE_CLIENT_SECRET?{clientId:env.GOOGLE_CLIENT_ID,clientSecret:env.GOOGLE_CLIENT_SECRET}:null;
    runtimes.set(env,createIamRuntime({store,edge:true,origin:env.CLUSTER_ORIGIN,google,passwordHash:env.CLUSTER_ADMIN_PASSWORD_HASH,audit:event=>{const record=safeErrorEvent(event);if(record)console.error(JSON.stringify({ts:new Date().toISOString(),instanceId,...record}));}}));
  }return runtimes.get(env);
}
export default {
 async fetch(request,env){
  const path=new URL(request.url).pathname;
  if(path.startsWith('/api/')||path==='/mcp/diagnosis'){
    try{
      if(path==='/api/diagnosis/admin'&&env.ADMIN_RATE_LIMITER){const result=await env.ADMIN_RATE_LIMITER.limit({key:request.headers.get('CF-Connecting-IP')??'unknown'});if(!result.success)return new Response(JSON.stringify({code:'BACKPRESSURE'}),{status:429});}
      const diagnosis=path.startsWith('/api/diagnosis/')||path==='/mcp/diagnosis',limiter=diagnosis?env.DIAGNOSIS_RATE_LIMITER:env.AUTH_RATE_LIMITER;
      if(limiter&&request.method==='POST'){const result=await limiter.limit({key:(request.headers.get('CF-Connecting-IP')??'unknown')+(path==='/api/auth/telemetry'?':telemetry':diagnosis?(path==='/api/diagnosis/admin'||path==='/api/diagnosis/logout'||request.headers.get('x-cc-diagnosis-mode')==='admin'?':diagnosis-admin':':diagnosis'):':auth')});if(!result.success)return new Response(JSON.stringify({code:'BACKPRESSURE'}),{status:429,headers:{'Content-Type':'application/json','Cache-Control':'no-store'}});}
      return await runtime(env).handle(request);
    }catch{return new Response(JSON.stringify({code:'SERVICE_UNAVAILABLE'}),{status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store'}});}
  }
  return serveAsset(request,env.ASSETS);
 },
 async scheduled(_event,env){await runtime(env).runScheduled();}
};
