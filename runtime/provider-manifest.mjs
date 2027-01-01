import {edgeAdmissionLeaseMs,createAdmission} from '../contracts/admission.mjs';
// Provider registration, actual observation, and desired enablement are distinct.
// Fixed capability keys bound memory; no input, URL, secret or response payload
// enters telemetry. Counts are from this runtime only; Worker restarts reset them.
export function createProviderManifest({google,passwordConfigured,neonConfigured,edge=false,additional=[],now=Date.now,audit=()=>{},freshMs=()=>60000,admission=()=>({maxActive:16,maxFailures:3,cooldownMs:15000})}){
 const rows=[
  {id:'google',capability:'google.oauth',configured:!!google,kind:'identity',probe:true},
  {id:'cloudflare',capability:'password.verify',configured:!!passwordConfigured,kind:'identity',probe:false},
  {id:'cloudflare',capability:'edge.runtime',configured:edge,kind:'execution',probe:false},
  {id:'neon',capability:'database.identity',configured:!!neonConfigured,kind:'database',probe:true},
  {id:'github',capability:'deployment',configured:null,kind:'deployment',probe:false}
 ].concat(additional);
 const key=(capability,id)=>capability+'|'+id;
 const byCapability=new Map(),byKey=new Map();
 if(rows.length>64)throw Error('Provider registration limit exceeded');
 for(const row of rows){
  if(!/^[a-z][a-z0-9-]{0,31}$/.test(row.id)||!/^[a-z][a-z0-9.-]{0,79}$/.test(row.capability)||!['identity','execution','database','deployment'].includes(row.kind)||![true,false,null].includes(row.configured)||typeof row.probe!=='boolean'||byKey.has(key(row.capability,row.id)))throw Error('Invalid provider registration');
  const safe=Object.freeze({id:row.id,capability:row.capability,configured:row.configured,kind:row.kind,probe:row.probe});
  byKey.set(key(row.capability,row.id),safe);const list=byCapability.get(row.capability)??[];list.push(safe);byCapability.set(row.capability,list);
 }
 const registered=[...byKey.values()];
 const permits=createAdmission({now,leaseMs:edge?edgeAdmissionLeaseMs:0});
 const states=new Map(registered.map(r=>[key(r.capability,r.id),{active:0,requests:0,failed:0,cancelled:0,durationMs:0,last:null,lastHealthy:null,streak:0,until:0,recovering:false}]));
 const capacity=2048,samples=new Array(capacity);let cursor=0,length=0;
 function observe(capability,work,ctx={},classifyValue=()=>'ok',providerId){
  const candidates=byCapability.get(capability)??[],row=providerId?byKey.get(key(capability,providerId)):candidates.length===1?candidates[0]:undefined,state=row&&states.get(key(capability,row.id));
  if(!state)throw Error('Unregistered provider capability');
  const limited=capability.endsWith('.oauth'),policy=admission(),recovering=limited&&state.until>0,k=key(capability,row.id);
  if(state.recovering&&!state.recovering.live())state.recovering=false;
  if(limited&&(state.until>now()||state.recovering||recovering&&permits.active(k)>0))throw Object.assign(Error('Supplier circuit open or recovering.'),{code:'BACKPRESSURE',admissionCause:'SUPPLIER_CIRCUIT'});
  const permit=permits.acquire(k,limited?policy.maxActive:Infinity,{deadlineAt:ctx.deadlineAt});
  if(!permit)throw Object.assign(Error('Supplier saturated.'),{code:'BACKPRESSURE',admissionCause:'SUPPLIER_LIMIT'});
  if(recovering)state.recovering=permit;
  const start=now();
  const finish=(outcome,error)=>{
   const ts=now(),durationMs=Math.max(0,ts-start);
   if(!permit.release())return;state.requests++;state.durationMs+=durationMs;state.last=ts;
   if(outcome==='failed')state.failed++;if(outcome==='cancelled')state.cancelled++;
   // Rejected credentials or validation errors are not provider outages.
   if(outcome==='ok'&&(recovering||!state.until)){state.lastHealthy={at:ts,health:'healthy'};state.streak=0;state.until=0;}
   else if(outcome==='failed'){state.lastHealthy={at:ts,health:'unhealthy'};if(limited&&(++state.streak>=policy.maxFailures||state.until>0))state.until=ts+policy.cooldownMs;}
   if(recovering&&state.recovering===permit)state.recovering=false;
   samples[cursor]={key:key(capability,row.id),ts,durationMs,outcome};cursor=(cursor+1)%capacity;length=Math.min(length+1,capacity);
   const event={event:'provider.operation',providerId:row.id,provider:row.id,capability,traceId:ctx.traceId,principalId:ctx.actor?.id,principalType:ctx.actor?.role,outcome,durationMs,...(error?.code?{code:error.code,cause:error.admissionCause}: {})};
   try{audit(event);}catch{}
   try{ctx.recordObservation?.(event);}catch{}
  };
  const classify=e=>ctx.signal?.aborted||e?.code==='CANCELLED'?'cancelled':['INVALID_REQUEST','INVALID_VALUE','INVALID_IDENTITY','INVALID_CREDENTIALS','PERMISSION_DENIED','REVISION_CONFLICT','BACKPRESSURE','UNKNOWN_TASK','STALE_RESET_PLAN','UNKNOWN_RESET_JOB'].includes(e?.code)?'rejected':'failed';
  return Promise.resolve().then(work).then(value=>{let outcome;try{outcome=classifyValue(value);}catch(error){finish('failed',error);throw error;}finish(outcome);return value;},error=>{finish(classify(error),error);throw error;});
 }
 function readSamples(){return Array.from({length},(_,i)=>samples[(cursor-length+i+capacity)%capacity]);}
 function metrics(minutes=60){
  const since=now()-minutes*60000,window=readSamples().filter(s=>s.ts>=since);
  const grouped=new Map(registered.map(row=>[key(row.capability,row.id),[]]));
  for(const sample of window)grouped.get(sample.key).push(sample);
  const percentile=(values,p)=>values.length?values[Math.max(0,Math.ceil(values.length*p)-1)]:null;
  return {source:'current-runtime-bounded-samples',minutes,sampleLimit:capacity,oldestSampleAt:window[0]?.ts??null,truncated:length===capacity&&samples[cursor]?.ts>=since,items:registered.map(row=>{
   const list=grouped.get(key(row.capability,row.id)),values=list.map(s=>s.durationMs).sort((a,b)=>a-b),failed=list.filter(s=>s.outcome==='failed').length;
   return {id:row.id,capability:row.capability,count:list.length||null,failed:list.length?failed:null,cancelled:list.length?list.filter(s=>s.outcome==='cancelled').length:null,meanLatencyMs:values.length?values.reduce((a,b)=>a+b,0)/values.length:null,p50Ms:percentile(values,.5),p95Ms:percentile(values,.95),p99Ms:percentile(values,.99),errorRate:values.length?100*failed/values.length:null};
  })};
 }
 function list(){
  return registered.map(row=>{const k=key(row.capability,row.id),s=states.get(k);if(s.recovering&&!s.recovering.live())s.recovering=false;const health=s.lastHealthy&&now()-s.lastHealthy.at<=freshMs()?s.lastHealthy.health:'unknown';
   return {...row,health,circuit:s.recovering?'half-open':s.until>now()?'open':s.until>0?'recovery-ready':'closed',observedAt:s.lastHealthy?.at??null,metrics:s.requests?{source:'current-runtime',requests:s.requests,failures:s.failed,cancelled:s.cancelled,active:permits.active(k),meanLatencyMs:s.durationMs/s.requests}:null};
  });
 }
 return {list,metrics,observe};
}
