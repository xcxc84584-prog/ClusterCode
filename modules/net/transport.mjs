import {fail} from '../../contracts/primitives.mjs';
export function createNetwork({fetcher=fetch}={}){
  const routes=new Map();
  return {
    register(id,endpoint,method){
      const url=new URL(endpoint);
      if(!/^[a-z][a-z0-9.-]{0,63}$/.test(id)||routes.has(id)||url.protocol!=='https:'||url.username||url.password||url.hash||url.search||!['GET','POST'].includes(method))fail('INVALID_PROVIDER','Invalid network route.');
      routes.set(id,{url:url.href,method});
    },
    list:()=>[...routes].map(([id,r])=>({id,method:r.method,origin:new URL(r.url).origin})),
    async request({id,body,timeoutMs=15000}){
      const route=routes.get(id);if(!route)fail('UNKNOWN_PROVIDER','Network capability not registered.');
      if(!Number.isInteger(timeoutMs)||timeoutMs<1000||timeoutMs>60000)fail('INVALID_REQUEST','Invalid network deadline.');
      const signal=AbortSignal.timeout(timeoutMs);
      try{
        const res=await fetcher(route.url,{method:route.method,redirect:'error',signal,...(route.method==='POST'?{headers:{'Content-Type':'application/x-www-form-urlencoded'},body}:{}),headers:route.method==='POST'?{'Content-Type':'application/x-www-form-urlencoded',Accept:'application/json'}:{Accept:'application/json'}});
        if(!res.ok)fail('PROVIDER_FAILED','Provider request failed.');
        const reader=res.body?.getReader();if(!reader)fail('PROVIDER_FAILED','Empty provider response.');
        let total=0;const chunks=[];try{while(true){const {done,value}=await reader.read();if(done)break;total+=value.length;if(total>262144){await reader.cancel();fail('PROVIDER_FAILED','Provider response exceeds limit.');}chunks.push(value);}}finally{reader.releaseLock();}
        const bytes=new Uint8Array(total);let offset=0;for(const c of chunks){bytes.set(c,offset);offset+=c.length;}
        return JSON.parse(new TextDecoder().decode(bytes));
      }catch(e){if(e.code==='PROVIDER_FAILED')throw e;fail('PROVIDER_FAILED','Provider unavailable.');}
    }
  };
}
