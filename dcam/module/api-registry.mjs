import {fail,paginate,exactIds} from '../../contracts/primitives.mjs';
export {fail,paginate,exactIds} from '../../contracts/primitives.mjs';
const identityTypes = ['sapi','mapi'];
const idPattern = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;
const plain = value => value && typeof value === 'object' && !Array.isArray(value) &&
  [Object.prototype,null].includes(Object.getPrototypeOf(value));
const clone = value => JSON.parse(JSON.stringify(value));
const revisionOf = value => Number.isSafeInteger(value) && value >= 0;
const unique = values => [...new Set(values)];
const validId=v=>typeof v==='string'&&v.length<=128&&idPattern.test(v);
const validState=v=>plain(v)&&revisionOf(v.revision)&&plain(v.identities)&&Object.keys(v.identities).length<=4096&&Object.entries(v.identities).every(([k,value])=>validId(k)&&identityTypes.includes(value));
const distinct=values=>new Set(values).size===values.length;
function filters(value, glob=false) {
  if (value===undefined) return [];
  const values=Array.isArray(value)?value:typeof value==='string'?value.split(','):[];
  if(!values.length||values.length>100||!values.every(v=>typeof v==='string'&&v.length>0&&v.length<=128&&/^[a-z0-9.\-_*?]+$/i.test(v)&& (glob||!/[?*]/.test(v)))) fail('INVALID_FILTER','Invalid filter.');
  return unique(values.map(v=>v.toLowerCase()));
}
function match(pattern, value) {
  // Bounded glob matching, no generated regular expressions or user code.
  let p=0,i=0,star=-1,back=0;
  while(i<value.length){
    if(pattern[p]===value[i]||pattern[p]==='?'){p++;i++;}
    else if(pattern[p]==='*'){star=p++;back=i;}
    else if(star>=0){p=star+1;i=++back;}
    else return false;
  }
  while(pattern[p]==='*')p++;
  return p===pattern.length;
}
export function validateContract(input) {
  if (!plain(input)) fail('INVALID_CONTRACT','Contract must be data.');
  // Reject non-JSON values instead of accidentally exposing function handles.
  let serialized;try{serialized=JSON.stringify(input,(_,v)=>{if(['function','symbol','undefined','bigint'].includes(typeof v)||typeof v==='number'&&!Number.isFinite(v))throw Error();return v;});}catch{fail('INVALID_CONTRACT','Contract must be serializable.');}
  if(!serialized||serialized.length>16000)fail('INVALID_CONTRACT','Contract is too large.');
  const c=JSON.parse(serialized);
  if(!validId(c.id)||typeof c.module!=='string'||!/^[a-z][a-z0-9-]*$/.test(c.module)||c.id.split('.')[0]!==c.module||
     !/^\d+\.\d+\.\d+$/.test(c.version??'')||typeof c.description!=='string'||!c.description||
     !['local','http','event','stream'].includes(c.transport)||!Array.isArray(c.allowedIdentities)||!c.allowedIdentities.length||
     !distinct(c.allowedIdentities)||!c.allowedIdentities.every(v=>identityTypes.includes(v))||!c.allowedIdentities.includes(c.defaultIdentity)||
     !Array.isArray(c.permissions)||!c.permissions.length||!c.permissions.every(v=>typeof v==='string'&&v)||
     !Array.isArray(c.dependencies)||c.dependencies.length>128||!distinct(c.dependencies)||!c.dependencies.every(v=>validId(v)&&v!==c.id)||
     !plain(c.request)||!(plain(c.response)||typeof c.response==='string')||!Array.isArray(c.errors)||!c.errors.every(v=>typeof v==='string')||
     !Array.isArray(c.examples)||!c.examples.length||!c.examples.every(v=>plain(v)&&Object.hasOwn(v,'request')&&Object.hasOwn(v,'response')))
    fail('INVALID_CONTRACT','Missing or invalid API contract fields.');
  return c;
}
export function createApiRegistry({initial={revision:0,identities:{}},persist=()=>{},dispatch=(_id,handler,args,ctx)=>handler(args,ctx)}={}) {
  if(!validState(initial))fail('INVALID_STATE','Invalid identity state.');
  let state=clone(initial),generation=0;
  const records=new Map();
  const current=r=>r.contract.allowedIdentities.includes(state.identities[r.contract.id])?state.identities[r.contract.id]:r.contract.defaultIdentity;
  const get=id=>{const r=records.get(id);if(!r)fail('UNKNOWN_API',String(id));return r;};
  const status=r=>r.handler?'active':'declared';
  const entry=r=>({id:r.contract.id,module:r.contract.module,version:r.contract.version,identity:current(r),defaultIdentity:r.contract.defaultIdentity,allowedIdentities:[...r.contract.allowedIdentities],transport:r.contract.transport,status:status(r),revision:state.revision});
  function register(contract,handler) {
    const c=validateContract(contract);
    if(records.size>=4096||records.has(c.id)||handler!==undefined&&typeof handler!=='function')fail('API_REGISTER_FAILED','Duplicate API or invalid handler.');
    const record={contract:c,handler};
    records.set(c.id,record);generation++;
    return ()=>{if(records.get(c.id)===record){records.delete(c.id);generation++;}};
  }
  function bind(id,handler){
    const record=get(id);
    if(record.handler||typeof handler!=='function')fail('API_BIND_FAILED','API already bound or invalid handler.');
    record.handler=handler;generation++;let active=true;
    return ()=>{if(active&&records.get(id)===record&&record.handler===handler){active=false;record.handler=undefined;generation++;}};
  }
  function select(query={}) {
    const ids=filters(query.id,true),modules=filters(query.module),types=filters(query.type),transports=filters(query.transport),states=filters(query.status);
    if(types.some(t=>!identityTypes.includes(t))||states.some(t=>!['active','declared'].includes(t))||transports.some(t=>!['local','http','event','stream'].includes(t)))fail('INVALID_FILTER','Invalid identity, transport or status.');
    const search=query.search===undefined?'':query.search;
    if(typeof search!=='string'||search.length>160)fail('INVALID_FILTER','Invalid search.');
    const q=search.toLowerCase();
    return [...records.values()].filter(r=>{
      const c=r.contract;
      return (!ids.length||ids.some(p=>match(p,c.id)))&&(!modules.length||modules.includes(c.module))&&
        (!types.length||types.includes(current(r)))&&(!transports.length||transports.includes(c.transport))&&
        (!states.length||states.includes(status(r)))&&(!q||(c.id+' '+c.description).toLowerCase().includes(q));
    }).sort((a,b)=>a.contract.id.localeCompare(b.contract.id));
  }
  function list(query={},view='list',visible=()=>true) {
    const selected=select(query).filter(r=>visible(r.contract));
    if(view!=='list'&&!selected.length)fail('UNKNOWN_API','No matching APIs.');
    // Each reachable vertex is visited once per validated API, even for diamonds.
    function dependencies(id){
      const colors=new Map(),missing=new Set(),cycles=new Set(),unbound=new Set(),stack=[{id,exit:false}];
      while(stack.length){const item=stack.pop(),key=item.id;
        if(item.exit){colors.set(key,2);continue;}
        if(colors.get(key)===1){cycles.add(key);continue;}
        if(colors.get(key)===2)continue;
        const r=records.get(key);if(!r){missing.add(key);colors.set(key,2);continue;}
        if(!r.handler)unbound.add(key);
        colors.set(key,1);stack.push({id:key,exit:true});
        for(let i=r.contract.dependencies.length-1;i>=0;i--)stack.push({id:r.contract.dependencies[i],exit:false});
      }
      return {missing:[...missing],cycles:[...cycles],unbound:[...unbound]};
    }
    const page=paginate(selected.map(r=>({id:r.contract.id})),query,state.revision+':'+generation+':'+view);
    const rows=page.items.map(({id})=>{const r=get(id);
      const base=entry(r),c=r.contract;
      if(view==='describe')return {...clone(c),...base};
      if(view==='example')return {id:c.id,examples:clone(c.examples)};
      if(view==='dependency')return {id:c.id,dependencies:c.dependencies.map(id=>({id,registered:records.has(id)}))};
      if(view==='validate'){const result=dependencies(c.id);return {id:c.id,valid:!result.missing.length&&!result.cycles.length,active:!result.missing.length&&!result.cycles.length&&!result.unbound.length,...result};}
      return base;
    });
    return {...page,items:rows,revision:state.revision};
  }
  function change(ids,type,expected) {
    if(expected!==state.revision)fail('REVISION_CONFLICT','Refresh API identities before retrying.');
    const targets=exactIds(ids).map(get);
    if(type!==undefined&&!identityTypes.includes(type))fail('INVALID_IDENTITY','Identity must be sapi or mapi.');
    for(const r of targets)if(!r.contract.allowedIdentities.includes(type??r.contract.defaultIdentity))fail('IDENTITY_LOCKED',r.contract.id);
    const identities={...state.identities};
    for(const r of targets){const id=r.contract.id,next=type??r.contract.defaultIdentity;if(next===r.contract.defaultIdentity)delete identities[id];else identities[id]=next;}
    if(JSON.stringify(identities)!==JSON.stringify(state.identities)){
      const next={revision:state.revision+1,identities};
      // The injected adapter must perform synchronous compare-and-swap.
      persist(clone(next),state.revision);
      state=next;
    }
    return {revision:state.revision,items:targets.map(entry)};
  }
  function resetAll(expected) {
    if(expected!==state.revision)fail('REVISION_CONFLICT','Refresh API identities before retrying.');
    if(Object.keys(state.identities).length){const next={revision:state.revision+1,identities:{}};persist(next,state.revision);state=next;}
    return {revision:state.revision};
  }
  // Not a general service locator. Only a trusted host may call this with an
  // authenticated extension principal. A module gets no raw handler reference.
  const validExtension=p=>p?.kind==='extension'&&typeof p.id==='string'&&p.id.length>0&&Array.isArray(p.grants);
  function checkExtension(principal,id){
    const r=records.get(id);
    return !!(r&&validExtension(principal)&&
      current(r)==='mapi'&&r.contract.permissions.every(p=>principal.grants.includes(p)));
  }
  function invokeExtension(principal,id,args,context={}) {
    if(!checkExtension(principal,id))fail('PERMISSION_DENIED','API is not granted.');
    const r=get(id);
    if(!r.handler)fail('SERVICE_UNAVAILABLE','API is declared, not bound in this runtime.');
    return dispatch(id,r.handler,args,{...context,principal});
  }
  function listGranted(principal,query={}){
    if(!validExtension(principal))fail('PERMISSION_DENIED','Verified extension principal required.');
    const selected=select({...query,type:'mapi'}).filter(r=>checkExtension(principal,r.contract.id));
    return paginate(selected.map(entry),query,state.revision+':'+generation+':granted');
  }
  return {invokeInternal(id,args,context={}){const r=get(id);if(!r.handler)fail('SERVICE_UNAVAILABLE','API is not bound.');return dispatch(id,r.handler,args,{...context,principal:undefined});},register,bind,list,listGranted,revision:()=>state.revision,generation:()=>generation,
    replaceState(next){if(!validState(next))fail('INVALID_STATE','Invalid authority state.');if(next.revision===state.revision&& (Object.keys(next.identities).length!==Object.keys(state.identities).length||Object.entries(next.identities).some(([k,v])=>state.identities[k]!==v)))fail('REVISION_CONFLICT','Conflicting authority snapshot.');if(next.revision>state.revision)state=clone({revision:next.revision,identities:next.identities});},identity:id=>entry(get(id)),setIdentity:change,resetAll,checkExtension,invokeExtension};
}
