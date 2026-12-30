import {validTelemetryRows} from '../../contracts/public/ui-telemetry.mjs';
import {fail} from '../../contracts/primitives.mjs';
export function createTelemetryHandler({resolveIdentity,audit=()=>{}}){
 return async({visitorToken,userToken,rows},ctx)=>{
  if(!validTelemetryRows(rows))fail('INVALID_REQUEST','Invalid client event batch.');
  const {identity}=await resolveIdentity({visitorToken,userToken,touch:false,readOnly:true},ctx);
  if(!identity||identity.type==='blacklist')fail('INVALID_IDENTITY','Authenticated visitor or user required.');
  for(const row of rows)audit({event:'ui.telemetry',reportedEvent:row.event,clientReported:true,traceId:ctx.traceId,principalId:identity.id,principalType:identity.type,...(row.outcome?{outcome:row.outcome}:{}),...(row.durationMs!==undefined?{durationMs:row.durationMs}:{})});
  return {accepted:rows.length};
 };
}
