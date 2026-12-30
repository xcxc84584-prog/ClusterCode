import {createIamRuntime} from '../runtime/iam-runtime.mjs';
import {createIdentityProfile} from '../runtime/identity-profile.mjs';
import {serveAsset} from '../providers/cloudflare/entry.mjs';
const runtimes=new WeakMap();
let instanceId;
function runtime(env){
  // Workers disallow random values during module evaluation; initialize within a handler.
  instanceId??=crypto.randomUUID();
  if(!runtimes.has(env)){
    const store=createIdentityProfile({url:env.DATABASE_URL_2});
    const google=env.GOOGLE_CLIENT_ID&&env.GOOGLE_CLIENT_SECRET?{clientId:env.GOOGLE_CLIENT_ID,clientSecret:env.GOOGLE_CLIENT_SECRET}:null;
    runtimes.set(env,createIamRuntime({store,edge:true,origin:env.CLUSTER_ORIGIN,google,passwordHash:env.CLUSTER_ADMIN_PASSWORD_HASH,audit:event=>console.info(JSON.stringify({ts:new Date().toISOString(),instanceId,...event}))}));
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
