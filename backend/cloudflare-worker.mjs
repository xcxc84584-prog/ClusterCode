import {createIamRuntime} from '../runtime/iam-runtime.mjs';
import {createNeonIdentityStore} from '../providers/neon/identity-store.mjs';
import {serveAsset} from '../providers/cloudflare/entry.mjs';
const runtimes=new WeakMap();
let instanceId;
function runtime(env){
  // Workers disallow random values during module evaluation; initialize within a handler.
  instanceId??=crypto.randomUUID();
  if(!runtimes.has(env)){
    const store=createNeonIdentityStore({url:env.DATABASE_URL_2});
    const google=env.GOOGLE_CLIENT_ID&&env.GOOGLE_CLIENT_SECRET?{clientId:env.GOOGLE_CLIENT_ID,clientSecret:env.GOOGLE_CLIENT_SECRET}:null;
    runtimes.set(env,createIamRuntime({store,origin:env.CLUSTER_ORIGIN,google,audit:event=>console.info(JSON.stringify({ts:new Date().toISOString(),instanceId,...event}))}));
  }return runtimes.get(env);
}
export default {
 async fetch(request,env){
  const path=new URL(request.url).pathname;
  if(path.startsWith('/api/')){
    try{
      if(env.AUTH_RATE_LIMITER&&request.method==='POST'){const result=await env.AUTH_RATE_LIMITER.limit({key:(request.headers.get('CF-Connecting-IP')??'unknown')+(path==='/api/auth/telemetry'?':telemetry':':auth')});if(!result.success)return new Response(JSON.stringify({code:'BACKPRESSURE'}),{status:429,headers:{'Content-Type':'application/json','Cache-Control':'no-store'}});}
      return await runtime(env).handle(request);
    }catch{return new Response(JSON.stringify({code:'SERVICE_UNAVAILABLE'}),{status:503,headers:{'Content-Type':'application/json','Cache-Control':'no-store'}});}
  }
  return serveAsset(request,env.ASSETS);
 },
 async scheduled(_event,env){await runtime(env).runScheduled();}
};
