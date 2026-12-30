import {portalMarkup,setBrandProgress} from './portal.mjs';

// A single loader owns concurrent UI jobs; an unknown total stays indeterminate.
export function createLoader(host=globalThis.document?.getElementById?.('globalLoader')){
  if(!host)return {start:()=>({finish(){},update(){}})};
  const jobs=new Map();
  let hideTimer,openedAt=0;
  host.querySelector('[data-portal-host]').innerHTML=portalMarkup('loading');
  const mark=host.querySelector('svg'),bar=host.querySelector('progress'),label=host.querySelector('[data-loading-label]');
  function close(){host.close();setBrandProgress(mark,1,1);}
  function render(){
    clearTimeout(hideTimer);
    if(!jobs.size){setBrandProgress(mark,1,1,host.open);bar.value=100;if(host.open){const reduced=globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;const remaining=reduced?0:Math.max(0,600-(performance.now()-openedAt));if(remaining)hideTimer=setTimeout(()=>{if(!jobs.size&&host.open)close();},remaining);else close();}return;}
    const current=[...jobs.values()];
    const known=current.every(job=>job.total!==null);
    label.textContent=current.at(-1).label;
    if(known){bar.value=current.reduce((n,job)=>n+job.done,0)/current.reduce((n,job)=>n+job.total,0)*100;setBrandProgress(mark,bar.value,100,true);}
    else {bar.removeAttribute('value');setBrandProgress(mark,NaN);}
    bar.setAttribute('aria-label',label.textContent);
    host.setAttribute('aria-label',label.textContent);
    if(!host.open){openedAt=performance.now();host.showModal();}
  }
  host.addEventListener('cancel',event=>event.preventDefault());
  return {start(label,total=null){
    const id=Symbol(),job={label,total:total>0?total:null,done:0};jobs.set(id,job);render();
    return {update(done){if(jobs.has(id)&&job.total!==null){job.done=Math.max(0,Math.min(job.total,done));render();}},finish(){jobs.delete(id);render();}};
  }};
}
