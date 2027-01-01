import {createHash} from 'node:crypto';
import {edgeAdmissionLeaseMs,createAdmission,reservedAdmission} from '../../contracts/admission.mjs';
export const shardOf=(namespace,key)=>createHash('sha256').update(JSON.stringify([namespace,key])).digest()[0];
export const defaults=Object.freeze({maxActive:8,globalMaxActive:1024,healthMaxAge:60000,breakerMs:30000,maxFailures:3,weights:[35,35,20,10]});
export function createRouting({now=Date.now,config=defaults,edge=false}={}){
  let settings=structuredClone({...defaults,...config});
  const states=new Map(),samples=new Array(2000);let sampleCount=0,sampleCursor=0;
  const admission=createAdmission({now,leaseMs:edge?edgeAdmissionLeaseMs:0,onExpire:id=>{const s=states.get(id);if(s)s.expired=(s.expired??0)+1;}});
  const state=id=>{if(!states.has(id))states.set(id,{active:0,requests:0,failures:0,streak:0,latency:null,health:'unknown',checked:null,until:0,usedBytes:null,capacityBytes:null,replicationLagMs:null,transferInBytes:null,transferOutBytes:null,connectionCount:null});const s=states.get(id);s.active=admission.active(id);return s;};
  function eligible(node,{write=false}={}){const s=state(node.id);return (!write||s.capacityBytes===null||s.usedBytes===null||s.usedBytes<s.capacityBytes)&& node.status==='online'&&s.active<settings.maxActive&&s.until<=now()&&s.health==='healthy'&&s.checked!==null&&now()-s.checked<=settings.healthMaxAge;}
  function choose(nodes,options={}){
    let best=null,score=Infinity;
    for(const n of nodes){if(!eligible(n,options))continue;const s=state(n.id),values=[s.capacityBytes>0&&s.usedBytes!==null?Math.min(1,s.usedBytes/s.capacityBytes):null,s.active/settings.maxActive,s.latency===null?null:Math.min(1,s.latency/1000),s.requests?s.failures/s.requests:null];
      let total=0,weight=0;values.forEach((v,i)=>{if(v!==null){total+=v*settings.weights[i];weight+=settings.weights[i];}});
      const next=weight?total/weight:0;if(next<score||(next===score&&((n.assigned??0)<(best?.assigned??0)||(n.assigned??0)===(best?.assigned??0)&&n.id<best?.id))){best=n;score=next;}
    }return best;
  }
  function health(id,observation){const s=state(id);s.checked=now();s.health=observation?'healthy':'unhealthy';if(observation){for(const key of ['usedBytes','capacityBytes','replicationLagMs','transferInBytes','transferOutBytes','connectionCount'])s[key]=Number.isFinite(observation[key])&&observation[key]>=0?observation[key]:null;s.streak=0;s.until=0;}}
  async function run(node,work,{neutral=()=>false,neutralError=()=>false,ctx={},limit=Infinity}={}){const s=state(node.id),start=now();
    const permit=admission.acquire(node.id,limit,{critical:ctx.admissionLane==='identity',reserve:edge?reservedAdmission(limit):0,deadlineAt:ctx.deadlineAt});
    if(!permit)throw Object.assign(Error('Identity node admission saturated.'),{code:'BACKPRESSURE',admissionCause:'IDENTITY_NODE_LIMIT'});
    let ok=false,skip=false;try{const result=await work();if(!permit.live())throw Object.assign(Error('Database operation outlived admission; reconcile outcome.'),{code:'OUTCOME_UNKNOWN',admissionCause:'IDENTITY_LEASE_EXPIRED'});ok=true;skip=neutral(result);return result;}catch(error){skip=neutralError(error);throw error;}finally{
      const live=permit.release();if(live){s.requests++;const latency=Math.max(0,now()-start);s.latency=s.latency===null?latency:s.latency*.8+latency*.2;
      if(!skip){if(ok)s.streak=0;else{s.failures++;if(++s.streak>=settings.maxFailures||s.until>0)s.until=now()+settings.breakerMs;}}
      samples[sampleCursor]={time:now(),node:node.id,cluster:node.cluster,latency,ok};sampleCursor=(sampleCursor+1)%samples.length;sampleCount=Math.min(samples.length,sampleCount+1);}
    }
  }
  return {state:id=>({...state(id)}),eligible,choose,health,run,recovered:id=>{const s=state(id);s.streak=0;s.until=0;},config:()=>structuredClone(settings),configure(next){settings=structuredClone({...defaults,...next});},samples:()=>Array.from({length:sampleCount},(_,i)=>samples[(sampleCursor-sampleCount+i+samples.length)%samples.length]),resetMetrics(){samples.fill(undefined);sampleCursor=sampleCount=0;for(const s of states.values()){s.requests=0;s.failures=0;s.latency=null;}},resetHealth(){for(const s of states.values()){s.health='unknown';s.checked=null;s.streak=0;s.until=0;}},forget:id=>states.delete(id)};
}
