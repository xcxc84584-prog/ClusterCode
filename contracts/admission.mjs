// Runtime-local logical admission. Edge invocations can be terminated without
// executing finally. Expiration retires only the accounting token, NOT a DB
// transaction or a durable job; unknown writes still require reconciliation.
// A fixed edge accounting horizon protects a reused isolate even if a
// fetch/cron continuation is destroyed. This is not a DB transaction TTL.
export const edgeAdmissionLeaseMs=120000;
export const edgeMaintenanceBatch=8;
export const admissionUntil=(now,leaseMs,deadlineAt)=>leaseMs?Math.min(now()+leaseMs,Number.isFinite(deadlineAt)?deadlineAt+leaseMs/4:Infinity):Infinity;
export function createAdmission({now=Date.now,leaseMs=0,onExpire=()=>{}}={}){
  const groups=new Map();let earliest=Infinity;
  function remove(key,token,expired=false){
    const group=groups.get(key);
    if(!group?.tokens.delete(token))return false;
    if(!token.critical)group.normal--;
    if(!group.tokens.size)groups.delete(key);
    if(expired){try{onExpire(key);}catch{}}
    return true;
  }
  function sweep(){
    const time=now();if(time<earliest)return;
    earliest=Infinity;
    for(const [key,g] of groups)for(const token of g.tokens){
      if(token.until<=time)remove(key,token,true);
      else earliest=Math.min(earliest,token.until);
    }
  }
  function active(key){sweep();return groups.get(key)?.tokens.size??0;}
  function acquire(key,limit=Infinity,{critical=false,reserve=0,deadlineAt}={}){
    sweep();
    let g=groups.get(key);
    if((g?.tokens.size??0)>=limit||!critical&&(g?.normal??0)>=Math.max(1,limit-reserve))return null;
    if(!g){g={tokens:new Set(),normal:0};groups.set(key,g);}
    const until=admissionUntil(now,leaseMs,deadlineAt);
    const token={until,critical};
    g.tokens.add(token);if(!critical)g.normal++;
    earliest=Math.min(earliest,until);
    return {until,live:()=>{sweep();return groups.get(key)?.tokens.has(token)??false;},release:()=>{sweep();return remove(key,token);}};
  }
  return {acquire,active};
}
export const reservedAdmission=limit=>Number.isFinite(limit)&&limit>1?Math.max(1,Math.floor(limit/4)):0;
