import {fail} from '../../contracts/primitives.mjs';
const one=rows=>rows[0]??null;
export function createControlStore(sql){
 return {
  async controlGet(){const r=one(await sql`SELECT cc_control_snapshot() AS snapshot`);if(!r?.snapshot)fail('SERVICE_UNAVAILABLE','Control authority unavailable.');return r.snapshot;},
  async controlConfigure({revision,identities,disabled},ctx={}){
   const row=one(await sql`WITH changed AS (UPDATE cc_control_state SET revision=revision+1,identities=COALESCE(${identities===undefined?null:JSON.stringify(identities)}::jsonb,identities),disabled=COALESCE(${disabled===undefined?null:JSON.stringify(disabled)}::jsonb,disabled) WHERE singleton AND revision=${revision} RETURNING revision),
   logged AS (INSERT INTO cc_iam_audit(principal_id,principal_type,event,outcome,trace_id,operation) SELECT ${ctx.actor?.id??null}::uuid,${ctx.actor?.role??null},'control.configuration','ok',${ctx.traceId??crypto.randomUUID()}::uuid,'database.control.configure' FROM changed)
   SELECT revision FROM changed`);
   if(!row)fail('REVISION_CONFLICT','Refresh control state.');return this.controlGet();
  },
  async controlPlan({id,owner,plan,seconds}){
   const row=one(await sql`INSERT INTO cc_control_reset(id,owner,plan,expires_at) VALUES(${id}::uuid,${owner}::uuid,${JSON.stringify(plan)}::jsonb,now()+${seconds}*interval '1 second') RETURNING id,expires_at`);
   return {id:row.id,expiresAt:row.expires_at,...plan};
  },
  async controlReset({id,owner,revision,scope,selectors}){
   const row=one(await sql`SELECT cc_control_apply_reset(${id}::uuid,${owner}::uuid,${revision},${scope},${JSON.stringify(selectors)}::jsonb) AS result`);
   if(!row?.result)fail('STALE_RESET_PLAN','Refresh reset plan.');return row.result;
  },
  async controlStatus({id,owner}){
   const row=one(await sql`SELECT id,plan,expires_at,committed_at,result FROM cc_control_reset WHERE id=${id}::uuid AND owner=${owner}::uuid`);
   if(!row)fail('UNKNOWN_RESET_JOB','Unknown reset job.');return row.result??{id:row.id,status:Date.parse(row.expires_at)<=Date.now()?'expired':'planned',scope:row.plan.scope,targets:row.plan.targets,expiresAt:row.expires_at};
  },
  async controlMetrics({minutes}){
   if(!Number.isInteger(minutes)||minutes<5||minutes>43200)fail('INVALID_REQUEST','Invalid observation window.');
   const rows=await sql`SELECT provider AS id,count(*)::text AS count,count(*) FILTER(WHERE outcome='failed')::text AS failed,max(ts) AS last FROM cc_iam_audit WHERE provider IS NOT NULL AND ts>=now()-${minutes}*interval '1 minute' GROUP BY provider ORDER BY provider LIMIT 100`;
   return {source:'db02-provider-audit',minutes,items:rows.map(r=>({id:r.id,count:Number(r.count),failed:Number(r.failed),last:r.last}))};
  },
  async controlHistory({owner,limit=20,cursor=null}){
   const rows=await sql`SELECT id,plan,expires_at,result FROM cc_control_reset WHERE owner=${owner}::uuid AND (${cursor}::uuid IS NULL OR id<${cursor}::uuid) ORDER BY id DESC LIMIT ${limit+1}`;
   return {items:rows.slice(0,limit).map(r=>r.result??{id:r.id,status:Date.parse(r.expires_at)<=Date.now()?'expired':'planned',scope:r.plan.scope,targets:r.plan.targets,expiresAt:r.expires_at}),nextCursor:rows.length>limit?rows[limit-1].id:null};
  }
 };
}
