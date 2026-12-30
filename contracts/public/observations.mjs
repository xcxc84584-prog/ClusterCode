import {uiTelemetryEvents} from './ui-telemetry.mjs';
import {uuid} from './diagnosis-policy.mjs';
const ui=new Set(uiTelemetryEvents);
const outcomes=new Set(['ok','failed','cancelled','rejected','reported']);
const types=new Set(['visitor','user','member','admin','blacklist']);
const identifier=s=>typeof s==='string'&&/^[a-z][a-z0-9.-]{0,79}$/.test(s);
const duration=v=>v===null||Number.isFinite(v)&&v>=0&&v<=600000;
export const observationLimit=100;
export const validObservationBatch=({traceId,kind,rows}={})=>uuid(traceId)&&['ui','provider'].includes(kind)&&Array.isArray(rows)&&rows.length>0&&rows.length<=observationLimit&&rows.every(r=>r&&Object.keys(r).every(k=>['event','provider','capability','outcome','durationMs','count','principalId','principalType','samplePermille'].includes(k))&&
 outcomes.has(r.outcome)&&duration(r.durationMs)&&Number.isInteger(r.count)&&r.count>=1&&r.count<=100&&
 (r.principalId===null||uuid(r.principalId))&&(r.principalType===null||types.has(r.principalType))&&
 Number.isInteger(r.samplePermille)&&r.samplePermille>=0&&r.samplePermille<=1000&&
 (kind==='ui'?ui.has(r.event)&&r.provider===null&&r.capability===null&&r.samplePermille===1000&&uuid(r.principalId)&&['user','member','visitor'].includes(r.principalType):r.event==='provider.operation'&&identifier(r.provider)&&identifier(r.capability)&&r.count===1&&r.outcome!=='reported'));
export function observationRow(e,kind,samplePermille=1000){
 return {event:kind==='ui'?e.reportedEvent:'provider.operation',provider:kind==='ui'?null:e.providerId,capability:kind==='ui'?null:e.capability,outcome:e.outcome??'reported',durationMs:Number.isFinite(e.durationMs)?Math.min(600000,Math.max(0,e.durationMs)):null,count:e.count??1,principalId:uuid(e.principalId)?e.principalId:null,principalType:types.has(e.principalType)?e.principalType:null,samplePermille};
}
export function observationFilter(a={},now=Date.now){
 const {kind=null,user=null,principaltype=null,event=null,provider=null,capability=null,outcome=null,hours=12,limit=50,cursor=null}=a;
 const at=a.at??new Date(now()).toISOString();
 if(kind!==null&&!['ui','provider'].includes(kind)||user!==null&&!uuid(user)||principaltype!==null&&!types.has(principaltype)||event!==null&&!identifier(event)||provider!==null&&!identifier(provider)||capability!==null&&!identifier(capability)||outcome!==null&&!outcomes.has(outcome)||!Number.isInteger(hours)||hours<1||hours>744||!Number.isInteger(limit)||limit<1||limit>100||cursor!==null&&(typeof cursor!=='string'||!/^\d{1,19}$/.test(cursor)||BigInt(cursor)>9223372036854775807n)||typeof at!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(at)||!Number.isFinite(Date.parse(at)))throw Object.assign(Error('Invalid observation filter.'),{code:'INVALID_REQUEST'});
 return {kind,user,principaltype,event,provider,capability,outcome,hours,limit,cursor,at:new Date(at).toISOString()};
}
