import {runtimePolicyDefaults as defaults} from '../contracts/public/iam-policy.mjs';
import {createCommandRegistry} from '../contracts/public/command-parser.mjs';
import {createAuthClient} from './auth-client.mjs';
// Browser credentials remain HttpOnly; delegated credentials are confined to memory.
// No localStorage, raw request logging, or token-bearing URLs.
export function createDiagnosisClient({fetcher=globalThis.fetch}={}){
 const browser=createAuthClient({enabled:true,fetcher});
 let mode='user',token=null,catalog=createCommandRegistry(),initial,generation=0;
 async function request(path,body={},signal,override={}){
  const m=override.mode??mode,t=override.token??token;const deadline=AbortSignal.timeout(defaults.diagnosisTimeoutMs+defaults.auditCompletionTimeoutMs),bounded=signal?AbortSignal.any([signal,deadline]):deadline;
  const res=await fetcher('/api/diagnosis/'+path,{method:'POST',credentials:'same-origin',cache:'no-store',signal:bounded,headers:{'Content-Type':'application/json',...(m==='admin'?{'X-CC-Diagnosis-Mode':'admin'}:{}),...(m==='agent'&&t?{Authorization:'Bearer '+t}:{})},body:JSON.stringify(body)});
  const data=await res.json();if(!res.ok){const trace=res.headers.get('x-cc-trace-id'),message=data.message??'Diagnosis unavailable.';throw Object.assign(Error(data.code==='OUTCOME_UNKNOWN'&&trace?message+' · Trace '+trace:message),{code:data.code??'SERVICE_UNAVAILABLE'});}return data;
 }
 function install(data){const next=createCommandRegistry();for(const d of data.commands??[])next.register({...d,run:()=>{}});catalog=next;}
 const ready=()=>{if(initial)return initial;const version=generation;const loading=(async()=>{await browser.ensure();const data=await request('catalog');if(version===generation)install(data);})().catch(e=>{if(version===generation)initial=null;throw e;});initial=loading;return loading;};
 async function switchMode(next,nextToken,signal){
  const version=++generation,overrides={mode:next,token:nextToken};
  const session=await request('session',{},signal,overrides),commands=Array.isArray(session.commands)?session:await request('catalog',{},signal,overrides);
  if(version!==generation)throw Object.assign(Error('Identity changed'),{code:'CANCELLED'});mode=next;token=nextToken;install(commands);initial=Promise.resolve();return {mode,identity:session.result};
 }
 return {
  remote:true,ready,mode:()=>mode,
  async localScope({readOnly=false}={}){if(mode!=='user')throw Error('User identity required');if(globalThis.navigator?.onLine!==false||!browser.snapshot().identity)await browser.ensure({refreshOnly:true});const identity=browser.snapshot().identity??(readOnly?browser.localReadIdentity():null);if(!identity||identity.type==='blacklist'){const code=browser.state().code??'INVALID_IDENTITY';throw Object.assign(Error(code),{code,trace:browser.state().trace});}return identity.id;},
  localCloudAllowed(owner){const identity=browser.snapshot().identity;return identity?.id===owner&&['user','member'].includes(identity.type);},
  complete(line){return catalog.complete(line);},
  login:async(password,{signal}={})=>{
   const version=++generation;await request('admin',{password},signal,{mode:'user'});if(version!==generation)throw Object.assign(Error('Identity changed'),{code:'CANCELLED'});return switchMode('admin',null,signal);
  },
  agent:async(value,{signal}={})=>switchMode('agent',value,signal),
  logout:async({signal}={})=>{const version=++generation;await request('logout',{},signal,{mode:'user'});if(version!==generation)throw Object.assign(Error('Identity changed'),{code:'CANCELLED'});token=null;mode='user';catalog=createCommandRegistry();await browser.ensure();if(version!==generation)throw Object.assign(Error('Identity changed'),{code:'CANCELLED'});return switchMode('user',null,signal);},
  async query({dataset,x,y,range},{signal}={}){
   if(dataset==='provider-observation'&&x==='provider.observation.capability'){
    const metric={count:'count',failed:'failed',meanlatencyms:'meanLatencyMs',p95ms:'p95Ms',errorrate:'errorRate'}[y.split('.').at(-1)];
    const minutes={'5m':5,'15m':15,'1h':60,'24h':1440,'7d':10080,'30d':43200}[range];
    if(!metric||!minutes)throw Error('Invalid observation metric');
    const result=await this.executeLine('supplier observations query -Minutes '+minutes,{signal});
    return {points:result.items.map(r=>({x:r.capability,y:r[metric]}))};
   }
   if(dataset!=='provider-audit'||x!=='provider.audit.id'||!['provider.audit.count','provider.audit.failed'].includes(y))throw Object.assign(Error('Data capability unavailable'),{code:'CAPABILITY_UNAVAILABLE'});
   const minutes={'5m':5,'15m':15,'1h':60,'24h':1440,'7d':10080,'30d':43200}[range];if(!minutes)throw Error('Invalid range');
   const result=await this.executeLine('supplier metrics query -Minutes '+minutes,{signal});
   return {points:result.items.map(r=>({x:r.id,y:y==='provider.audit.count'?r.count:r.failed}))};
  },
  async executeLine(line,{signal}={}){await ready();return (await request('execute',{line},signal)).result;},
  async execute({path,args},{signal}={}){const quote=s=>'"'+String(s).replaceAll('`','``').replaceAll('"','`"')+'"';const line=path+Object.entries(args??{}).map(([k,v])=>' -'+k+(v===true?'':' '+quote(Array.isArray(v)?v.join(','):v))).join('');return this.executeLine(line,{signal});}
 };
}
