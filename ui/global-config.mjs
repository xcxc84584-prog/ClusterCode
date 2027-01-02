import {runtimePolicyDefaults as defaults,publicRuntimePolicyFields} from '../contracts/public/iam-policy.mjs';
// Public UI policy only. A disconnected browser retains its last safe value;
// no credentials or administrative data are cached. Reconcile on reconnect.
const base=()=>Object.fromEntries([['revision',-1],...publicRuntimePolicyFields.map(f=>[f.key,f.value])]);
export function createPublicConfig({enabled=false,fetcher=globalThis.fetch}={}){
 let current=base(),inflight,interval,lastSyncAt=null,pollMs=defaults.localConfigPollMs;
 function reschedule(){
  if(!enabled||!interval)return;
  if(pollMs===current.localConfigPollMs)return;
  clearInterval(interval);pollMs=current.localConfigPollMs;
  interval=setInterval(()=>{if(!globalThis.document?.hidden)void refresh();},pollMs);
 }
 async function refresh(){
  if(!enabled)return current;if(inflight)return inflight;
  inflight=(async()=>{try{const res=await fetcher('/api/auth/config',{cache:'no-store',credentials:'same-origin',signal:AbortSignal.timeout(defaults.identityQueryTimeoutMs)});
   if(!res.ok)return current;const next=await res.json();
   if(Number.isSafeInteger(next.revision)&&next.revision>=current.revision){
    const merged={...current,revision:next.revision};
    for(const f of publicRuntimePolicyFields){
     if(Number.isInteger(next[f.key])&&next[f.key]>=f.min&&next[f.key]<=f.max)merged[f.key]=next[f.key];
    }
    current=merged;lastSyncAt=Date.now();reschedule();
   }
  }catch{}return current;})().finally(()=>{inflight=null;});return inflight;
 }
 function start(){
  if(!enabled||interval)return;void refresh();
  pollMs=current.localConfigPollMs;
  interval=setInterval(()=>{if(!globalThis.document?.hidden)void refresh();},pollMs);
  globalThis.addEventListener?.('online',refresh);globalThis.addEventListener?.('focus',refresh);
 }
 function dispose(){clearInterval(interval);interval=undefined;globalThis.removeEventListener?.('online',refresh);globalThis.removeEventListener?.('focus',refresh);}
 return {start,dispose,refresh,snapshot:()=>({...current}),status:()=>({revision:current.revision,lastSyncAt,pollMs:current.localConfigPollMs,syncMode:'eventual-poll-on-focus-online'})};
}
