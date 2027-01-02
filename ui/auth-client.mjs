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

export function createAuthClient({enabled,fetcher=globalThis.fetch,onChange=()=>{},onState=()=>{},locks=globalThis.navigator?.locks,timeoutMs=defaults.identityQueryTimeoutMs,storage=deviceStorage(),events=globalThis.window,indexedDB=globalThis.indexedDB,offlineMaxHours=()=>defaults.offlineUnlockMaxHours,now=Date.now}){
  let identity=null,phase=enabled?'idle':'disabled',problem=null,inflight,epoch=0,offlineOp=Promise.resolve();
  const offlineCapable=()=>Boolean(enabled&&indexedDB&&globalThis.crypto?.subtle);
  const offlineDbName='cluster-code.offline-auth.v1';
  const enc=new TextEncoder();
  const snapshot=()=>({identity:(phase==='verified'||phase==='offline-unlocked')?identity:null,error:phase==='unavailable'});
  const state=()=>({phase,code:problem?.code??null,trace:problem?.trace??null,blocked:identity?.type==='blacklist',offline:phase==='offline-unlocked'});
  const publish=()=>{onState(snapshot(),state());};
  const setPhase=(next,error=null)=>{phase=next;problem=error;publish();};
  function withOfflineDB(mode,work){
    if(!offlineCapable())return Promise.resolve(null);
    return new Promise((resolve,reject)=>{
      const open=indexedDB.open(offlineDbName,1);
      open.onupgradeneeded=()=>{if(!open.result.objectStoreNames.contains('records'))open.result.createObjectStore('records');};
      open.onerror=()=>reject(open.error);
      open.onsuccess=()=>{
        const db=open.result;
        const tx=db.transaction('records',mode);
        const done=new Promise((ok,no)=>{tx.oncomplete=ok;tx.onabort=()=>no(tx.error??Error('OFFLINE_DB_ABORT'));tx.onerror=()=>{};});
        Promise.resolve().then(()=>work(tx.objectStore('records'))).then(
          async val=>{try{await done;resolve(val);}catch(e){reject(e);}finally{db.close();}},
          async err=>{try{tx.abort();}catch{}await done.catch(()=>{});db.close();reject(err);}
        );
      };
    });
  }
  const idbReq=r=>new Promise((ok,no)=>{r.onsuccess=()=>ok(r.result);r.onerror=()=>no(r.error);});
  async function offlineKey(){
    const existing=await withOfflineDB('readonly',os=>idbReq(os.get('hmacKey')));
    if(existing&&existing.extractable===false)return existing;
    const generated=await crypto.subtle.generateKey({name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
    await withOfflineDB('readwrite',os=>{os.put(generated,'hmacKey');});
    return generated;
  }
  function queueOffline(fn){
    const next=offlineOp.then(fn,fn).catch(()=>{});
    offlineOp=next;
    return next;
  }
  function saveOfflineSnapshot(next){
    if(!offlineCapable()||!next||next.type==='blacklist')return Promise.resolve();
    return queueOffline(async()=>{
      const key=await offlineKey();
      const hours=Math.max(1,Number(typeof offlineMaxHours==='function'?offlineMaxHours():offlineMaxHours)||defaults.offlineUnlockMaxHours);
      const t=now();
      const payload={id:next.id,type:next.type,name:next.name??null,memberName:next.memberName??null,memberLevel:next.memberLevel??null,verifiedAt:t,expiresAt:t+hours*3_600_000};
      const sig=new Uint8Array(await crypto.subtle.sign('HMAC',key,enc.encode(JSON.stringify(payload))));
      await withOfflineDB('readwrite',os=>{os.put({payload,sig},'snapshot');});
    });
  }
  function clearOfflineSnapshot(){
    if(!offlineCapable())return Promise.resolve();
    return queueOffline(()=>withOfflineDB('readwrite',os=>{os.delete('snapshot');}));
  }
  async function readVerifiedOfflineSnapshot(){
    if(!offlineCapable())return null;
    await offlineOp;
    try{
      const row=await withOfflineDB('readonly',async os=>({key:await idbReq(os.get('hmacKey')),snap:await idbReq(os.get('snapshot'))}));
      if(!row?.key||row.key.extractable!==false||!row?.snap?.payload||!(row.snap.sig instanceof Uint8Array))return null;
      const payload=row.snap.payload;
      if(!validIdentity(payload)||payload.type==='blacklist'||!Number.isFinite(payload.expiresAt)||now()>=payload.expiresAt)return null;
      const ok=await crypto.subtle.verify('HMAC',row.key,row.snap.sig,enc.encode(JSON.stringify(payload)));
      return ok?payload:null;
    }catch{return null;}
  }
  async function hasOfflineSnapshot(){return !!(await readVerifiedOfflineSnapshot());}
  async function unlockOffline(){
    const payload=await readVerifiedOfflineSnapshot();
    if(!payload)throw failure('OFFLINE_UNAVAILABLE');
    const old=identity;
    identity={id:payload.id,type:payload.type,...(payload.name!==null?{name:payload.name}:{}),...(payload.memberName!==null?{memberName:payload.memberName}:{}),...(payload.memberLevel!==null?{memberLevel:payload.memberLevel}:{})};
    phase='offline-unlocked';problem=null;
    if(old&&(old.id!==identity.id||old.type!==identity.type))onChange(old,identity);
    publish();
    return identity;
  }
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
  function remember(next){
    try{if(next&&next.type!=='blacklist'){const value=JSON.stringify({id:next.id,type:next.type});if(storage?.getItem(identityRecordKey)!==value)storage?.setItem(identityRecordKey,value);}else storage?.removeItem(identityRecordKey);}catch{/* storage may be disabled; cookies remain authoritative */}
  }
  function update(next,{persist=true,verified=true,saveOffline=true}={}){
    const old=identity;identity=next;if(verified){phase='verified';problem=null;}
    if(persist)remember(next);
    if(verified){if(saveOffline&&next&&next.type!=='blacklist')void saveOfflineSnapshot(next);else void clearOfflineSnapshot();}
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
  async function resolve({refreshOnly=false}={},version,wasOffline=false){
    let pendingWrite=false,waitingLock=false;
    try{
      const existing=await initialRead();if(version!==epoch)return;
      if(existing&&(existing.type!=='visitor'||refreshOnly)){update(existing);return;}
      if(existing){pendingWrite=true;await touch(version);return;}
      // Only an authoritative null invalidates local identity; network errors never create a guest.
      if(identity?.type==='blacklist'){remember(null);void clearOfflineSnapshot();setPhase('unavailable',failure('INVALID_IDENTITY'));return;}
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
        if(wasOffline&&identity&&['AUTH_NETWORK','AUTH_TIMEOUT','SERVICE_UNAVAILABLE','AUTH_HTTP_502','AUTH_HTTP_503','AUTH_HTTP_504'].includes(e?.code)){
          setPhase('offline-unlocked',typeof e?.code==='string'?e:failure('AUTH_NETWORK'));return;
        }
        setPhase('unavailable',typeof e?.code==='string'?e:failure('AUTH_LOCK'));
      }
    }
  }
  function ensure(options={}){
    if(!enabled)return Promise.resolve();
    if(inflight)return inflight;
    // Give the shared promise its identity before publishing callbacks.
    const version=epoch,wasOffline=phase==='offline-unlocked'&&!!options.refreshOnly;
    const shared=Promise.resolve().then(()=>{if(version!==epoch)return;if(!wasOffline)setPhase('checking');return resolve(options,version,wasOffline);}).finally(()=>{if(inflight===shared)inflight=null;});
    inflight=shared;return shared;
  }
  async function performLogout(version,previousId){
    try{
      const result=await request('logout');
      if(!validIdentity(result?.identity))throw failure('AUTH_INVALID_RESPONSE');
      if(version===epoch)update(result.identity,{saveOffline:false});
    }catch(e){
      try{const recovered=await readSession();if(version===epoch&&recovered&&recovered.id!==previousId){update(recovered,{saveOffline:false});return;}}catch{}
      if(version===epoch){remember(null);void clearOfflineSnapshot();setPhase('unavailable',e);}throw e;
    }
  }
  function logout(){
    const previous=inflight,previousId=identity?.id,version=++epoch;
    void clearOfflineSnapshot();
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
    const previous=inflight;++epoch;setPhase('checking');update(null,{persist:false,verified:false});
    void Promise.resolve(previous).catch(()=>{}).then(()=>ensure({refreshOnly:true}));
  }
  if(enabled)events?.addEventListener?.('storage',changed);

  return {ensure,request,snapshot,state,hasOfflineSnapshot,unlockOffline,markError:e=>setPhase('unavailable',typeof e?.code==='string'?e:failure('AUTH_UNAVAILABLE')),logout,dispose:()=>events?.removeEventListener?.('storage',changed)};
}
