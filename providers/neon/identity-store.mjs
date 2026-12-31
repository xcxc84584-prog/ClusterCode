import {createObservationStore} from './observation-store.mjs';
import {createControlStore} from './control-store.mjs';
import {createDiagnosisStore} from './diagnosis-store.mjs';
import {neon} from '@neondatabase/serverless';
import {runtimePolicyDefaults as defaults,runtimePolicyFields} from '../../contracts/public/iam-policy.mjs';
import {cleanupTaskId} from '../../contracts/public/task-apis.mjs';
import {fail} from '../../contracts/primitives.mjs';
export function createNeonIdentityStore({url,sql:injectedSql}={}){
  let queryTimeoutMs=defaults.identityQueryTimeoutMs;
  if(!injectedSql&&!url)fail('SERVICE_UNAVAILABLE','DB02 identity store is not configured.');
  function scopedSql(ctx={}){
    return async (...args)=>{
      if(ctx.signal?.aborted)fail('CANCELLED','Identity request cancelled before SQL.');
      const remaining=ctx.deadlineAt===undefined?queryTimeoutMs:Math.min(queryTimeoutMs,ctx.deadlineAt-Date.now());
      if(remaining<=0)fail('CANCELLED','Identity request deadline elapsed.');
      const timeout=AbortSignal.timeout(remaining),signal=ctx.signal?AbortSignal.any([timeout,ctx.signal]):timeout;
      try{return await (injectedSql??neon(url,{fetchOptions:{signal}}))(...args);}
      catch(error){if(signal.aborted)fail('OUTCOME_UNKNOWN','SQL outcome is unknown after cancellation; check operation state.');throw error;}
    };
  }
  function implementation(sql){
  const one=rows=>rows[0]??null;
  const taskId=id=>{if(id!==cleanupTaskId)fail('UNKNOWN_TASK','Unknown task.');};
  const taskView=row=>row?{id:row.id,state:row.state,revision:row.revision,checkpoint:row.checkpoint,updatedAt:row.updated_at}:null;
  return {
    ...createDiagnosisStore(sql),...createControlStore(sql),...createObservationStore(sql),
    async runtimeGet(){const row=one(await sql`SELECT revision,settings AS "values" FROM cc_runtime_policy WHERE singleton`);if(!row)fail('SERVICE_UNAVAILABLE','Runtime policy missing.');return {revision:row.revision,values:{...defaults,...row.values}};},
    async runtimeConfigure({revision,patch},ctx={}){if(!patch||!Object.keys(patch).length||Object.entries(patch).some(([key,value])=>!runtimePolicyFields.some(f=>f.key===key&&Number.isInteger(value)&&value>=f.min&&value<=f.max)))fail('INVALID_VALUE','Invalid runtime policy patch.');const row=one(await sql`WITH changed AS (UPDATE cc_runtime_policy SET revision=revision+1,settings=settings||${JSON.stringify(patch)}::jsonb WHERE singleton AND revision=${revision} RETURNING revision,settings AS "values"),
      logged AS (INSERT INTO cc_iam_audit(principal_id,principal_type,event,outcome,trace_id,operation) SELECT ${ctx.actor?.id??null}::uuid,${ctx.actor?.role??null},'control.configuration','ok',${ctx.traceId??crypto.randomUUID()}::uuid,'database.runtime.configure' FROM changed) SELECT * FROM changed`);if(!row)fail('REVISION_CONFLICT','Refresh runtime policy.');return {revision:row.revision,values:{...defaults,...row.values}};},
    async policy(){const p=one(await sql`SELECT revision,visitor_days AS "visitorDays",visitor_touch_min AS "visitorTouchMin",session_minutes AS "sessionMinutes",oauth_seconds AS "oauthSeconds",timeout_ms AS "timeoutMs" FROM cc_iam_policy WHERE singleton`);if(!p)fail('SERVICE_UNAVAILABLE','Identity schema is not initialized.');return p;},
    async configure({revision,visitorDays,visitorTouchMin,sessionMinutes,oauthSeconds,timeoutMs},ctx={}){
      const p=one(await sql`WITH changed AS (UPDATE cc_iam_policy SET revision=revision+1,visitor_days=COALESCE(${visitorDays??null},visitor_days),visitor_touch_min=COALESCE(${visitorTouchMin??null},visitor_touch_min),session_minutes=COALESCE(${sessionMinutes??null},session_minutes),oauth_seconds=COALESCE(${oauthSeconds??null},oauth_seconds),timeout_ms=COALESCE(${timeoutMs??null},timeout_ms) WHERE singleton AND revision=${revision} RETURNING revision),
      logged AS (INSERT INTO cc_iam_audit(principal_id,principal_type,event,outcome,trace_id,operation) SELECT ${ctx.actor?.id??null}::uuid,${ctx.actor?.role??null},'control.configuration','ok',${ctx.traceId??crypto.randomUUID()}::uuid,'database.iam.configure' FROM changed) SELECT revision FROM changed`);if(!p)fail('REVISION_CONFLICT','Refresh IAM policy.');return this.policy();
    },
    async visitor({hash,id,days,touchMin,create,touch=true,traceId}){
      // Atomic touch only for still-valid tickets. Read-only/session polling never extends TTL.
      let rows=!create&&touch?await sql`UPDATE cc_iam_principal SET last_active=now(), expires_at=GREATEST(expires_at,now()+${days}*interval '1 day') WHERE visitor_hash=${hash} AND expires_at>now() AND NOT blocked AND (last_active<=now()-${touchMin}*interval '1 minute' OR expires_at<=now()+${touchMin}*interval '1 minute') RETURNING id,kind,blocked,expires_at`:[];
      if(!create&&!rows.length)rows=await sql`SELECT id,kind,blocked,expires_at FROM cc_iam_principal WHERE visitor_hash=${hash} AND expires_at>now()`;
      if(rows.length||!create){
        if(!create&&touch&&!rows.length)await sql`WITH removed AS (DELETE FROM cc_iam_principal WHERE kind='visitor' AND visitor_hash=${hash} AND expires_at<=now() AND NOT blocked RETURNING id), logged AS (INSERT INTO cc_iam_audit(principal_id,principal_type,event,outcome,trace_id) SELECT id,'visitor','iam.visitor.expired','ok',${traceId??crypto.randomUUID()} FROM removed) SELECT id FROM removed`;
        return one(rows);
      }
      return one(await sql`WITH person AS (INSERT INTO cc_iam_principal(id,kind,visitor_hash,expires_at) VALUES(${id},'visitor',${hash},now()+${days}*interval '1 day') ON CONFLICT(visitor_hash) DO NOTHING RETURNING id,kind,blocked,expires_at), logged AS (INSERT INTO cc_iam_audit(principal_id,principal_type,event,outcome,trace_id) SELECT id,kind,'iam.visitor.created','ok',${traceId} FROM person) SELECT * FROM person`);
    },
    async putFlow({stateHash,browserHash,provider,verifier,nonce,seconds}){await sql`INSERT INTO cc_iam_oauth(state_hash,browser_hash,provider,verifier,nonce,expires_at) VALUES(${stateHash},${browserHash},${provider},${verifier},${nonce},now()+${seconds}*interval '1 second')`;},
    async consumeFlow({stateHash,browserHash}){return one(await sql`DELETE FROM cc_iam_oauth WHERE state_hash=${stateHash} AND browser_hash=${browserHash} AND expires_at>now() RETURNING provider,verifier,nonce`);},
    async login({id,issuer,subject,name,email,hash,minutes,oldHash,provider,traceId,expectedPrincipalId=null}){
      return one(await sql`WITH person AS (INSERT INTO cc_iam_principal(id,kind,issuer,subject,display_name,email) VALUES(${id},'user',${issuer},${subject},${name},${email}) ON CONFLICT(issuer,subject) DO UPDATE SET display_name=EXCLUDED.display_name,email=EXCLUDED.email,last_active=now() WHERE ${expectedPrincipalId}::uuid IS NULL OR cc_iam_principal.id=${expectedPrincipalId}::uuid RETURNING id,kind,display_name,blocked,member_level),
      revoked AS (DELETE FROM cc_iam_session WHERE token_hash=${oldHash??null} AND EXISTS(SELECT 1 FROM person)),
      session AS (INSERT INTO cc_iam_session(token_hash,principal_id,expires_at) SELECT ${hash},id,now()+${minutes}*interval '1 minute' FROM person RETURNING principal_id,expires_at), logged AS (INSERT INTO cc_iam_audit(principal_id,principal_type,event,outcome,provider,trace_id) SELECT id,CASE WHEN blocked THEN 'blacklist' WHEN member_level IS NOT NULL THEN 'member' ELSE kind END,'iam.login','ok',${provider},${traceId} FROM person)
      SELECT person.id,person.kind,person.display_name,person.blocked,person.member_level,(SELECT level_name FROM cc_iam_member_level WHERE level_id=person.member_level) AS level_name,session.expires_at FROM person JOIN session ON session.principal_id=person.id`);
    },
    async session({hash}){return one(await sql`SELECT p.id,p.kind,p.display_name,p.blocked,p.member_level,(SELECT level_name FROM cc_iam_member_level WHERE level_id=p.member_level) AS level_name,s.expires_at FROM cc_iam_session s JOIN cc_iam_principal p ON p.id=s.principal_id WHERE s.token_hash=${hash} AND s.expires_at>now()`);},
    async revoke({hash,traceId}){return one(await sql`WITH revoked AS (DELETE FROM cc_iam_session WHERE token_hash=${hash} RETURNING principal_id AS id), logged AS (INSERT INTO cc_iam_audit(principal_id,principal_type,event,outcome,trace_id) SELECT id,'user','iam.logout','ok',${traceId} FROM revoked) SELECT * FROM revoked`);},
    async audit({principalId=null,principalType=null,event,outcome,provider=null,traceId}){await sql`INSERT INTO cc_iam_audit(principal_id,principal_type,event,outcome,provider,trace_id) VALUES(${principalId},${principalType},${event},${outcome},${provider},${traceId})`;},
    async logs({user=null,event=null,limit=20,cursor=null,hours=24,principaltype=null}){
      if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isInteger(hours)||hours<1||hours>744||cursor!==null&&!/^\d{1,19}$/.test(cursor)||user!==null&&!/^[0-9a-f-]{36}$/i.test(user)||principaltype!==null&&!['user','visitor','admin','member','blacklist'].includes(principaltype))fail('INVALID_REQUEST','Invalid audit filter.');
      const rows=await sql`SELECT seq::text AS seq,ts,principal_id AS "principalId",principal_type AS "principalType",event,outcome,provider,trace_id AS "traceId" FROM cc_iam_audit WHERE ts>=now()-${hours}*interval '1 hour' AND (${user}::uuid IS NULL OR principal_id=${user}::uuid) AND (${event}::text IS NULL OR event=${event}) AND (${principaltype}::text IS NULL OR principal_type=${principaltype}) AND (${cursor}::bigint IS NULL OR seq<${cursor}::bigint) ORDER BY seq DESC LIMIT ${limit+1}`;return {source:'db02-iam',items:rows.slice(0,limit),nextCursor:rows.length>limit?rows[limit-1].seq:null};
    },
    async taskClaim({id,lease,leaseSeconds}){taskId(id);return taskView(one(await sql`INSERT INTO cc_runtime_task(id,state,lease_id,lease_until) VALUES(${id},'running',${lease}::uuid,now()+${leaseSeconds}*interval '1 second') ON CONFLICT(id) DO UPDATE SET state='running',revision=cc_runtime_task.revision+1,lease_id=EXCLUDED.lease_id,lease_until=EXCLUDED.lease_until,checkpoint=CASE WHEN cc_runtime_task.state='completed' THEN '{"batches":0}'::jsonb ELSE cc_runtime_task.checkpoint END,updated_at=now() WHERE cc_runtime_task.state<>'running' OR cc_runtime_task.lease_until<=now() RETURNING id,state,revision,checkpoint,updated_at`));},
    async taskSave({id,lease,revision,state,checkpoint,leaseSeconds}){taskId(id);if(!['running','paused','completed'].includes(state)||!Number.isSafeInteger(checkpoint?.batches)||checkpoint.batches<0)fail('INVALID_REQUEST','Invalid checkpoint.');return taskView(one(await sql`UPDATE cc_runtime_task SET state=${state},revision=revision+1,checkpoint=${JSON.stringify(checkpoint)}::jsonb,lease_id=CASE WHEN ${state}='running' THEN lease_id ELSE NULL END,lease_until=CASE WHEN ${state}='running' THEN now()+${leaseSeconds}*interval '1 second' ELSE NULL END,updated_at=now() WHERE id=${id} AND revision=${revision} AND lease_id=${lease}::uuid AND lease_until>now() RETURNING id,state,revision,checkpoint,updated_at`));},
    async taskStatus({id}){taskId(id);return taskView(one(await sql`SELECT id,state,revision,checkpoint,updated_at FROM cc_runtime_task WHERE id=${id}`));},
    async cleanup({batch=defaults.cleanupBatch}={}){if(!Number.isInteger(batch)||batch<1||batch>10000)fail('INVALID_REQUEST','Invalid cleanup batch.');const oauth=await sql`DELETE FROM cc_iam_oauth WHERE state_hash IN (SELECT state_hash FROM cc_iam_oauth WHERE expires_at<=now() LIMIT ${batch}) RETURNING 1`;const sessions=await sql`DELETE FROM cc_iam_session WHERE token_hash IN (SELECT token_hash FROM cc_iam_session WHERE expires_at<=now() LIMIT ${batch}) RETURNING 1`;const visitors=await sql`DELETE FROM cc_iam_principal WHERE kind='visitor' AND expires_at<=now() AND id IN (SELECT id FROM cc_iam_principal WHERE kind='visitor' AND expires_at<=now() LIMIT ${batch}) RETURNING 1`;const credentials=await sql`DELETE FROM cc_diagnosis_credential WHERE id IN (SELECT id FROM cc_diagnosis_credential WHERE expires_at<=now() ORDER BY expires_at LIMIT ${batch}) AND expires_at<=now() RETURNING 1`;const events=await createObservationStore(sql).controlObservationcleanup({batch});return {oauth:oauth.length,sessions:sessions.length,visitors:visitors.length,credentials:credentials.length,observations:events.deleted,more:events.more||[oauth,sessions,visitors,credentials].some(r=>r.length===batch)};}
  };
  }
  // Context is per operation (never shared mutable context across requests).
  // Provider timeouts and the caller deadline are applied to every SQL subrequest.
  const methods=Object.keys(implementation(scopedSql()));
  const adapter={setRuntimePolicy(policy){queryTimeoutMs=policy.identityQueryTimeoutMs;}};
  for(const op of methods)adapter[op]=(args,ctx={})=>implementation(scopedSql(ctx))[op](args,ctx);
  return adapter;

}
