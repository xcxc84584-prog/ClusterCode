import {createHash} from 'node:crypto';
export const shardOf=(namespace,key)=>createHash('sha256').update(JSON.stringify([namespace,key])).digest()[0];
export const defaults=Object.freeze({maxActive:8,healthMaxAge:60000,breakerMs:30000,maxFailures:3,weights:[35,35,20,10]});
export function createRouting({now=Date.now,config=defaults}={}){
  let settings=structuredClone(config);
  const states=new Map(),samples=[];
  const state=id=>{if(!states.has(id))states.set(id,{active:0,requests:0,failures:0,streak:0,latency:null,health:'unknown',checked:null,until:0,usedBytes:null,capacityBytes:null});return states.get(id);};
  function eligible(node){const s=state(node.id);return node.status==='online'&&s.active<settings.maxActive&&s.until<=now()&&s.health==='healthy'&&s.checked!==null&&now()-s.checked<=settings.healthMaxAge;}
  function choose(nodes){
    let best=null,score=Infinity;
    for(const n of nodes){if(!eligible(n))continue;const s=state(n.id),values=[s.capacityBytes>0&&s.usedBytes!==null?Math.min(1,s.usedBytes/s.capacityBytes):null,s.active/settings.maxActive,s.latency===null?null:Math.min(1,s.latency/1000),s.requests?s.failures/s.requests:null];
      let total=0,weight=0;values.forEach((v,i)=>{if(v!==null){total+=v*settings.weights[i];weight+=settings.weights[i];}});
      const next=weight?total/weight:0;if(next<score||(next===score&&((n.assigned??0)<(best?.assigned??0)||(n.assigned??0)===(best?.assigned??0)&&n.id<best?.id))){best=n;score=next;}
    }return best;
  }
  function health(id,observation){const s=state(id);s.checked=now();s.health=observation?'healthy':'unhealthy';if(observation){s.usedBytes=Number.isFinite(observation.usedBytes)?observation.usedBytes:null;s.capacityBytes=Number.isFinite(observation.capacityBytes)?observation.capacityBytes:null;s.streak=0;s.until=0;}}
  async function run(node,work){const s=state(node.id),start=now();s.active++;
    let ok=false;try{const result=await work();ok=true;return result;}finally{
      s.active--;s.requests++;const latency=Math.max(0,now()-start);s.latency=s.latency===null?latency:s.latency*.8+latency*.2;
      if(ok)s.streak=0;else{s.failures++;if(++s.streak>=settings.maxFailures)s.until=now()+settings.breakerMs;}
      samples.push({time:now(),node:node.id,cluster:node.cluster,latency,ok});if(samples.length>2000)samples.shift();
    }
  }
  return {state:id=>({...state(id)}),eligible,choose,health,run,config:()=>structuredClone(settings),configure(next){settings=structuredClone(next);},samples:()=>samples.slice(),resetMetrics(){samples.length=0;for(const s of states.values()){s.requests=0;s.failures=0;s.latency=null;}},resetHealth(){for(const s of states.values()){s.health='unknown';s.checked=null;s.streak=0;s.until=0;}},forget:id=>states.delete(id)};
}
