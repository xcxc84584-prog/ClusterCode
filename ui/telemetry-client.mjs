import {uiTelemetryEvents,safeEventCode,safeEventStage} from '../contracts/public/ui-telemetry.mjs';
const allowed=new Set(uiTelemetryEvents);
export function createTelemetrySink(fetcher=globalThis.fetch){
  return {async write(batch){
    const rows=batch.filter(row=>allowed.has(row.event)).map(({event,outcome,durationMs,code,stage})=>({
      event,
      ...(outcome?{outcome}:{}),
      ...(durationMs!==undefined?{durationMs}:{}),
      ...(typeof code==='string'&&safeEventCode.test(code)?{code}:{}),
      ...(typeof stage==='string'&&safeEventStage.test(stage)?{stage}:{})
    }));
    if(!rows.length)return;
    const response=await fetcher('/api/auth/telemetry',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify(rows),signal:AbortSignal.timeout(8000)});
    if(!response.ok)throw Error('TELEMETRY_UNAVAILABLE');
  }};
}
