import {identityTypes} from '../contracts/public/identity-types.mjs';
import {runtimePolicyDefaults as defaults} from '../contracts/public/iam-policy.mjs';

const knownCodes=new Set(['SERVICE_UNAVAILABLE','BACKPRESSURE','INVALID_ORIGIN','INVALID_IDENTITY','UNKNOWN_PROVIDER']);
const failure=(code,trace=null)=>Object.assign(Error(code),{code,trace});
const validIdentity=value=>typeof value?.id==='string'&&value.id.length>0&&value.id.length<=256&&identityTypes.includes(value.type);
export const identityRecordKey='cc.identity.v1';
// This is a non-authoritative scope hint, never a credential. Only verified cookies open a database.
const deviceStorage=()=>{try{return globalThis.localStorage;}catch{return null;}};
// AbortSignal.timeout is not supported by all mobile browsers. Bound the entire
// request including body decoding, and never persist credentials in JS.
function deadline(ms){
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),ms);
  return {signal:controller.signal,close:()=>clearTimeout(timer)};
}

export function createAuthClient({enabled,fetcher=globalThis.fetch,onChange=()=>{},onState=()=>{},locks=globalThis.navigator?.locks,timeoutMs=defaults.identityQueryTimeoutMs,storage=deviceStorage(),events=globalThis.window,now=Date.now}){
  let identity=null,phase=enabled?'idle':'disabled',problem=null,inflight,epoch=0,retryAt=0,retryTimer=null,autoRetries=0;
  function clearRetry(){clearTimeout(retryTimer);retryTimer=null;}
  function defer(error){
    retryAt=now()+(error.retryAfterMs??5000);clearRetry();
    if(autoRetries>=3)return;const version=epoch;autoRetries++;
    retryTimer=setTimeout(()=>{retryTimer=null;if(version===epoch)void ensure({refreshOnly:true});},Math.max(0,retryAt-now())+Math.floor(Math.random()*250));retryTimer.unref?.();
  }
  const temporary=new Set(['BACKPRESSURE','AUTH_NETWORK','AUTH_TIMEOUT','SERVICE_UNAVAILABLE','AUTH_HTTP_429','AUTH_HTTP_502','AUTH_HTTP_503','AUTH_HTTP_504']);
  const snapshot=()=>({identity:phase==='verified'?identity:null,error:phase==='unavailable'});
  const state=()=>({phase,code:problem?.code??null,trace:problem?.trace??null,blocked:identity?.type==='blacklist'});
  const publish=()=>{onState(snapshot(),state());};
  const setPhase=(next,error=null)=>{phase=next;problem=error;publish();};
  async function request(path,method='POST'){
    const limit=deadline(timeoutMs);
    try{
      const r=await fetcher('/api/auth/'+path,{method,credentials:'same-origin',cache:'no-store',signal:limit.signal,headers:method==='POST'?{'Content-Type':'application/json'}:{},...(method==='POST'?{body:'{}'}:{})});
      const trace=r.headers.get('x-cc-trace-id');
      const safeTrace=/^[0-9a-f-]{36}$/i.test(trace??'')?trace:null;
      let data;try{data=await r.json();}catch{if(r.ok)throw failure('AUTH_INVALID_RESPONSE',safeTrace);}
      if(!r.ok){const e=failure(knownCodes.has(data?.code)?data.code:('AUTH_HTTP_'+r.status),safeTrace);if(r.status===429){const seconds=Number(r.headers.get('retry-after'));e.retryAfterMs=Math.min(60000,Math.max(1000,seconds>0?seconds*1000:5000));}throw e;}
      return data;
    }catch(e){throw limit.signal.aborted?failure('AUTH_TIMEOUT'):typeof e?.code==='string'?e:failure('AUTH_NETWORK');}finally{limit.close();}
  }
  function remember(next){
    try{if(next&&next.type!=='blacklist'){const value=JSON.stringify({id:next.id,type:next.type});if(storage?.getItem(identityRecordKey)!==value)storage?.setItem(identityRecordKey,value);}else storage?.removeItem(identityRecordKey);}catch{/* storage may be disabled; cookies remain authoritative */}
  }
  function update(next,{persist=true,verified=true}={}){
    const old=identity;identity=next;if(verified){phase='verified';problem=null;retryAt=0;autoRetries=0;clearRetry();}
    if(persist)remember(next);
    if(old&&(!next||old.id!==next.id||old.type!==next.type||old.memberLevel!==next.memberLevel||old.memberName!==next.memberName||old.name!==next.name))onChange(old,next);
    publish();
  }
  async function readSession(){
    const result=await request('session','GET');
    if(!result||!Object.hasOwn(result,'identity')||result.identity!==null&&!validIdentity(result.identity))throw failure('AUTH_INVALID_RESPONSE');
    return result.identity;
  }
  async function touch(version){
    const result=await request('visitor');
    if(!validIdentity(result?.identity))throw failure('AUTH_INVALID_RESPONSE');
    if(version===epoch)update(result.identity);
  }
  // Recover a failed/missing read once. Never automatically replay a possibly
  // committed visitor POST or logout. A later explicit/focus check reads first.
  async function initialRead(){
    try{return await readSession();}catch(e){
      if(!['AUTH_NETWORK','AUTH_TIMEOUT','SERVICE_UNAVAILABLE','AUTH_HTTP_502','AUTH_HTTP_503','AUTH_HTTP_504'].includes(e.code))throw e;
      return readSession();
    }
  }
  async function resolve({refreshOnly=false}={},version){
    let pendingWrite=false,waitingLock=false;
    try{
      const existing=await initialRead();if(version!==epoch)return;
      if(existing&&(existing.type!=='visitor'||refreshOnly)){update(existing);return;}
      if(existing){pendingWrite=true;await touch(version);return;}
      // Only an authoritative null invalidates local identity; network errors never create a guest.
      if(identity?.type==='blacklist'){remember(null);setPhase('unavailable',failure('INVALID_IDENTITY'));return;}
      update(null);
      const bootstrap=async()=>{
        waitingLock=false;if(version!==epoch)return;
        const current=await readSession();if(version!==epoch)return;
        if(current&&current.type!=='visitor'){update(current);return;}
        pendingWrite=true;await touch(version);
      };
      if(locks?.request){
        const limit=deadline(timeoutMs);
        try{waitingLock=true;await locks.request('cc-visitor-bootstrap',{signal:limit.signal},bootstrap);}finally{limit.close();}
      }else{pendingWrite=true;await touch(version);}
    }catch(e){
      if(version!==epoch)return;
      if((pendingWrite||waitingLock)&&!['BACKPRESSURE','INVALID_ORIGIN','INVALID_IDENTITY','AUTH_HTTP_403','AUTH_HTTP_429'].includes(e.code)){
        try{const recovered=await readSession();if(version===epoch&&recovered){update(recovered);return;}}catch{}
      }
      if(version===epoch){
        setPhase('unavailable',typeof e?.code==='string'?e:failure('AUTH_LOCK'));
        if(e.code==='BACKPRESSURE'||e.code==='AUTH_HTTP_429')defer(e);
      }
    }
  }
  function ensure(options={}){
    if(!enabled)return Promise.resolve();
    if(inflight)return inflight;
    if(now()<retryAt)return Promise.resolve();
    // Give the shared promise its identity before publishing callbacks.
    const version=epoch;const shared=Promise.resolve().then(()=>{if(version!==epoch)return;setPhase('checking');return resolve(options,version);}).finally(()=>{if(inflight===shared)inflight=null;});
    inflight=shared;return shared;
  }
  async function performLogout(version,previousId){
    try{
      const result=await request('logout');
      if(!validIdentity(result?.identity))throw failure('AUTH_INVALID_RESPONSE');
      if(version===epoch)update(result.identity);
    }catch(e){
      try{const recovered=await readSession();if(version===epoch&&recovered&&recovered.id!==previousId){update(recovered);return;}}catch{}
      if(version===epoch){remember(null);setPhase('unavailable',e);}throw e;
    }
  }
  function logout(){
    const previous=inflight,previousId=identity?.id,version=++epoch;clearRetry();retryAt=0;autoRetries=0;
    setPhase('checking');update(null,{persist:false,verified:false});
    const task=Promise.resolve(previous).catch(()=>{}).then(()=>performLogout(version,previousId));
    const shared=task.finally(()=>{if(inflight===shared)inflight=null;});
    inflight=shared;return shared;
  }
  // A storage event is an invalidation signal, not proof of another identity.
  function changed(e){
    if(!enabled||e.key!==identityRecordKey&&e.key!==null)return;
    let next;try{next=JSON.parse(e.newValue??'null');}catch{}
    if(identity&&next?.id===identity.id){if(next.type!==identity.type)void ensure({refreshOnly:true});return;}
    if(!identity&&!next)return;
    const previous=inflight;++epoch;clearRetry();retryAt=0;autoRetries=0;setPhase('checking');update(null,{persist:false,verified:false});
    void Promise.resolve(previous).catch(()=>{}).then(()=>ensure({refreshOnly:true}));
  }
  if(enabled)events?.addEventListener?.('storage',changed);

  return {ensure,request,snapshot,state,
    localReadIdentity:()=>identity&&identity.type!=='blacklist'&&(phase==='verified'||phase==='unavailable'&&temporary.has(problem?.code))&&(!identity.expiresAt||Date.parse(identity.expiresAt)>now())?identity:null,
    markError:e=>{if(e?.code==='BACKPRESSURE'||e?.code==='AUTH_HTTP_429')defer(e);setPhase('unavailable',typeof e?.code==='string'?e:failure('AUTH_UNAVAILABLE'));},logout,dispose:()=>{clearRetry();events?.removeEventListener?.('storage',changed);}};
}
