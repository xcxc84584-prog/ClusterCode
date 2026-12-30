import {fail} from '../../contracts/primitives.mjs';
const columns=(r)=>r?{id:r.id,name:r.name,scopes:r.scopes,owner:r.owner_id,role:r.owner_role,kind:r.kind,createdAt:r.created_at,expiresAt:r.expires_at,revokedAt:r.revoked_at,generation:r.generation}:null;
const metadata=r=>{const v=columns(r);if(!v)return null;delete v.generation;delete v.owner;delete v.role;delete v.kind;return v;};
const one=rows=>rows[0]??null;
export function createDiagnosisStore(sql){
 return {
  async diagnosisIssue({id,hash,owner,role,kind,name,scopes,seconds,generation,maxActive}){
   // Each slot is unique under concurrent Worker isolates. Conflicts fail closed;
   // retry is explicit, never creates more than the configured cap.
   const rows=await sql`WITH slot AS (
    SELECT s FROM generate_series(1,${maxActive}::integer) s
    WHERE NOT EXISTS (SELECT 1 FROM cc_diagnosis_credential c WHERE c.owner_id=${owner}::uuid AND c.owner_role=${role} AND c.kind=${kind} AND c.slot=s AND c.expires_at>now() AND c.revoked_at IS NULL)
    ORDER BY s LIMIT 1
   ) INSERT INTO cc_diagnosis_credential(id,token_hash,owner_id,owner_role,kind,slot,name,scopes,generation,expires_at)
   SELECT ${id}::uuid,${hash},${owner}::uuid,${role},${kind},s,${name},${JSON.stringify(scopes)}::jsonb,${generation??null},now()+${seconds}*interval '1 second' FROM slot
   ON CONFLICT(owner_id,owner_role,kind,slot) DO UPDATE SET id=EXCLUDED.id,token_hash=EXCLUDED.token_hash,name=EXCLUDED.name,scopes=EXCLUDED.scopes,generation=EXCLUDED.generation,created_at=now(),expires_at=EXCLUDED.expires_at,revoked_at=NULL
   WHERE cc_diagnosis_credential.expires_at<=now() OR cc_diagnosis_credential.revoked_at IS NOT NULL RETURNING *`;
   if(!rows.length)fail('BACKPRESSURE','Credential capacity reached or concurrent issuance; retry.');
   return metadata(rows[0]);
  },
  async diagnosisResolve({hash,kind}){
   return columns(one(await sql`SELECT c.* FROM cc_diagnosis_credential c LEFT JOIN cc_iam_principal p ON p.id=c.owner_id
   WHERE c.token_hash=${hash} AND c.kind=${kind} AND c.revoked_at IS NULL AND c.expires_at>now()
   AND (c.owner_role='admin' OR (p.kind=c.owner_role AND (p.kind='user' OR p.expires_at>now())))`));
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
  async diagnosisAudit({principalId=null,principalType=null,actorType=null,tokenId=null,transport,operation,outcome,traceId}){
   await sql`INSERT INTO cc_iam_audit(principal_id,principal_type,event,outcome,trace_id,actor_type,token_id,transport,operation) VALUES(${principalId},${principalType},'diagnosis.command',${outcome},${traceId},${actorType},${tokenId},${transport},${operation})`;
  },
  async diagnosisLogs({user=null,actorType=null,tokenId=null,transport=null,event=null,hours=12,limit=20,cursor=null}){
   const rows=await sql`SELECT seq::text AS seq,ts,principal_id AS "principalId",principal_type AS "principalType",event,outcome,trace_id AS "traceId",actor_type AS "actorType",token_id AS "tokenId",transport,operation FROM cc_iam_audit
   WHERE ts>=now()-${hours}*interval '1 hour' AND (${user}::uuid IS NULL OR principal_id=${user}::uuid)
   AND (${actorType}::text IS NULL OR actor_type=${actorType}) AND (${tokenId}::uuid IS NULL OR token_id=${tokenId}::uuid)
   AND (${transport}::text IS NULL OR transport=${transport}) AND (${event}::text IS NULL OR event=${event})
   AND (${cursor}::bigint IS NULL OR seq<${cursor}::bigint) ORDER BY seq DESC LIMIT ${limit+1}`;
   return {items:rows.slice(0,limit),nextCursor:rows.length>limit?rows[limit-1].seq:null};
  }
 };
}
