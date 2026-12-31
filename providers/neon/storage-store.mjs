import {neon} from '@neondatabase/serverless';
import {runtimePolicyDefaults as defaults} from '../../contracts/public/iam-policy.mjs';
export function createNeonStorageStore({url,sql:injectedSql}={}){
 const sqlFor=ctx=>injectedSql??neon(url,{fetchOptions:{signal:ctx?.signal?AbortSignal.any([ctx.signal,AbortSignal.timeout(defaults.identityQueryTimeoutMs)]):AbortSignal.timeout(defaults.identityQueryTimeoutMs)}});
 const first=rows=>rows[0]??null;
 const status=rows=>first(rows)?.state;
 return {
  async usage(owner,ctx){const sql=sqlFor(ctx),r=first(await sql`SELECT cc_storage_quota(${owner}::uuid)::text AS quota,COALESCE(a.used_bytes,0)::text AS used,COALESCE(a.reserved_bytes,0)::text AS reserved,COALESCE(a.lru_enabled,true) AS lru FROM cc_iam_principal p LEFT JOIN cc_storage_account a ON a.principal_id=p.id WHERE p.id=${owner}::uuid`);return r&&{totalBytes:r.quota===null?null:Number(r.quota),usedBytes:Number(r.used),reservedBytes:Number(r.reserved),lruEnabled:r.lru};},
  async page(owner,{prefix,after,limit},ctx){const sql=sqlFor(ctx),rows=await sql`SELECT h.path,h.revision,b.hash,b.size FROM cc_storage_head h JOIN cc_storage_block b ON b.principal_id=h.principal_id AND b.revision=h.revision WHERE h.principal_id=${owner}::uuid AND h.path COLLATE "C">=${prefix} AND (${prefix}='' OR h.path COLLATE "C"<${prefix.slice(0,-1)+'0'}) AND left(h.path,length(${prefix}))=${prefix} AND (${after}::text IS NULL OR h.path COLLATE "C">${after}) ORDER BY h.path COLLATE "C" LIMIT ${limit+1}`;return {items:rows.slice(0,limit),nextCursor:rows.length>limit?rows[limit-1].path:null};},
  async find(owner,path,revision,ctx){const sql=sqlFor(ctx);return first(await sql`SELECT b.operation,b.revision,b.hash,b.size FROM cc_storage_block b WHERE b.principal_id=${owner}::uuid AND b.path=${path} AND b.state='committed' AND b.revision=COALESCE(${revision}::text,(SELECT h.revision FROM cc_storage_head h WHERE h.principal_id=${owner}::uuid AND h.path=${path}))`);},
  async expired(limit,ctx){const sql=sqlFor(ctx);return sql`SELECT principal_id AS owner,operation AS id FROM cc_storage_block WHERE state IN ('reserved','deleting') AND expires_at<=now() ORDER BY expires_at LIMIT ${limit}`;},
  async lru(owner,enabled,ctx){const sql=sqlFor(ctx);return first(await sql`INSERT INTO cc_storage_account(principal_id,lru_enabled) VALUES(${owner}::uuid,${enabled}) ON CONFLICT(principal_id) DO UPDATE SET lru_enabled=EXCLUDED.lru_enabled RETURNING lru_enabled AS enabled`);},
  async reserve(owner,b,ctx){const sql=sqlFor(ctx);return status(await sql`SELECT cc_storage_reserve(${owner}::uuid,${b.id}::uuid,${b.path},${b.revision},${b.expected},${b.hash},${b.size}) AS state`);},
  async commit(owner,id,ctx){const sql=sqlFor(ctx);return status(await sql`SELECT cc_storage_commit(${owner}::uuid,${id}::uuid) AS state`);},
  async cancel(owner,id,ctx){const sql=sqlFor(ctx);return first(await sql`SELECT cc_storage_cancel(${owner}::uuid,${id}::uuid) AS changed`)?.changed===true;},
  async release(owner,id,ctx){const sql=sqlFor(ctx);return first(await sql`SELECT cc_storage_release(${owner}::uuid,${id}::uuid) AS changed`)?.changed===true;}
 };
}
