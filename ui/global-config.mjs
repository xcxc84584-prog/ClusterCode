import {runtimePolicyDefaults as defaults} from '../contracts/public/iam-policy.mjs';
// Public UI policy only. A disconnected browser retains its last safe value;
// no credentials or administrative data are cached. Reconcile on reconnect.
export function createPublicConfig({enabled=false,fetcher=globalThis.fetch}={}){
 let current={revision:-1,uiProgressDelayMs:defaults.uiProgressDelayMs,localFlushMs:defaults.localFlushMs,localSnapshotEvery:defaults.localSnapshotEvery,localStorageWarningPercent:defaults.localStorageWarningPercent,localRoomCacheLimit:defaults.localRoomCacheLimit},inflight,interval;
 async function refresh(){
  if(!enabled)return current;if(inflight)return inflight;
  inflight=(async()=>{try{const res=await fetcher('/api/auth/config',{cache:'no-store',credentials:'same-origin',signal:AbortSignal.timeout(defaults.identityQueryTimeoutMs)});
   if(!res.ok)return current;const next=await res.json();
   if(Number.isSafeInteger(next.revision)&&next.revision>=current.revision&&Number.isInteger(next.uiProgressDelayMs)&&next.uiProgressDelayMs>=100&&next.uiProgressDelayMs<=750){current={...current,revision:next.revision,uiProgressDelayMs:next.uiProgressDelayMs};for(const [key,min,max] of [['localFlushMs',0,1000],['localSnapshotEvery',2,512],['localStorageWarningPercent',50,95],['localRoomCacheLimit',1,32]])if(Number.isInteger(next[key])&&next[key]>=min&&next[key]<=max)current[key]=next[key];}
  }catch{}return current;})().finally(()=>{inflight=null;});return inflight;
 }
 function start(){
  if(!enabled||interval)return;void refresh();
  interval=setInterval(()=>{if(!globalThis.document?.hidden)void refresh();},15000);
  globalThis.addEventListener?.('online',refresh);globalThis.addEventListener?.('focus',refresh);
 }
 function dispose(){clearInterval(interval);interval=undefined;globalThis.removeEventListener?.('online',refresh);globalThis.removeEventListener?.('focus',refresh);}
 return {start,dispose,refresh,snapshot:()=>({...current})};
}
