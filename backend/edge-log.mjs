import {uiTelemetryEvents} from '../contracts/public/ui-telemetry.mjs';
// Durable IAM audit remains separate. Persist bounded UI reports and safe
// operational errors without logging request bodies or principal identifiers.
const telemetryEvents=new Set(uiTelemetryEvents);
export function safeErrorEvent(event){
  if(!['failed','rejected','cancelled'].includes(event?.outcome))return null;
  const out={outcome:event.outcome};
  for(const key of ['event','api','owner','capability','providerId','code','stage','cause']){
    const v=event[key];if(typeof v==='string'&&/^[a-zA-Z0-9_.-]{1,100}$/.test(v))out[key]=v;
  }
  if(/^[0-9a-f-]{36}$/i.test(event.traceId??''))out.traceId=event.traceId;
  for(const key of ['durationMs','status','active','limit'])if(Number.isFinite(event[key])&&event[key]>=0)out[key]=event[key];
  return out;
}
export function safeLogEvent(event){
  if(event?.event!=='ui.telemetry')return safeErrorEvent(event);
  if(event.clientReported!==true||!telemetryEvents.has(event.reportedEvent))return null;
  const outcome=['ok','failed','rejected','cancelled'].includes(event.outcome)?event.outcome:'reported';
  const out={event:'ui.telemetry',reportedEvent:event.reportedEvent,clientReported:true,outcome};
  if(['visitor','user','member'].includes(event.principalType))out.principalType=event.principalType;
  if(/^[0-9a-f-]{36}$/i.test(event.traceId??''))out.traceId=event.traceId;
  if(Number.isFinite(event.durationMs)&&event.durationMs>=0&&event.durationMs<=600000)out.durationMs=event.durationMs;
  if(Number.isSafeInteger(event.count)&&event.count>0&&event.count<=100)out.count=event.count;
  return out;
}
