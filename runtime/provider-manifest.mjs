// Provider registration, actual observation, and desired enablement are distinct.
// Fixed capability keys bound memory; no input, URL, secret or response payload
// enters telemetry. Counts are from this runtime only; Worker restarts reset them.
export function createProviderManifest({google,passwordConfigured,neonConfigured,edge=false,now=Date.now,audit=()=>{},freshMs=()=>60000}){
 const rows=[
  {id:'google',capability:'google.oauth',configured:!!google,kind:'identity',probe:true},
  {id:'cloudflare',capability:'password.verify',configured:!!passwordConfigured,kind:'identity',probe:false},
  {id:'cloudflare',capability:'edge.runtime',configured:edge,kind:'execution',probe:false},
  {id:'neon',capability:'database.identity',configured:!!neonConfigured,kind:'database',probe:true},
  {id:'github',capability:'deployment',configured:null,kind:'deployment',probe:false}
 ];
 const byCapability=new Map(rows.map(row=>[row.capability,row]));
 const states=new Map(rows.map(r=>[r.capability,{active:0,requests:0,failed:0,cancelled:0,durationMs:0,last:null,lastHealthy:null}]));
 const capacity=2048,samples=new Array(capacity);let cursor=0,length=0;
 function observe(capability,work,ctx={}){
  const state=states.get(capability),row=byCapability.get(capability);
  if(!state)throw Error('Unregistered provider capability');
  const start=now();state.active++;
  const finish=(outcome,error)=>{
   const ts=now(),durationMs=Math.max(0,ts-start);
   state.active--;state.requests++;state.durationMs+=durationMs;state.last=ts;
   if(outcome==='failed')state.failed++;if(outcome==='cancelled')state.cancelled++;
   // Rejected credentials or validation errors are not provider outages.
   if(outcome==='ok')state.lastHealthy={at:ts,health:'healthy'};
   else if(outcome==='failed')state.lastHealthy={at:ts,health:'unhealthy'};
   samples[cursor]={capability,ts,durationMs,outcome};cursor=(cursor+1)%capacity;length=Math.min(length+1,capacity);
   try{audit({event:'provider.operation',providerId:row.id,provider:row.id,capability,traceId:ctx.traceId,principalId:ctx.actor?.id,principalType:ctx.actor?.role,outcome,durationMs,...(error?.code?{code:error.code}: {})});}catch{}
  };
  const classify=e=>ctx.signal?.aborted||e?.code==='CANCELLED'?'cancelled':['INVALID_REQUEST','INVALID_VALUE','INVALID_IDENTITY','INVALID_CREDENTIALS','PERMISSION_DENIED','REVISION_CONFLICT','BACKPRESSURE','UNKNOWN_TASK','STALE_RESET_PLAN','UNKNOWN_RESET_JOB'].includes(e?.code)?'rejected':'failed';
  return Promise.resolve().then(work).then(value=>{finish('ok');return value;},error=>{finish(classify(error),error);throw error;});
 }
 function readSamples(){return Array.from({length},(_,i)=>samples[(cursor-length+i+capacity)%capacity]);}
 function metrics(minutes=60){
  const since=now()-minutes*60000,window=readSamples().filter(s=>s.ts>=since);
  const grouped=new Map(rows.map(row=>[row.capability,[]]));
  for(const sample of window)grouped.get(sample.capability).push(sample);
  const percentile=(values,p)=>values.length?values[Math.max(0,Math.ceil(values.length*p)-1)]:null;
  return {source:'current-runtime-bounded-samples',minutes,sampleLimit:capacity,oldestSampleAt:window[0]?.ts??null,truncated:length===capacity&&samples[cursor]?.ts>=since,items:rows.map(row=>{
   const list=grouped.get(row.capability),values=list.map(s=>s.durationMs).sort((a,b)=>a-b),failed=list.filter(s=>s.outcome==='failed').length;
   return {id:row.id,capability:row.capability,count:list.length||null,failed:list.length?failed:null,cancelled:list.length?list.filter(s=>s.outcome==='cancelled').length:null,meanLatencyMs:values.length?values.reduce((a,b)=>a+b,0)/values.length:null,p50Ms:percentile(values,.5),p95Ms:percentile(values,.95),p99Ms:percentile(values,.99),errorRate:values.length?100*failed/values.length:null};
  })};
 }
 function list(){
  return rows.map(row=>{const s=states.get(row.capability),health=s.lastHealthy&&now()-s.lastHealthy.at<=freshMs()?s.lastHealthy.health:'unknown';
   return {...row,health,observedAt:s.lastHealthy?.at??null,metrics:s.requests?{source:'current-runtime',requests:s.requests,failures:s.failed,cancelled:s.cancelled,active:s.active,meanLatencyMs:s.durationMs/s.requests}:null};
  });
 }
 return {list,metrics,observe};
}
