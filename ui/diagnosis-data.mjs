// Runtime-extensible metadata registry. Definitions describe capabilities, not observations.
import {databaseMetrics} from './database-commands.mjs';
const DEFAULTS=[
  ...databaseMetrics,
  {id:'provider.audit.id',label:'Provider',kind:'category',dataset:'provider-audit',grain:['provider']},
  {id:'provider.audit.count',label:'Observed audit events',kind:'number',dataset:'provider-audit',unit:'events',grain:['provider']},
  {id:'provider.audit.failed',label:'Failed audit events',kind:'number',dataset:'provider-audit',unit:'events',grain:['provider']},
  {id:'provider.observation.capability',label:'Observed capability (current runtime)',kind:'category',dataset:'provider-observation',grain:['capability']},
  ...[['count','Operations','operations'],['failed','Failures','operations'],['meanlatencyms','Mean latency','ms'],['p95ms','P95 latency','ms'],['errorrate','Failure rate','%']].map(([key,label,unit])=>({id:'provider.observation.'+key,label,kind:'number',dataset:'provider-observation',unit,grain:['capability']})),
  {id:'time',label:'Time',kind:'time',dataset:'*',grain:['time']},
  {id:'supplier',label:'Supplier',kind:'category',dataset:'request',grain:['supplier']},
  {id:'database.node',label:'Database node',kind:'category',dataset:'database',grain:['node']},
  {id:'database.capacity',label:'Database capacity',kind:'number',dataset:'database',unit:'bytes',grain:['time','node']},
  {id:'database.capacity.remaining',label:'Remaining database capacity',kind:'number',dataset:'database',unit:'bytes',grain:['time','node']},
  {id:'request.latency',label:'Request latency',kind:'number',dataset:'request',unit:'ms',grain:['time','supplier']},
  {id:'request.count',label:'Request count',kind:'number',dataset:'request',unit:'requests',grain:['time','supplier']},
  {id:'request.error-rate',label:'Request error rate',kind:'number',dataset:'request',unit:'%',grain:['time','supplier']}
];
export const MAX_POINTS=120;
export const RANGES=['5m','15m','1h','24h','7d','30d'];
export const TYPES=['line','bar','scatter'];
export class DiagnosisError extends Error {
  constructor(code,message){super(message);this.code=code;}
}
export function fail(code,message){throw new DiagnosisError(code,message);}
export function createDataRegistry(definitions=DEFAULTS){
  const items=new Map();
  const register=definition=>{
    const {id,label,kind,dataset,unit='',grain}=definition||{};
    if(typeof id!=='string'||!/^[a-z][a-z0-9.-]*$/i.test(id)||typeof label!=='string'||!['time','number','category'].includes(kind)||typeof dataset!=='string'||!dataset||typeof unit!=='string'||!Array.isArray(grain)||!grain.length||!grain.every(x=>typeof x==='string'&&x))fail('DATA_CONTRACT','Invalid data definition.');
    const key=id.toLowerCase();
    if(items.has(key))fail('DATA_EXISTS',id);
    const record=Object.freeze({id:key,label,kind,dataset,unit,grain:Object.freeze([...new Set(grain)])});
    items.set(key,record);
    return ()=>{if(items.get(key)===record)items.delete(key);};
  };
  definitions.forEach(register);
  const get=id=>items.get(String(id).toLowerCase());
  const pair=(xId,yId)=>{
    const x=get(xId),y=get(yId);
    if(!x||!y)fail('UNKNOWN_DATA',!x?String(xId):String(yId));
    if(y.kind!=='number'||(x.dataset!==y.dataset&&x.dataset!=='*'&&y.dataset!=='*'))fail('INCOMPATIBLE_AXES',x.id+' × '+y.id);
    const grain=x.grain.find(g=>y.grain.includes(g));
    if(!grain)fail('INCOMPATIBLE_AXES','No shared join grain for '+x.id+' × '+y.id);
    return {x,y,grain,dataset:x.dataset==='*'?y.dataset:x.dataset};
  };
  const compatible=x=>[...items.values()].filter(y=>{try{pair(x,y.id);return true;}catch{return false;}});
  return {register,get,pair,list:()=>[...items.values()],compatible};
}
export function compatibleType(type,pair){return TYPES.includes(type)&&(!pair||pair.x.kind!=='category'||type==='bar');}
export function defaultType(pair){return pair.x.kind==='time'?'line':pair.x.kind==='category'?'bar':'scatter';}
export function normalizePoints(result,pair){
  if(!Array.isArray(result?.points))return [];
  const points=result.points.slice(0,MAX_POINTS).flatMap(row=>{
    if(!row||(row.y!==null&&!Number.isFinite(row.y)))return [];
    const x=pair.x.kind==='time'?(typeof row.x==='string'?Date.parse(row.x):row.x):row.x;
    if(pair.x.kind==='category'?typeof x!=='string'||!x.length:!Number.isFinite(x))return [];
    return [{x:typeof x==='string'?x.slice(0,160):x,y:row.y}];
  });
  return pair.x.kind==='category'?points:points.sort((a,b)=>a.x-b.x);
}
