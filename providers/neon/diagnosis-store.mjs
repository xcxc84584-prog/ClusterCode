import {fail} from '../../contracts/primitives.mjs';
const columns=(r)=>r?{id:r.id,name:r.name,scopes:r.scopes,owner:r.owner_id,role:r.member_level!=null?'member':r.owner_role,...(r.member_level!=null?{memberLevel:r.member_level,memberName:r.level_name}:{}),kind:r.kind,createdAt:r.created_at,expiresAt:r.expires_at,revokedAt:r.revoked_at,generation:r.generation}:null;
const metadata=r=>{const v=columns(r);if(!v)return null;delete v.generation;delete v.owner;delete v.role;delete v.kind;return v;};
const one=rows=>rows[0]??null;
export function createDiagnosisStore(sql){
 return {
  async diagnosisIssue({id,hash,owner,role,kind,name,scopes,seconds,generation,maxActive,replaceHash=null}){
   let rows;try{rows=await sql`SELECT * FROM cc_issue_diagnosis_credential(${id}::uuid,${hash},${owner}::uuid,${role},${kind},${name},${JSON.stringify(scopes)}::jsonb,${seconds}::integer,${generation??null},${maxActive}::integer,${replaceHash})`;}
   catch(e){if(String(e.message).includes('Credential lifetime exceeds current policy'))fail('INVALID_REQUEST','Credential lifetime exceeds current policy.');if(String(e.message).includes('Credential capacity reached'))fail('BACKPRESSURE','Credential capacity reached.');throw e;}
   if(!rows.length)fail('BACKPRESSURE','Credential capacity reached.');
   return metadata(rows[0]);
  },
  async diagnosisResolve({hash,kind}){
   return columns(one(await sql`SELECT c.*,p.member_level,(SELECT level_name FROM cc_iam_member_level WHERE level_id=p.member_level) AS level_name FROM cc_diagnosis_credential c LEFT JOIN cc_iam_principal p ON p.id=c.owner_id
   WHERE c.token_hash=${hash} AND c.kind=${kind} AND c.revoked_at IS NULL AND c.expires_at>now()
   AND (c.owner_role='admin' OR (p.kind=c.owner_role AND NOT p.blocked AND (p.kind='user' OR p.expires_at>now())))`));
  },
  async diagnosisList({owner,role,limit,cursor=null}){
   const rows=await sql`SELECT * FROM cc_diagnosis_credential WHERE owner_id=${owner}::uuid AND owner_role=${role} AND kind='agent' AND (${cursor}::uuid IS NULL OR id>${cursor}::uuid) ORDER BY id LIMIT ${limit+1}`;
   return {items:rows.slice(0,limit).map(metadata),nextCursor:rows.length>limit?rows[limit-1].id:null};
  },
  async diagnosisDescribe({owner,role,id}){return metadata(one(await sql`SELECT * FROM cc_diagnosis_credential WHERE owner_id=${owner}::uuid AND owner_role=${role} AND id=${id}::uuid AND kind='agent'`));},
  async diagnosisRevoke({owner=null,role=null,id=null,all=false,hash=null,kind}){
   const rows=await sql`UPDATE cc_diagnosis_credential SET revoked_at=now() WHERE kind=${kind} AND revoked_at IS NULL AND ((${hash}::text IS NOT NULL AND token_hash=${hash}) OR (${owner}::uuid IS NOT NULL AND owner_id=${owner}::uuid AND owner_role=${role} AND (${all}::boolean OR id=${id}::uuid))) RETURNING id`;
   return {revoked:rows.length};
  },
  async diagnosisAudit({principalId=null,principalType=null,actorType=null,tokenId=null,targetId=null,provider=null,transport,operation,outcome,traceId}){
   await sql`INSERT INTO cc_iam_audit(principal_id,principal_type,event,outcome,trace_id,actor_type,token_id,target_id,transport,operation,provider) VALUES(${principalId},${principalType},'diagnosis.command',${outcome},${traceId},${actorType},${tokenId},${targetId},${transport},${operation},${provider})`;
  },
  async diagnosisLogs({user=null,actorType=null,tokenId=null,traceId=null,transport=null,event=null,provider=null,hours=12,limit=20,cursor=null,at=new Date().toISOString()}){
   const rows=await sql`SELECT seq::text AS seq,ts,principal_id AS "principalId",principal_type AS "principalType",event,outcome,provider,trace_id AS "traceId",actor_type AS "actorType",token_id AS "tokenId",target_id AS "targetId",transport,operation FROM cc_iam_audit
   WHERE ts>=${at}::timestamptz-${hours}*interval '1 hour' AND ts<=${at}::timestamptz AND (${user}::uuid IS NULL OR principal_id=${user}::uuid)
   AND (${actorType}::text IS NULL OR actor_type=${actorType}) AND (${tokenId}::uuid IS NULL OR token_id=${tokenId}::uuid OR target_id=${tokenId}::uuid)
   AND (${traceId}::uuid IS NULL OR trace_id=${traceId}::uuid) AND (${transport}::text IS NULL OR transport=${transport}) AND (${event}::text IS NULL OR event=${event})
   AND (${provider}::text IS NULL OR provider=${provider}) AND (${cursor}::bigint IS NULL OR seq<${cursor}::bigint) ORDER BY seq DESC LIMIT ${limit+1}`;
   return {asOf:at,items:rows.slice(0,limit),nextCursor:rows.length>limit?rows[limit-1].seq:null};
  }
 };
}
