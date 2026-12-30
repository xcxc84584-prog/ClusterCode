import {validLevelId,validLevelName,identityType} from '../../contracts/public/identity-types.mjs';
import {uuid} from '../../contracts/public/diagnosis-policy.mjs';
import {fail} from '../../contracts/primitives.mjs';
const one=rows=>rows[0]??null;
export function createControlStore(sql){
 return {
  async controlMemberlevels({after=0,limit=100}={}){
   if(!Number.isInteger(after)||after<0||after>2147483647||!Number.isInteger(limit)||limit<1||limit>100)fail('INVALID_REQUEST','Invalid level page.');
   const rows=await sql`SELECT level_id AS id,level_name AS name FROM cc_iam_member_level WHERE level_id>${after} ORDER BY level_id LIMIT ${limit+1}`;
   return {items:rows.slice(0,limit),nextCursor:rows.length>limit?rows[limit-1].id:null};
  },
  async controlMemberregister({id,name},ctx={}){
   if(!validLevelId(id)||!validLevelName(name))fail('INVALID_VALUE','Invalid member level.');
   const row=one(await sql`WITH added AS (INSERT INTO cc_iam_member_level(level_id,level_name) VALUES(${id},${name}) ON CONFLICT DO NOTHING RETURNING level_id AS id,level_name AS name),
    logged AS (INSERT INTO cc_iam_audit(principal_id,principal_type,event,outcome,trace_id,operation) SELECT ${ctx.actor?.id??null}::uuid,'admin','iam.level.register','ok',${ctx.traceId??crypto.randomUUID()}::uuid,'database.control.memberregister' FROM added) SELECT * FROM added`);
   if(!row)fail('REVISION_CONFLICT','Level ID or name already registered.');return row;
  },
  async controlPrincipal({id}){
   if(!uuid(id))fail('INVALID_REQUEST','Invalid principal.');
   const r=one(await sql`SELECT id,kind,blocked,member_level,identity_revision AS revision,(SELECT level_name FROM cc_iam_member_level WHERE level_id=member_level) AS level_name FROM cc_iam_principal WHERE id=${id}::uuid`);
   if(!r)fail('INVALID_IDENTITY','Principal not found.');return {id:r.id,kind:r.kind,type:identityType(r),revision:r.revision,memberLevel:r.member_level,memberName:r.level_name};
  },
  async controlPrincipalset({id,type,level,revision},ctx={}){
   if(!uuid(id)||!['blacklist','member','user','visitor'].includes(type)||!Number.isInteger(revision)||revision<0||(type==='member'?!validLevelId(level):level!==undefined))fail('INVALID_REQUEST','Invalid identity update.');
   const r=one(await sql`WITH changed AS (UPDATE cc_iam_principal SET blocked=${type==='blacklist'},member_level=CASE WHEN ${type}='blacklist' THEN member_level ELSE ${level??null}::integer END,identity_revision=identity_revision+1 WHERE id=${id}::uuid AND identity_revision=${revision} AND (${type}='blacklist' OR (${type} IN ('user','member') AND kind='user') OR (${type}='visitor' AND kind='visitor')) AND (${level??null}::integer IS NULL OR EXISTS(SELECT 1 FROM cc_iam_member_level WHERE level_id=${level??null}::integer)) RETURNING id,kind,blocked,member_level,identity_revision AS revision),
    revoked AS (UPDATE cc_diagnosis_credential SET revoked_at=now() WHERE kind='agent' AND revoked_at IS NULL AND owner_id IN (SELECT id FROM changed WHERE blocked)),
    logged AS (INSERT INTO cc_iam_audit(principal_id,principal_type,event,outcome,trace_id,actor_type,target_id,operation) SELECT ${ctx.actor?.id??null}::uuid,'admin','iam.identity.changed','ok',${ctx.traceId??crypto.randomUUID()}::uuid,'admin',id,'database.control.principalset' FROM changed) SELECT *, (SELECT level_name FROM cc_iam_member_level WHERE level_id=member_level) AS level_name FROM changed`);
   if(!r)fail('REVISION_CONFLICT','Refresh principal revision, level and login kind.');return {id:r.id,kind:r.kind,type:identityType(r),revision:r.revision,memberLevel:r.member_level,memberName:r.level_name};
  },
  async controlGet(){const r=one(await sql`SELECT cc_control_snapshot() AS snapshot`);if(!r?.snapshot)fail('SERVICE_UNAVAILABLE','Control authority unavailable.');return r.snapshot;},
  async controlConfigure({revision,identities,disabled,selected},ctx={}){
   const map=(v,check)=>v===undefined||v&&typeof v==='object'&&!Array.isArray(v)&&Object.entries(v).length<=512&&Object.entries(v).every(check);
   if(!Number.isSafeInteger(revision)||revision<0||!map(identities,([k,v])=>/^[a-z][a-z0-9.-]{1,127}$/.test(k)&&['sapi','mapi'].includes(v))||!map(disabled,([k,v])=>/^[a-z][a-z0-9.-]{1,127}$/.test(k)&&v===true)||!map(selected,([k,v])=>k==='password.verify'&&typeof v==='string'&&/^[a-z][a-z0-9-]{0,31}$/.test(v)))fail('INVALID_REQUEST','Invalid control update.');
   const row=one(await sql`WITH changed AS (UPDATE cc_control_state SET revision=revision+1,identities=COALESCE(${identities===undefined?null:JSON.stringify(identities)}::jsonb,identities),disabled=COALESCE(${disabled===undefined?null:JSON.stringify(disabled)}::jsonb,disabled),password_epoch=password_epoch+CASE WHEN selected IS DISTINCT FROM COALESCE(${selected===undefined?null:JSON.stringify(selected)}::jsonb,selected) THEN 1 ELSE 0 END,selected=COALESCE(${selected===undefined?null:JSON.stringify(selected)}::jsonb,selected) WHERE singleton AND revision=${revision} RETURNING revision,identities,disabled,selected,password_epoch),
   logged AS (INSERT INTO cc_iam_audit(principal_id,principal_type,event,outcome,trace_id,operation) SELECT ${ctx.actor?.id??null}::uuid,${ctx.actor?.role??null},'control.configuration','ok',${ctx.traceId??crypto.randomUUID()}::uuid,'database.control.configure' FROM changed)
   SELECT jsonb_build_object('revision',c.revision,'identities',c.identities,'disabled',c.disabled,'selected',c.selected,'passwordEpoch',c.password_epoch,'runtimeRevision',r.revision,'iamRevision',i.revision) AS snapshot FROM changed c CROSS JOIN cc_runtime_policy r CROSS JOIN cc_iam_policy i WHERE r.singleton AND i.singleton`);
   if(!row)fail('REVISION_CONFLICT','Refresh control state.');return row.snapshot;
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
