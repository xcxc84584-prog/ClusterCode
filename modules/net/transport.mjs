import {runtimePolicyDefaults as defaults} from '../../contracts/public/iam-policy.mjs';
import {fail} from '../../contracts/primitives.mjs';
export function createNetwork({fetcher=fetch,maxResponseBytes=defaults.networkResponseBytes}={}){
  const routes=new Map(),observations=new Map();
  return {
    register(id,endpoint,method){
      const url=new URL(endpoint);
      if(!/^[a-z][a-z0-9.-]{0,63}$/.test(id)||routes.has(id)||url.protocol!=='https:'||url.username||url.password||url.hash||url.search||!['GET','POST'].includes(method))fail('INVALID_PROVIDER','Invalid network route.');
      routes.set(id,{url:url.href,method});
    },
    metrics:()=>[...observations].map(([id,v])=>({id,...v,meanLatencyMs:v.requests?v.durationMs/v.requests:null,source:'current-runtime'})),
    list:()=>[...routes].map(([id,r])=>({id,method:r.method,origin:new URL(r.url).origin})),
    async request({id,body,timeoutMs=defaults.identityQueryTimeoutMs},context={}){
      const route=routes.get(id);if(!route)fail('UNKNOWN_PROVIDER','Network capability not registered.');
      if(!Number.isInteger(timeoutMs)||timeoutMs<1000||timeoutMs>60000)fail('INVALID_REQUEST','Invalid network deadline.');
      const started=Date.now(),m=observations.get(id)??{requests:0,failures:0,durationMs:0,receivedBytes:0};observations.set(id,m);m.requests++;let received=0;
      const deadline=AbortSignal.timeout(timeoutMs),signal=context.signal?AbortSignal.any([context.signal,deadline]):deadline;
      try{
        const res=await fetcher(route.url,{method:route.method,redirect:'error',signal,...(route.method==='POST'?{headers:{'Content-Type':'application/x-www-form-urlencoded'},body}:{}),headers:route.method==='POST'?{'Content-Type':'application/x-www-form-urlencoded',Accept:'application/json'}:{Accept:'application/json'}});
        if(!res.ok)fail('PROVIDER_FAILED','Provider request failed.');
        const reader=res.body?.getReader();if(!reader)fail('PROVIDER_FAILED','Empty provider response.');
        const limit=typeof maxResponseBytes==='function'?maxResponseBytes():maxResponseBytes;let total=0;const chunks=[];try{while(true){const {done,value}=await reader.read();if(done)break;total+=value.length;received+=value.length;if(total>limit){await reader.cancel();fail('PROVIDER_FAILED','Provider response exceeds limit.');}chunks.push(value);}}finally{reader.releaseLock();}
        const bytes=new Uint8Array(total);let offset=0;for(const c of chunks){bytes.set(c,offset);offset+=c.length;}
        return JSON.parse(new TextDecoder().decode(bytes));
      }catch(e){m.failures++;if(context.signal?.aborted)fail('CANCELLED','Provider request cancelled.');if(e.code==='PROVIDER_FAILED')throw e;fail('PROVIDER_FAILED','Provider unavailable.');}finally{m.durationMs+=Math.max(0,Date.now()-started);m.receivedBytes+=received;}
    }
  };
}
