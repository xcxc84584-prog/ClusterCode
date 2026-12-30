import {runtimePolicyDefaults as defaults} from '../contracts/public/iam-policy.mjs';

// No DOM, provider credentials, or local token storage. The server owns identity.
export function createAuthClient({enabled,fetcher=globalThis.fetch,onChange=()=>{}}){
  let identity=null,error=false,inflight;
  async function request(path,method='POST'){
    const r=await fetcher('/api/auth/'+path,{method,credentials:'same-origin',cache:'no-store',signal:AbortSignal.timeout(defaults.identityQueryTimeoutMs),headers:method==='POST'?{'Content-Type':'application/json'}:{},...(method==='POST'?{body:'{}'}:{})});
    if(!r.ok)throw Error('AUTH_UNAVAILABLE');return r.json();
  }
  function update(next){const old=identity;identity=next;error=false;if(old?.id&&old.id!==next?.id)onChange(old,next);}
  function ensure(){
    if(!enabled)return Promise.resolve();
    if(inflight)return inflight;
    const run=async()=>{try{update((await request('visitor')).identity);}catch{error=true;}};
    inflight=Promise.resolve(globalThis.navigator?.locks?.request?globalThis.navigator.locks.request('cc-visitor-bootstrap',{signal:AbortSignal.timeout(defaults.identityQueryTimeoutMs)},run):run()).catch(()=>{error=true;}).finally(()=>{inflight=null;});
    return inflight;
  }
  return {ensure,request,snapshot:()=>({identity,error}),markError:()=>{error=true;},async logout(){update((await request('logout')).identity);}};
}
