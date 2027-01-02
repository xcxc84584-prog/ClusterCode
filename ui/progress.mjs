import {runtimePolicyDefaults as defaults} from '../contracts/public/iam-policy.mjs';

// Non-modal concurrent progress manager; finishing one job never hides another active job.
export function createInlineProgress(host,{delayMs=defaults.uiProgressDelayMs}={}){
  let nextId=0;
  const jobs=new Map();
  const bar=host?.querySelector?.('progress'),label=host?.querySelector?.('[data-progress-label]');
  function paint(){
    if(!host||!bar||!label)return;
    const visible=[...jobs.values()].filter(j=>j.visible);
    if(!visible.length){host.hidden=true;return;}
    const active=visible.at(-1);
    label.textContent=visible.length>1?`${active.text} (${visible.length})`:active.text;
    if(active.max===null)bar.removeAttribute('value');
    else{bar.max=active.max;bar.value=active.done;}
    host.hidden=false;
  }
  return {
    activeCount:()=>jobs.size,
    start(text,total=null){
      if(!host||!bar||!label)return {update(){},finish(){}};
      const id=++nextId;
      const job={text,done:0,max:Number.isFinite(total)&&total>0?total:null,visible:false,timer:null};
      jobs.set(id,job);
      const delay=typeof delayMs==='function'?delayMs():delayMs;
      job.timer=setTimeout(()=>{
        const cur=jobs.get(id);
        if(!cur)return;
        cur.timer=null;cur.visible=true;paint();
      },delay);
      return {
        update(value,newTotal=job.max){
          const cur=jobs.get(id);
          if(!cur||!Number.isFinite(newTotal)||newTotal<=0||!Number.isFinite(value))return;
          cur.max=newTotal;cur.done=Math.max(0,Math.min(cur.max,value));
          if(cur.visible)paint();
        },
        finish(){
          const cur=jobs.get(id);
          if(!cur)return;
          clearTimeout(cur.timer);jobs.delete(id);paint();
        }
      };
    }
  };
}
