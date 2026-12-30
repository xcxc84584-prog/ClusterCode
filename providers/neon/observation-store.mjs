import {validObservationBatch,observationFilter} from '../../contracts/public/observations.mjs';
import {fail} from '../../contracts/primitives.mjs';
export function createObservationStore(sql){
 return {
  async controlObservationappend(batch){
   if(!validObservationBatch(batch))fail('INVALID_REQUEST','Invalid operational observation batch.');
   const {traceId,kind,rows}=batch;
   const result=await sql`WITH input AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify(rows.map((r,ordinal)=>({...r,ordinal})))}::jsonb) AS r(ordinal integer,event text,provider text,capability text,outcome text,"durationMs" double precision,count integer,"principalId" uuid,"principalType" text,"samplePermille" integer)),
   added AS (INSERT INTO cc_operational_event(trace_id,kind,ordinal,event,provider,capability,outcome,duration_ms,occurrences,principal_id,principal_type,sample_permille)
    SELECT ${traceId}::uuid,${kind},ordinal,event,provider,capability,outcome,"durationMs",count,"principalId","principalType","samplePermille" FROM input ON CONFLICT(trace_id,kind,ordinal) DO NOTHING RETURNING occurrences)
   SELECT COALESCE(sum(occurrences),0)::text AS inserted FROM added`;
   return {inserted:Number(result[0].inserted)};
  },
  async controlObservationquery(args){
   const a=observationFilter(args);
   const rows=await sql`SELECT seq::text,ts,trace_id AS "traceId",kind,event,provider,capability,outcome,duration_ms AS "durationMs",occurrences AS count,principal_id AS "principalId",principal_type AS "principalType",sample_permille AS "samplePermille" FROM cc_operational_event
    WHERE ts>${a.at}::timestamptz-${a.hours}*interval '1 hour' AND ts<=${a.at}::timestamptz
    AND (${a.kind}::text IS NULL OR kind=${a.kind}) AND (${a.user}::uuid IS NULL OR principal_id=${a.user}::uuid)
    AND (${a.principaltype}::text IS NULL OR principal_type=${a.principaltype}) AND (${a.event}::text IS NULL OR event=${a.event})
    AND (${a.provider}::text IS NULL OR provider=${a.provider}) AND (${a.capability}::text IS NULL OR capability=${a.capability})
    AND (${a.outcome}::text IS NULL OR outcome=${a.outcome}) AND (${a.cursor}::bigint IS NULL OR seq<${a.cursor}::bigint)
    ORDER BY seq DESC LIMIT ${a.limit+1}`;
   return {source:'db02-operational-observations',at:a.at,hours:a.hours,items:rows.slice(0,a.limit).map(r=>({...r,count:Number(r.count),samplePermille:Number(r.samplePermille),durationMs:r.durationMs===null?null:Number(r.durationMs)})),nextCursor:rows.length>a.limit?rows[a.limit-1].seq:null};
  },
  async controlObservationmetrics({minutes}){
   if(!Number.isInteger(minutes)||minutes<5||minutes>43200)fail('INVALID_REQUEST','Invalid observation window.');
   const rows=await sql`WITH recent AS MATERIALIZED (SELECT * FROM cc_operational_event WHERE kind='provider' AND ts>=now()-${minutes}*interval '1 minute' ORDER BY ts DESC,seq DESC LIMIT 50001), bounded AS (SELECT * FROM recent ORDER BY ts DESC,seq DESC LIMIT 50000) SELECT provider AS id,capability,count(*)::text AS count,count(*) FILTER(WHERE outcome='failed')::text AS failed,count(*) FILTER(WHERE outcome='cancelled')::text AS cancelled,avg(duration_ms) AS "meanLatencyMs",percentile_cont(0.95) WITHIN GROUP(ORDER BY duration_ms) AS "p95Ms",min(sample_permille) AS "minSamplePermille",max(ts) AS last,(SELECT count(*)>50000 FROM recent) AS truncated FROM bounded GROUP BY provider,capability ORDER BY provider,capability LIMIT 100`;
   return {source:'db02-sampled-provider-observations',minutes,estimatedTotal:false,sampleLimit:50000,truncated:rows.some(r=>r.truncated===true||r.truncated==='t'),items:rows.map(({truncated,...r})=>({...r,count:Number(r.count),failed:Number(r.failed),cancelled:Number(r.cancelled),meanLatencyMs:r.meanLatencyMs===null?null:Number(r.meanLatencyMs),p95Ms:r.p95Ms===null?null:Number(r.p95Ms),minSamplePermille:Number(r.minSamplePermille)}))};
  },
  async controlObservationcleanup({batch}){
   if(!Number.isInteger(batch)||batch<1||batch>10000)fail('INVALID_REQUEST','Invalid observation cleanup batch.');
   const rows=await sql`DELETE FROM cc_operational_event WHERE seq IN (SELECT seq FROM cc_operational_event WHERE ts<now()-COALESCE((SELECT (settings->>'observationRetentionDays')::integer FROM cc_runtime_policy WHERE singleton),7)*interval '1 day' ORDER BY ts,seq LIMIT ${batch}) RETURNING 1`;
   return {deleted:rows.length,more:rows.length===batch};
  }
 };
}
