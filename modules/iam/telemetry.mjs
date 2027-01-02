import {validTelemetryRows} from '../../contracts/public/ui-telemetry.mjs';
import {observationRow} from '../../contracts/public/observations.mjs';
import {fail} from '../../contracts/primitives.mjs';
export function createTelemetryHandler({resolveIdentity,audit=()=>{},persist}){
 return async({visitorToken,userToken,rows},ctx)=>{
  if(!validTelemetryRows(rows))fail('INVALID_REQUEST','Invalid client event batch.');
  const {identity}=await resolveIdentity({visitorToken,userToken,touch:false,readOnly:true},ctx);
  if(!identity||identity.type==='blacklist')fail('INVALID_IDENTITY','Authenticated visitor or user required.');
  const groups=new Map();
  for(const row of rows){
   const outcome=row.outcome??(['ui.runtime.error','markdown.render.failed'].includes(row.event)?'failed':undefined);
   const key=JSON.stringify([row.event,outcome,row.durationMs,row.code,row.stage]),previous=groups.get(key);
   if(previous){previous.count++;continue;}
   groups.set(key,{event:'ui.telemetry',reportedEvent:row.event,clientReported:true,traceId:ctx.traceId,principalId:identity.id,principalType:identity.type,outcome,durationMs:row.durationMs,...(row.code?{code:row.code}:{}),...(row.stage?{stage:row.stage}:{}),count:1});
  }
  for(const event of groups.values())try{audit(event);}catch{/* telemetry is best-effort, not authorization */}
  if(!persist)return {accepted:rows.length};
  try{const result=await persist({traceId:ctx.traceId,kind:'ui',rows:[...groups.values()].map(e=>observationRow(e,'ui'))},ctx);return {accepted:rows.length,persisted:result.inserted};}
  catch{return {accepted:rows.length,persisted:0};}
 };
}
