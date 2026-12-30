import {randomUUID} from 'node:crypto';
import {fail,paginate} from '../../contracts/primitives.mjs';
import {apiContract} from '../../contracts/public/api-contract.mjs';
import {parameterCommands} from '../../contracts/public/parameter-commands.mjs';

const copy=structuredClone;
const initialState=()=>({revision:0,jobs:[],history:[]});
const exact=(ids)=>{if(!Array.isArray(ids)||!ids.length||ids.some(id=>typeof id!=='string'||!id.length))fail('INVALID_REQUEST','Exact parameter IDs required.');return [...new Set(ids.map(id=>id.toLowerCase()))];};
const matches=(pattern,id)=>new RegExp('^'+pattern.toLowerCase().replace(/[.+^$(){}|[\]\\]/g,'\\$&').replace(/\*/g,'.*').replace(/\?/g,'.')+'$').test(id);
const parse=value=>{try{return JSON.parse(value);}catch{fail('INVALID_VALUE','Value must be valid JSON.');}};
export function installParameters(system,{initial=initialState(),persist=()=>{},audit=()=>{},now=Date.now,intervalMs=1000}={}){
  if(!Number.isSafeInteger(initial.revision)||!Array.isArray(initial.jobs)||!Array.isArray(initial.history))fail('INVALID_STATE','Invalid parameter schedule state.');
  let state=copy(initial),busy=false,closed=false,timer,pending;
  const owners=new Map(),definitions=new Map();
  const record=(event)=>{try{audit({event:'parameter.'+event.operation,ts:new Date(now()).toISOString(),...event});}catch{}};
  function commit(next){next.revision=state.revision+1;persist(copy(next),state.revision);state=next;}
  function history(next,event){next.history.push({id:randomUUID(),at:now(),...event});next.history=next.history.slice(-200);}
  function register(group,{contracts,read,apply,reset}){
    if(owners.has(group)||!Array.isArray(contracts)||typeof read!=='function'||typeof apply!=='function')fail('INVALID_PARAMETER_CONTRACT','Invalid owner group.');
    for(const c of contracts)if(definitions.has(c.id.toLowerCase())||!c.id.startsWith(group+'.')||typeof c.validate!=='function'||!c.validate(c.defaultValue))fail('INVALID_PARAMETER_CONTRACT',c.id);
    const owner={read,apply,reset};owners.set(group,owner);
    for(const c of contracts){
      definitions.set(c.id.toLowerCase(),{...c,group,owner,module:c.id.split('.')[0]});
      if(reset)system.registerReset({id:'parameter.'+c.id.toLowerCase(),module:c.id.split('.')[0],description:'Restore '+c.id+' to its default.',scopes:['precise']},async()=>{const snap=await owner.read();await owner.reset({[c.id]:copy(c.defaultValue)},snap.revision);record({operation:'precise-reset',ids:[c.id],outcome:'ok'});});
    }
  }
  function select(args){return [...definitions.values()].filter(d=>(!args.id||args.id.some(p=>matches(p,d.id.toLowerCase())))&&(!args.module||args.module.map(x=>x.toLowerCase()).includes(d.module))).sort((a,b)=>a.id.localeCompare(b.id));}
  function resolve(ids){return exact(ids).map(id=>{const d=definitions.get(id);if(!d)fail('UNKNOWN_PARAMETER',id);return d;});}
  async function list(args,defs=select(args)){
    const snapshots=new Map(),rows=[];
    for(const d of defs){if(!snapshots.has(d.group)){try{snapshots.set(d.group,await d.owner.read());}catch(error){snapshots.set(d.group,{revision:null,values:{},error:error.code??'SERVICE_UNAVAILABLE'});}}const snap=snapshots.get(d.group);const {owner,validate,...contract}=d;rows.push({...contract,defaultValue:copy(d.defaultValue),effectiveValue:snap.error?null:copy(snap.values[d.id]),revision:snap.revision,...(snap.error?{availability:'unavailable',code:snap.error}:{})});}
    return {...paginate(rows,args,JSON.stringify([...snapshots].map(([k,v])=>[k,v.revision]))),scheduleRevision:state.revision};
  }
  function patchFor(ids,value,reset=false){const ds=resolve(ids),owner=ds[0].owner;if(ds.some(d=>d.owner!==owner))fail('CROSS_OWNER_BATCH','One owner group per atomic batch.');const patch={};for(const d of ds){const v=reset?d.defaultValue:value;if(!d.validate(v))fail('INVALID_VALUE',d.id);patch[d.id]=copy(v);}return {owner,patch,group:ds[0].group};}
  function mapPatch(value){
    if(!value||typeof value!=='object'||Array.isArray(value)||!Object.keys(value).length||Object.keys(value).length>100)fail('INVALID_VALUE','Expected a nonempty JSON map of exact parameter IDs.');
    const ds=resolve(Object.keys(value)),owner=ds[0].owner;if(ds.some(d=>d.owner!==owner))fail('CROSS_OWNER_BATCH','One owner group per atomic batch.');
    const patch={};for(const [id,v] of Object.entries(value)){const d=definitions.get(id.toLowerCase());if(Object.hasOwn(patch,d.id)||!d.validate(v))fail('INVALID_VALUE',id);patch[d.id]=copy(v);}return {owner,patch,group:ds[0].group};
  }
  function confirmed(a){if(a.confirm!==true)fail('CONFIRM_REQUIRED','Add -Confirm.');}
  async function set(a,reset=false,ctx={},importing=false){
    confirmed(a);const {owner,patch,group}=importing?mapPatch(parse(a.value)):patchFor(a.id,reset?undefined:parse(a.value),reset);
    const operation=importing?'import':reset?'reset':'set',id=randomUUID(),event={id,operation,group,ids:Object.keys(patch),actor:ctx.actor?.id??'internal'};
    const intent=copy(state);history(intent,{...event,outcome:'pending'});commit(intent);
    let result;
    try{result=await owner.apply(patch,a.revision);}catch(e){const next=copy(state);history(next,{...event,id:randomUUID(),requestId:id,outcome:'failed',code:e.code??'ERROR'});commit(next);record({...event,outcome:'failed',code:e.code??'ERROR'});throw e;}
    const next=copy(state);history(next,{...event,id:randomUUID(),requestId:id,outcome:'ok'});commit(next);record({...event,outcome:'ok'});return {group,revision:result.revision,values:result.values};
  }
  function exclusive(fn){return async(a,ctx)=>{if(busy||closed)fail('PARAMETER_BUSY','Parameter operation in progress.');busy=true;try{return await fn(a,ctx);}finally{busy=false;}};}
  function schedule(a,ctx={}){confirmed(a);const {patch,group}=patchFor(a.id,parse(a.value));if(a.revision!==state.revision)fail('REVISION_CONFLICT','Refresh scheduleRevision.');
    const at=Date.parse(a.at);if(!/T.*(?:Z|[+-]\d\d:\d\d)$/i.test(a.at)||!Number.isFinite(at)||at<=now())fail('INVALID_VALUE','Use a future ISO-8601 timestamp with timezone.');
    if(state.jobs.filter(j=>['pending','running'].includes(j.status)).length>=128)fail('SCHEDULE_LIMIT','Maximum 128 pending jobs.');
    const next=copy(state),job={id:randomUUID(),group,patch,at,status:'pending',attempts:0,actor:ctx.actor?.id??'internal'};next.jobs.push(job);next.jobs=[...next.jobs.filter(j=>!['pending','running'].includes(j.status)&&j.at>=now()-7*86400000).slice(-128),...next.jobs.filter(j=>['pending','running'].includes(j.status))];commit(next);record({operation:'schedule',id:job.id,outcome:'ok'});return {job,revision:state.revision};
  }
  function cancel(a){confirmed(a);if(a.revision!==state.revision)fail('REVISION_CONFLICT','Refresh scheduleRevision.');const next=copy(state),j=next.jobs.find(j=>j.id===a.id);if(j?.status!=='pending')fail('INVALID_TARGET','Pending job required.');j.status='cancelled';commit(next);record({operation:'cancel',id:j.id,outcome:'ok'});return {id:j.id,status:j.status,revision:state.revision};}
  async function tick(){
    if(busy||closed)return;busy=true;
    try{for(const job of state.jobs.filter(j=>j.status==='pending'&&(j.nextAttemptAt??j.at)<=now()).sort((a,b)=>a.at-b.at).slice(0,4)){
      const next=copy(state);const claimed=next.jobs.find(j=>j.id===job.id);claimed.status='running';claimed.attempts=(claimed.attempts??0)+1;commit(next);
      let status='completed',code;try{
        const owner=owners.get(job.group);if(!owner)fail('UNKNOWN_PARAMETER','Owner not registered.');
        for(const [id,v] of Object.entries(job.patch)){const d=definitions.get(id.toLowerCase());if(!d||d.group!==job.group||!d.validate(v))fail('INVALID_VALUE',id);}
        const snapshot=await owner.read();await owner.apply(job.patch,snapshot.revision);
      }catch(e){code=e.code??'ERROR';status=['DATABASE_BUSY','RESET_BUSY'].includes(code)&&claimed.attempts<5?'pending':['REVISION_CONFLICT','DATABASE_BUSY','RESET_BUSY','INVALID_VALUE','UNKNOWN_PARAMETER'].includes(code)?'failed':'uncertain';}
      const done=copy(state),j=done.jobs.find(j=>j.id===job.id);Object.assign(j,{status,...(code?{code}:{})});if(status==='pending')j.nextAttemptAt=now()+Math.min(30000,1000*2**claimed.attempts);else delete j.nextAttemptAt;if(!code)delete j.code;history(done,{operation:'scheduled-set',jobId:j.id,group:j.group,outcome:status});commit(done);record({operation:'scheduled-set',id:j.id,outcome:status,...(code?{code}:{})});
    }}finally{busy=false;}
  }
  // Interrupted worker outcomes are uncertain; do not replay without operator review.
  if(state.jobs.some(j=>j.status==='running')){const next=copy(state);for(const j of next.jobs)if(j.status==='running')j.status='uncertain';commit(next);}
  const ops={'list':a=>list(a),'describe':a=>list(a),'get':a=>list(a,resolve(a.id)),'set':exclusive((a,c)=>set(a,false,c)),'reset':exclusive((a,c)=>set(a,true,c)),schedule:exclusive(schedule),'schedule.list':a=>({...paginate(state.jobs.slice().reverse(),a,String(state.revision)),revision:state.revision}),'schedule.cancel':exclusive(cancel),export:async a=>{const result=await list(a);return {items:result.items.map(({id,effectiveValue,group,revision})=>({id,value:effectiveValue,group,revision})),nextCursor:result.nextCursor,total:result.total};},validate:a=>{const {patch,group}=mapPatch(parse(a.value));return {valid:true,group,ids:Object.keys(patch)};},import:exclusive((a,c)=>set(a,false,c,true)),history:a=>({...paginate(state.history.slice().reverse(),a,String(state.revision)),revision:state.revision})};
  for(const def of parameterCommands){const handler=system.registerManagement(def,ops[def.operation]);const request=Object.fromEntries(def.params.map(p=>[p.name.toLowerCase(),{type:p.type,required:!!p.required}]));
    const ids=['database.routing.maxActive'],value='16',id=ids[0],revision=0,confirm=true,at='2030-01-01T08:00:00+08:00',map=JSON.stringify({[id]:16});
    const row={id,module:'database',group:'database.routing',type:'integer',mode:'dynamic',defaultValue:8,effectiveValue:8,revision:0,description:'Maximum active requests per node'};
    const listing={items:[row],total:1,nextCursor:null,scheduleRevision:0},result={group:'database.routing',revision:1,values:{[id]:16}},job={id:'job-id',group:'database.routing',patch:{[id]:16},at:Date.parse(at),status:'pending'};
    const examples={list:[{},listing],describe:[{id:ids},listing],get:[{id:ids},listing],set:[{id:ids,value,revision,confirm},result],reset:[{id:ids,revision,confirm},{...result,values:{[id]:8}}],schedule:[{id:ids,value,at,revision,confirm},{job,revision:1}],'schedule.list':[{}, {items:[job],total:1,nextCursor:null,revision:1}],'schedule.cancel':[{id:'job-id',revision,confirm},{id:'job-id',status:'cancelled',revision:1}],export:[{id:ids},{items:[{id,value:8,group:row.group,revision}],total:1,nextCursor:null}],validate:[{value:map},{valid:true,group:row.group,ids}],import:[{value:map,revision,confirm},result],history:[{}, {items:[],total:0,nextCursor:null,revision:0}]};
    const [example,response]=examples[def.operation];
    const schemas={list:{items:'ParameterContract[]',total:'integer',nextCursor:'string|null',scheduleRevision:'integer'},describe:{items:'ParameterContract[]',total:'integer',nextCursor:'string|null',scheduleRevision:'integer'},get:{items:'ParameterContract[]',total:'integer',nextCursor:'string|null',scheduleRevision:'integer'},set:{group:'string',revision:'integer',values:'map of parameter IDs to effective values'},reset:{group:'string',revision:'integer',values:'map of parameter IDs to effective values'},import:{group:'string',revision:'integer',values:'map of parameter IDs to effective values'},validate:{valid:'boolean',group:'string',ids:'string[]'},export:{items:'{id,value,group,revision}[]',total:'integer',nextCursor:'string|null'},schedule:{job:'ScheduleRecord',revision:'integer'},'schedule.list':{items:'ScheduleRecord[]',total:'integer',nextCursor:'string|null',revision:'integer'},'schedule.cancel':{id:'string',status:'cancelled',revision:'integer'},history:{items:'ChangeRecord[]',total:'integer',nextCursor:'string|null',revision:'integer'}};
    system.registerApi(apiContract('parameter.'+def.operation,def.description,request,schemas[def.operation],{request:example,response},{errors:['INVALID_REQUEST','INVALID_VALUE','PERMISSION_DENIED','REVISION_CONFLICT','CONFIRM_REQUIRED','CROSS_OWNER_BATCH','PARAMETER_BUSY','UNKNOWN_PARAMETER','INVALID_TARGET','SCHEDULE_LIMIT','DATABASE_BUSY']}),handler);}
  if(intervalMs>0){timer=setInterval(()=>{if(!pending)pending=tick().catch(e=>record({operation:'scheduler',outcome:'failed',code:e.code??'ERROR'})).finally(()=>{pending=null;});},intervalMs);timer.unref();}
  return {register,tick,async close(){closed=true;clearInterval(timer);await pending;}};
}
