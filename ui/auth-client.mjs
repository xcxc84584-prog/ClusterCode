import {identityTypes} from '../contracts/public/identity-types.mjs';
import {runtimePolicyDefaults as defaults} from '../contracts/public/iam-policy.mjs';

// No DOM, provider credentials, or local token storage. The server owns identity.
export function createAuthClient({enabled,fetcher=globalThis.fetch,onChange=()=>{},locks=globalThis.navigator?.locks,timeoutMs=defaults.identityQueryTimeoutMs}){
  let identity=null,error=false,inflight;
  async function request(path,method='POST'){
    const r=await fetcher('/api/auth/'+path,{method,credentials:'same-origin',cache:'no-store',signal:AbortSignal.timeout(timeoutMs),headers:method==='POST'?{'Content-Type':'application/json'}:{},...(method==='POST'?{body:'{}'}:{})});
    if(!r.ok)throw Error('AUTH_UNAVAILABLE');return r.json();
  }
  function update(next){const old=identity;identity=next;error=false;if(old?.id&&(old.id!==next?.id||old.type!==next?.type||old.memberLevel!==next?.memberLevel))onChange(old,next);}
  async function readSession(){
    const result=await request('session','GET');
    if(!Object.hasOwn(result,'identity'))throw Error('AUTH_UNAVAILABLE');
    const next=result.identity;
    if(next!==null&&(!next?.id||!identityTypes.includes(next.type)))throw Error('AUTH_UNAVAILABLE');
    return next;
  }
  async function touch(){
    const {identity:next}=await request('visitor');
    if(!next?.id||!identityTypes.includes(next.type))throw Error('AUTH_UNAVAILABLE');
    update(next);
  }
  async function resolve(){
    try{
      // Already authenticated tabs must not queue behind another tab's bootstrap.
      const existing=await readSession();
      if(existing&&existing.type!=='visitor'){update(existing);return;}
      if(existing){await touch();return;}
      const bootstrap=async()=>{
        // The previous holder may have installed the HttpOnly cookie while we waited.
        const current=await readSession();
        if(current&&current.type!=='visitor'){update(current);return;}
        await touch();
      };
      if(locks?.request)await locks.request('cc-visitor-bootstrap',{signal:AbortSignal.timeout(timeoutMs)},bootstrap);
      else await touch();
    }catch{
      // A timed-out lock or lost POST response is not proof that identity failed.
      // Never create a second guest outside the lock; recover only a server-confirmed session.
      try{const recovered=await readSession();if(recovered){update(recovered);return;}}catch{}
      error=true;
    }
  }
  function ensure(){
    if(!enabled)return Promise.resolve();
    if(inflight)return inflight;
    inflight=resolve().finally(()=>{inflight=null;});
    return inflight;
  }
  return {ensure,request,snapshot:()=>({identity,error}),markError:()=>{error=true;},async logout(){update((await request('logout')).identity);}};
}
