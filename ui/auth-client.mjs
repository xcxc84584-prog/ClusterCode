import {identityTypes} from '../contracts/public/identity-types.mjs';
import {runtimePolicyDefaults as defaults} from '../contracts/public/iam-policy.mjs';

const knownCodes=new Set(['SERVICE_UNAVAILABLE','BACKPRESSURE','INVALID_ORIGIN','INVALID_IDENTITY','UNKNOWN_PROVIDER']);
const failure=(code,trace=null)=>Object.assign(Error(code),{code,trace});
const validIdentity=value=>!!value?.id&&identityTypes.includes(value.type);
// AbortSignal.timeout is not supported by all mobile browsers. Bound the entire
// request including body decoding, and never persist credentials in JS.
function deadline(ms){
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),ms);
  return {signal:controller.signal,close:()=>clearTimeout(timer)};
}

export function createAuthClient({enabled,fetcher=globalThis.fetch,onChange=()=>{},onState=()=>{},locks=globalThis.navigator?.locks,timeoutMs=defaults.identityQueryTimeoutMs}){
  let lastKnown=null,current=null,phase=enabled?'idle':'disabled',problem=null,inflight;
  const snapshot=()=>({identity:phase==='verified'?current:null,error:phase==='unavailable'});
  const state=()=>({phase,code:problem?.code??null,trace:problem?.trace??null,blocked:lastKnown?.type==='blacklist'});
  const publish=()=>{onState(snapshot(),state());};
  const setPhase=(next,error=null)=>{phase=next;problem=error;publish();};
  async function request(path,method='POST'){
    const limit=deadline(timeoutMs);
    try{
      const r=await fetcher('/api/auth/'+path,{method,credentials:'same-origin',cache:'no-store',signal:limit.signal,headers:method==='POST'?{'Content-Type':'application/json'}:{},...(method==='POST'?{body:'{}'}:{})});
      const trace=r.headers.get('x-cc-trace-id');
      const safeTrace=/^[0-9a-f-]{36}$/i.test(trace??'')?trace:null;
      let data;try{data=await r.json();}catch{if(r.ok)throw failure('AUTH_INVALID_RESPONSE',safeTrace);}
      if(!r.ok)throw failure(knownCodes.has(data?.code)?data.code:('AUTH_HTTP_'+r.status),safeTrace);
      return data;
    }catch(e){throw limit.signal.aborted?failure('AUTH_TIMEOUT'):typeof e?.code==='string'?e:failure('AUTH_NETWORK');}finally{limit.close();}
  }
  function update(next){
    const old=lastKnown,wasPresent=current!==null;current=next;if(next)lastKnown=next;phase='verified';problem=null;
    if(old?.id&&(!next?wasPresent:old.id!==next.id||old.type!==next.type||old.memberLevel!==next.memberLevel||old.memberName!==next.memberName||old.name!==next.name))onChange(old,next);
    publish();
  }
  async function readSession(){
    const result=await request('session','GET');
    if(!result||!Object.hasOwn(result,'identity')||result.identity!==null&&!validIdentity(result.identity))throw failure('AUTH_INVALID_RESPONSE');
    return result.identity;
  }
  async function touch(){
    const result=await request('visitor');
    if(!validIdentity(result?.identity))throw failure('AUTH_INVALID_RESPONSE');
    update(result.identity);
  }
  // Recover a failed/missing read once. Never automatically replay a possibly
  // committed visitor POST or logout. A later explicit/focus check reads first.
  async function initialRead(){
    try{return await readSession();}catch(e){
      if(!['AUTH_NETWORK','AUTH_TIMEOUT','SERVICE_UNAVAILABLE','AUTH_HTTP_502','AUTH_HTTP_503','AUTH_HTTP_504'].includes(e.code))throw e;
      return readSession();
    }
  }
  async function resolve({refreshOnly=false}={}){
    let pendingWrite=false,waitingLock=false;
    try{
      const existing=await initialRead();
      if(existing&&(existing.type!=='visitor'||refreshOnly)){update(existing);return;}
      if(existing){pendingWrite=true;await touch();return;}
      // A focus-only probe does not create a new account after expiry; only
      // explicit/active bootstrap can create a guest.
      if(refreshOnly){update(null);return;}
      const bootstrap=async()=>{
        waitingLock=false;
        const current=await readSession();
        if(current&&current.type!=='visitor'){update(current);return;}
        pendingWrite=true;await touch();
      };
      if(locks?.request){
        const limit=deadline(timeoutMs);
        try{waitingLock=true;await locks.request('cc-visitor-bootstrap',{signal:limit.signal},bootstrap);}finally{limit.close();}
      }else{pendingWrite=true;await touch();}
    }catch(e){
      // A frozen lock or response lost after POST may have installed the cookie.
      // Distinguish a confirmed session from an unknown outcome; do not create
      // a second guest outside the lock or retry a rate/security denial.
      if((pendingWrite||waitingLock)&&!['BACKPRESSURE','INVALID_ORIGIN','INVALID_IDENTITY','AUTH_HTTP_403','AUTH_HTTP_429'].includes(e.code)){
        try{const recovered=await readSession();if(recovered){update(recovered);return;}}catch{}
      }
      setPhase('unavailable',typeof e?.code==='string'?e:failure('AUTH_LOCK'));
    }
  }
  function ensure(options={}){
    if(!enabled)return Promise.resolve();
    if(inflight)return inflight;
    // Give the shared promise its identity before publishing callbacks.
    const shared=Promise.resolve().then(()=>{setPhase('checking');return resolve(options);}).finally(()=>{if(inflight===shared)inflight=null;});
    inflight=shared;return shared;
  }
  async function performLogout(){
    setPhase('checking');
    try{
      const result=await request('logout');
      if(!validIdentity(result?.identity))throw failure('AUTH_INVALID_RESPONSE');
      update(result.identity);
    }catch(e){
      try{const recovered=await readSession();if(recovered&&recovered.id!==lastKnown?.id){update(recovered);return;}}catch{}
      setPhase('unavailable',e);throw e;
    }
  }
  function logout(){
    const previous=inflight;
    const task=Promise.resolve(previous).catch(()=>{}).then(performLogout);
    const shared=task.finally(()=>{if(inflight===shared)inflight=null;});
    inflight=shared;return shared;
  }
  return {ensure,request,snapshot,state,markError:e=>setPhase('unavailable',typeof e?.code==='string'?e:failure('AUTH_UNAVAILABLE')),logout};
}
