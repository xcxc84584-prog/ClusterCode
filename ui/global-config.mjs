import {runtimePolicyDefaults as defaults} from '../contracts/public/iam-policy.mjs';

// Public UI policy only. A disconnected browser retains its last safe value;
// no credentials or administrative data are cached. Reconcile on reconnect.
export function createPublicConfig({enabled=false,fetcher=globalThis.fetch}={}){
  const bounds=[
    ['localFlushMs',0,1000],
    ['localSnapshotEvery',2,512],
    ['localStorageWarningPercent',50,95],
    ['localRoomCacheLimit',1,32],
    ['chatWindowSize',5,200],
    ['storageOutboxMaxRetries',1,32],
    ['storageOutboxBaseMs',100,30000],
    ['localCacheWarningMB',16,4096],
    ['storagePointerPlanSeconds',60,1800],
    ['storageSyncMaxParallelVPs',1,32],
    ['storageForceMaxFiles',1,4096]
  ];
  let current={
    revision:-1,
    uiProgressDelayMs:defaults.uiProgressDelayMs,
    localFlushMs:defaults.localFlushMs,
    localSnapshotEvery:defaults.localSnapshotEvery,
    localStorageWarningPercent:defaults.localStorageWarningPercent,
    localRoomCacheLimit:defaults.localRoomCacheLimit,
    chatWindowSize:defaults.chatWindowSize,
    storageOutboxMaxRetries:defaults.storageOutboxMaxRetries,
    storageOutboxBaseMs:defaults.storageOutboxBaseMs,
    localCacheWarningMB:defaults.localCacheWarningMB,
    storagePointerPlanSeconds:defaults.storagePointerPlanSeconds,
    storageSyncMaxParallelVPs:defaults.storageSyncMaxParallelVPs,
    storageForceMaxFiles:defaults.storageForceMaxFiles
  };
  let inflight,interval;
  async function refresh(){
    if(!enabled)return current;
    if(inflight)return inflight;
    inflight=(async()=>{
      try{
        const res=await fetcher('/api/auth/config',{
          cache:'no-store',
          credentials:'same-origin',
          signal:AbortSignal.timeout(defaults.identityQueryTimeoutMs)
        });
        if(!res.ok)return current;
        const next=await res.json();
        if(
          Number.isSafeInteger(next.revision)&&
          next.revision>=current.revision&&
          Number.isInteger(next.uiProgressDelayMs)&&
          next.uiProgressDelayMs>=100&&
          next.uiProgressDelayMs<=750
        ){
          const updated={...current,revision:next.revision,uiProgressDelayMs:next.uiProgressDelayMs};
          for(const [key,min,max] of bounds){
            if(Number.isInteger(next[key])&&next[key]>=min&&next[key]<=max)updated[key]=next[key];
          }
          current=updated;
        }
      }catch{}
      return current;
    })().finally(()=>{inflight=null;});
    return inflight;
  }
  function start(){
    if(!enabled||interval)return;
    void refresh();
    interval=setInterval(()=>{if(!globalThis.document?.hidden)void refresh();},15000);
    globalThis.addEventListener?.('online',refresh);
    globalThis.addEventListener?.('focus',refresh);
  }
  function dispose(){
    clearInterval(interval);
    interval=undefined;
    globalThis.removeEventListener?.('online',refresh);
    globalThis.removeEventListener?.('focus',refresh);
  }
  return {start,dispose,refresh,snapshot:()=>({...current})};
}
