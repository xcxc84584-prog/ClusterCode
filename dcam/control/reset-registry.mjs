import {randomUUID} from 'node:crypto';
import {fail,paginate,exactIds} from '../../contracts/primitives.mjs';

export function createResetRegistry({revision=()=>0,audit=()=>{}}={}) {
  const items=new Map(),plans=new Map(),jobs=new Map();
  let generation=0,running=null;
  const scopes=['precise','partial','global'];
  const copy=value=>structuredClone(value);
  const describe=r=>({id:r.id,module:r.module,description:r.description,scopes:[...r.scopes],dependencies:[...r.dependencies],status:r.reset?'active':'declared'});
  function register(def,reset) {
    if(running)fail('RESET_BUSY','Reset running.');
    const [id]=exactIds([def.id]);
    if(items.has(id)||typeof def.module!=='string'||typeof def.description!=='string'||!Array.isArray(def.scopes)||
       !def.scopes.length||def.scopes.some(s=>!scopes.includes(s))||reset!==undefined&&typeof reset!=='function')fail('INVALID_RESET_CONTRACT','Invalid or duplicate reset target.');
    const dependencies=def.dependencies?.length?exactIds(def.dependencies):[];
    if(dependencies.includes(id))fail('INVALID_RESET_CONTRACT','Self dependency.');
    const record={id,module:def.module,description:def.description,scopes:[...new Set(def.scopes)],dependencies,reset};
    items.set(id,record);generation++;
    return ()=>{if(items.get(id)===record){if(running)fail('RESET_BUSY','Reset running.');items.delete(id);generation++;}};
  }
  function bind(id,handler){
    const r=items.get(id);if(!r||r.reset||typeof handler!=='function'||running)fail('RESET_BIND_FAILED','Unavailable reset registration.');
    r.reset=handler;generation++;let active=true;
    return ()=>{if(active&&items.get(id)===r&&r.reset===handler){if(running)fail('RESET_BUSY','Reset running.');active=false;r.reset=undefined;generation++;}};
  }
  function list(query={}) {
    const modules=query.module===undefined?[]:Array.isArray(query.module)?query.module:[query.module];
    return paginate([...items.values()].filter(r=>!modules.length||modules.includes(r.module)).map(describe).sort((a,b)=>a.id.localeCompare(b.id)),query,String(generation));
  }
  function describeTargets(ids){return exactIds(ids).map(id=>{const r=items.get(id);if(!r)fail('UNKNOWN_RESET_TARGET',id);return describe(r);});}
  function plan({scope,targets=[],owner}){
    if(!scopes.includes(scope))fail('INVALID_SCOPE','Use precise, partial or global.');
    if(!Array.isArray(targets)||targets.length>100||scope==='precise'&&targets.length!==1||scope==='partial'&&!targets.length||scope==='global'&&targets.length)fail('INVALID_TARGET','Invalid reset targets.');
    let selected;
    if(scope==='precise'){const id=exactIds(targets)[0];const r=items.get(id);if(!r)fail('UNKNOWN_RESET_TARGET',id);selected=[r];}
    else if(scope==='partial'){
      if(!targets.every(m=>typeof m==='string'&&/^[a-z][a-z0-9-]*$/.test(m)))fail('INVALID_TARGET','Use named modules.');
      for(const m of targets)if(![...items.values()].some(r=>r.module===m))fail('UNKNOWN_MODULE',m);
      selected=[...items.values()].filter(r=>targets.includes(r.module));
    }else selected=[...items.values()];
    const skipped=[],eligible=new Map();
    for(const r of selected){
      if(!r.scopes.includes(scope)||!r.reset){
        const reason=!r.reset?'SERVICE_UNAVAILABLE':'SCOPE_NOT_ALLOWED';
        if(scope==='precise')fail(reason,r.id);
        skipped.push({id:r.id,reason});
      }else eligible.set(r.id,r);
    }
    if(!eligible.size)fail('SERVICE_UNAVAILABLE','No executable reset targets.');
    // Dependencies are reset first; the module-owned reset handles its own drain.
    const order=[],visiting=new Set(),done=new Set();
    function visit(r){
      if(done.has(r.id))return;
      if(visiting.has(r.id))fail('RESET_DEPENDENCY_CYCLE',r.id);
      visiting.add(r.id);
      for(const id of r.dependencies){if(!items.has(id))fail('MISSING_RESET_DEPENDENCY',id);if(eligible.has(id))visit(eligible.get(id));}
      visiting.delete(r.id);done.add(r.id);order.push(r.id);
    }
    for(const r of eligible.values())visit(r);
    const result={id:randomUUID(),scope,targets:order,skipped,revision:revision(),generation,expiresAt:Date.now()+300000,owner};
    plans.set(result.id,result);while(plans.size>100)plans.delete(plans.keys().next().value);
    const {owner:_,...publicPlan}=result;return copy(publicPlan);
  }
  function status(id){const job=jobs.get(id);if(!job)fail('UNKNOWN_RESET_JOB',String(id));return copy(job);}
  async function execute({planId,expectedRevision,confirm,confirmGlobal,owner,scope,targets}){
    if(running)fail('RESET_BUSY','A reset is already running.');
    const p=plans.get(planId);
    if(!p||p.owner!==owner||Date.now()>p.expiresAt||p.generation!==generation||p.revision!==revision()||expectedRevision!==p.revision)fail('STALE_RESET_PLAN','Create a fresh preview.');
    if(scope!==p.scope)fail('INVALID_RESET_PLAN','Scope differs from preview.');
    // Match the actual target selector as well as the plan ID.
    const expected=scope==='precise'?p.targets:scope==='partial'?[...new Set([...p.targets,...p.skipped.map(s=>s.id)].map(id=>items.get(id).module))]:[];
    if(!Array.isArray(targets)||targets.length!==expected.length||!expected.every(x=>targets.includes(x)))fail('INVALID_RESET_PLAN','Targets differ from preview.');
    if(confirm!==true||p.scope==='global'&&confirmGlobal!==true)fail('CONFIRM_REQUIRED','Confirm the preview; global reset needs -ConfirmGlobal.');
    plans.delete(planId);
    const job={id:planId,scope:p.scope,status:'running',startedAt:new Date().toISOString(),results:[],skipped:copy(p.skipped)};
    running=job.id;jobs.set(job.id,job);while(jobs.size>100)jobs.delete(jobs.keys().next().value);
    const failed=new Set();
    try{
      for(const id of p.targets){
        const r=items.get(id);
        if(r.dependencies.some(d=>failed.has(d))){failed.add(id);job.results.push({id,status:'skipped',reason:'DEPENDENCY_FAILED'});continue;}
        try{await r.reset();job.results.push({id,status:'ok'});}
        catch{failed.add(id);job.results.push({id,status:'failed',reason:'RESET_FAILED'});}
        audit({event:'system.reset.target',id,outcome:job.results.at(-1).status});
      }
      job.status=failed.size?'partial-failure':'completed';
      job.finishedAt=new Date().toISOString();
      audit({event:'system.reset.finished',id:job.id,outcome:job.status});
      return copy(job);
    }finally{running=null;}
  }
  return {register,bind,list,describe:describeTargets,plan,execute,status,busy:()=>running!==null,
    history:q=>paginate([...jobs.values()].reverse().map(copy),q,String(jobs.size))};
}
