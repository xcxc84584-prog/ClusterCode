import {neon} from '@neondatabase/serverless';
import {fail} from '../../contracts/primitives.mjs';
export function createNeonIdentityStore({url,sql=url?neon(url):null}={}){
  if(!sql)fail('SERVICE_UNAVAILABLE','DB02 identity store is not configured.');
  const one=rows=>rows[0]??null;
  return {
    async policy(){const p=one(await sql`SELECT revision,visitor_days AS "visitorDays",visitor_touch_min AS "visitorTouchMin",session_minutes AS "sessionMinutes",oauth_seconds AS "oauthSeconds",timeout_ms AS "timeoutMs" FROM cc_iam_policy WHERE singleton`);if(!p)fail('SERVICE_UNAVAILABLE','Identity schema is not initialized.');return p;},
    async configure({revision,visitorDays,visitorTouchMin,sessionMinutes,oauthSeconds,timeoutMs}){
      const p=one(await sql`UPDATE cc_iam_policy SET revision=revision+1,visitor_days=COALESCE(${visitorDays??null},visitor_days),visitor_touch_min=COALESCE(${visitorTouchMin??null},visitor_touch_min),session_minutes=COALESCE(${sessionMinutes??null},session_minutes),oauth_seconds=COALESCE(${oauthSeconds??null},oauth_seconds),timeout_ms=COALESCE(${timeoutMs??null},timeout_ms) WHERE singleton AND revision=${revision} RETURNING revision`);if(!p)fail('REVISION_CONFLICT','Refresh IAM policy.');return this.policy();
    },
    async visitor({hash,id,days,touchMin,create,touch=true,traceId}){
      // Atomic touch only for still-valid tickets. Read-only/session polling never extends TTL.
      let rows=touch?await sql`UPDATE cc_iam_principal SET last_active=now(), expires_at=GREATEST(expires_at,now()+${days}*interval '1 day') WHERE visitor_hash=${hash} AND expires_at>now() AND (last_active<=now()-${touchMin}*interval '1 minute' OR expires_at<=now()+${touchMin}*interval '1 minute') RETURNING id,kind,expires_at`:[];
      if(!rows.length)rows=await sql`SELECT id,kind,expires_at FROM cc_iam_principal WHERE visitor_hash=${hash} AND expires_at>now()`;
      if(rows.length||!create)return one(rows);
      return one(await sql`WITH person AS (INSERT INTO cc_iam_principal(id,kind,visitor_hash,expires_at) VALUES(${id},'visitor',${hash},now()+${days}*interval '1 day') ON CONFLICT(visitor_hash) DO NOTHING RETURNING id,kind,expires_at), logged AS (INSERT INTO cc_iam_audit(principal_id,principal_type,event,outcome,trace_id) SELECT id,kind,'iam.visitor.created','ok',${traceId} FROM person) SELECT * FROM person`);
    },
    async putFlow({stateHash,browserHash,provider,verifier,nonce,seconds}){await sql`INSERT INTO cc_iam_oauth(state_hash,browser_hash,provider,verifier,nonce,expires_at) VALUES(${stateHash},${browserHash},${provider},${verifier},${nonce},now()+${seconds}*interval '1 second')`;},
    async consumeFlow({stateHash,browserHash}){return one(await sql`DELETE FROM cc_iam_oauth WHERE state_hash=${stateHash} AND browser_hash=${browserHash} AND expires_at>now() RETURNING provider,verifier,nonce`);},
    async login({id,issuer,subject,name,email,hash,minutes,oldHash,provider,traceId}){
      return one(await sql`WITH person AS (INSERT INTO cc_iam_principal(id,kind,issuer,subject,display_name,email) VALUES(${id},'user',${issuer},${subject},${name},${email}) ON CONFLICT(issuer,subject) DO UPDATE SET display_name=EXCLUDED.display_name,email=EXCLUDED.email,last_active=now() RETURNING id,kind,display_name),
      revoked AS (DELETE FROM cc_iam_session WHERE token_hash=${oldHash??null}),
      session AS (INSERT INTO cc_iam_session(token_hash,principal_id,expires_at) SELECT ${hash},id,now()+${minutes}*interval '1 minute' FROM person RETURNING principal_id,expires_at), logged AS (INSERT INTO cc_iam_audit(principal_id,principal_type,event,outcome,provider,trace_id) SELECT id,kind,'iam.login','ok',${provider},${traceId} FROM person)
      SELECT person.id,person.kind,person.display_name,session.expires_at FROM person JOIN session ON session.principal_id=person.id`);
    },
    async session({hash}){return one(await sql`SELECT p.id,p.kind,p.display_name,s.expires_at FROM cc_iam_session s JOIN cc_iam_principal p ON p.id=s.principal_id WHERE s.token_hash=${hash} AND s.expires_at>now()`);},
    async revoke({hash,traceId}){return one(await sql`WITH revoked AS (DELETE FROM cc_iam_session WHERE token_hash=${hash} RETURNING principal_id AS id), logged AS (INSERT INTO cc_iam_audit(principal_id,principal_type,event,outcome,trace_id) SELECT id,'user','iam.logout','ok',${traceId} FROM revoked) SELECT * FROM revoked`);},
    async audit({principalId=null,principalType=null,event,outcome,provider=null,traceId}){await sql`INSERT INTO cc_iam_audit(principal_id,principal_type,event,outcome,provider,trace_id) VALUES(${principalId},${principalType},${event},${outcome},${provider},${traceId})`;},
    async logs({user=null,event=null,limit=20,cursor=null,hours=24,principaltype=null}){
      if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isInteger(hours)||hours<1||hours>744||cursor!==null&&!/^\d{1,19}$/.test(cursor)||user!==null&&!/^[0-9a-f-]{36}$/i.test(user)||principaltype!==null&&!['user','visitor','admin'].includes(principaltype))fail('INVALID_REQUEST','Invalid audit filter.');
      const rows=await sql`SELECT seq::text AS seq,ts,principal_id AS "principalId",principal_type AS "principalType",event,outcome,provider,trace_id AS "traceId" FROM cc_iam_audit WHERE ts>=now()-${hours}*interval '1 hour' AND (${user}::uuid IS NULL OR principal_id=${user}::uuid) AND (${event}::text IS NULL OR event=${event}) AND (${principaltype}::text IS NULL OR principal_type=${principaltype}) AND (${cursor}::bigint IS NULL OR seq<${cursor}::bigint) ORDER BY seq DESC LIMIT ${limit+1}`;return {source:'db02-iam',items:rows.slice(0,limit),nextCursor:rows.length>limit?rows[limit-1].seq:null};
    },
    async cleanup(){await sql`DELETE FROM cc_iam_oauth WHERE state_hash IN (SELECT state_hash FROM cc_iam_oauth WHERE expires_at<=now() LIMIT 1000)`;await sql`DELETE FROM cc_iam_session WHERE token_hash IN (SELECT token_hash FROM cc_iam_session WHERE expires_at<=now() LIMIT 1000)`;await sql`DELETE FROM cc_iam_principal WHERE kind='visitor' AND expires_at<=now() AND id IN (SELECT id FROM cc_iam_principal WHERE kind='visitor' AND expires_at<=now() LIMIT 1000)`;}
  };
}
