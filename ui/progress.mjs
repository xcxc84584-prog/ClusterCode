import {runtimePolicyDefaults as defaults} from '../contracts/public/iam-policy.mjs';

// Non-modal progress element; existing cancel controls remain usable.
export function createInlineProgress(host,{delayMs=defaults.uiProgressDelayMs}={}){
  let generation=0,timer;
  const bar=host?.querySelector?.('progress'),label=host?.querySelector?.('[data-progress-label]');
  return {start(text,total=null){
    if(!host||!bar||!label)return {update(){},finish(){}};
    const id=++generation;clearTimeout(timer);host.hidden=true;
    let done=0,max=Number.isFinite(total)&&total>0?total:null;
    function paint(){label.textContent=text;if(max===null)bar.removeAttribute('value');else{bar.max=max;bar.value=done;}}
    paint();timer=setTimeout(()=>{if(id===generation)host.hidden=false;},typeof delayMs==='function'?delayMs():delayMs);
    return {update(value,newTotal=max){if(id===generation&&Number.isFinite(newTotal)&&newTotal>0&&Number.isFinite(value)){max=newTotal;done=Math.max(0,Math.min(max,value));paint();}},finish(){if(id===generation){generation++;clearTimeout(timer);host.hidden=true;}}};
  }};
}
