import {neon} from '@neondatabase/serverless';
import {runtimePolicyDefaults as defaults} from '../../contracts/public/iam-policy.mjs';

function makeTimeoutSignal(ctx){
  if(ctx?.signal?.aborted)throw Object.assign(Error('Storage operation cancelled'),{code:'CANCELLED'});
  const remaining=Math.min(defaults.identityQueryTimeoutMs,ctx?.deadlineAt===undefined?Infinity:ctx.deadlineAt-Date.now());
  if(remaining<=0)throw Object.assign(Error('Storage deadline elapsed'),{code:'CANCELLED'});
  const timeout=AbortSignal.timeout(remaining);
  return ctx?.signal?AbortSignal.any([ctx.signal,timeout]):timeout;
}

export function createNeonStorageStore({url,sql:injectedSql}={}){
  const sqlFor=ctx=>async(...args)=>{
    const signal=makeTimeoutSignal(ctx);
    try{return await (injectedSql??neon(url,{fetchOptions:{signal}}))(...args);}
    catch(error){if(signal.aborted)throw Object.assign(Error('Storage SQL outcome unknown; reconcile operation state'),{code:'OUTCOME_UNKNOWN'});throw error;}
  };
  const first=rows=>rows[0]??null;
  const status=rows=>first(rows)?.state;

  return {
    async usage(owner,ctx){
      const sql=sqlFor(ctx);
      const r=first(await sql`
        SELECT cc_storage_quota(${owner}::uuid)::text AS quota,
               COALESCE(a.used_bytes,0)::text AS used,
               COALESCE(a.reserved_bytes,0)::text AS reserved,
               COALESCE(a.logical_bytes,a.used_bytes,0)::text AS logical,
               COALESCE(a.current_bytes,a.used_bytes,0)::text AS current,
               COALESCE(a.history_bytes,0)::text AS history,
               COALESCE(a.physical_bytes,a.used_bytes,0)::text AS physical,
               COALESCE(a.generation,0)::text AS generation,
               COALESCE(a.lru_enabled,true) AS lru
        FROM cc_iam_principal p
        LEFT JOIN cc_storage_account a ON a.principal_id=p.id
        WHERE p.id=${owner}::uuid
      `);
      if(!r)return null;
      return {
        totalBytes:r.quota===null?null:Number(r.quota),
        usedBytes:Number(r.used),
        reservedBytes:Number(r.reserved),
        logicalBytes:Number(r.logical),
        currentBytes:Number(r.current),
        historyBytes:Number(r.history),
        physicalBytes:Number(r.physical),
        generation:Number(r.generation),
        lruEnabled:r.lru
      };
    },

    async page(owner,{prefix,after,limit,generation=null,chronological=false},ctx){
      const sql=sqlFor(ctx);
      const acct=first(await sql`
        SELECT COALESCE(generation,0)::text AS generation
        FROM cc_storage_account WHERE principal_id=${owner}::uuid
      `);
      const currentGen=acct?Number(acct.generation):0;
      if(generation!==null&&generation!==currentGen){
        throw Object.assign(Error('Storage index snapshot expired'),{code:'INDEX_SNAPSHOT_EXPIRED'});
      }
      const upper=prefix===''?'':prefix.slice(0,-1)+'0';
      const rows=chronological?await sql`
        SELECT h.path,h.revision,b.hash,b.size,b.record_order AS "recordOrder"
        FROM cc_storage_head h JOIN cc_storage_block b ON b.principal_id=h.principal_id AND b.revision=h.revision
        WHERE h.principal_id=${owner}::uuid AND starts_with(h.path,${prefix}) AND b.record_order IS NOT NULL
          AND (${after}::text IS NULL OR (b.record_order,h.path)<(
            SELECT cb.record_order,ch.path FROM cc_storage_head ch JOIN cc_storage_block cb
              ON cb.principal_id=ch.principal_id AND cb.revision=ch.revision WHERE ch.principal_id=${owner}::uuid AND ch.path=${after}
          ))
        ORDER BY b.record_order DESC,h.path DESC LIMIT ${limit+1}
      `:await sql`
        SELECT h.path,h.revision,b.hash,b.size
        FROM cc_storage_head h
        JOIN cc_storage_block b ON b.principal_id=h.principal_id AND b.revision=h.revision
        WHERE h.principal_id=${owner}::uuid
          AND h.path COLLATE "C">=${prefix}
          AND (${prefix}='' OR h.path COLLATE "C"<${upper})
          AND left(h.path,length(${prefix}))=${prefix}
          AND (${after}::text IS NULL OR h.path COLLATE "C">${after})
        ORDER BY h.path COLLATE "C"
        LIMIT ${limit+1}
      `;
      return {
        items:rows.slice(0,limit),
        nextCursor:rows.length>limit?rows[limit-1].path:null,
        generation:currentGen
      };
    },

    async find(owner,path,revision,ctx,branchId=null){
      const sql=sqlFor(ctx);
      if(revision!==null&&revision!==undefined){
        return first(await sql`
          SELECT b.operation,b.revision,b.hash,b.size,b.record_order::text AS "recordOrder",
                 b.branch_id AS "branchId",b.tombstone,b.content_hash AS "contentHash",
                 b.dependency_refs AS "dependencyRefs",b.crud_op AS "crudOp",
                 b.committed_at AS "committedAt",b.deleted_at AS "deletedAt"
          FROM cc_storage_block b
          WHERE b.principal_id=${owner}::uuid
            AND b.path=${path}
            AND b.state='committed'
            AND b.revision=${revision}::text
            AND (${branchId}::text IS NULL OR b.branch_id=${branchId}::text)
        `);
      }
      if(branchId!==null&&branchId!==undefined){
        const branchRow=first(await sql`
          SELECT b.operation,b.revision,b.hash,b.size,b.record_order::text AS "recordOrder",
                 b.branch_id AS "branchId",b.tombstone,b.content_hash AS "contentHash",
                 b.dependency_refs AS "dependencyRefs",b.crud_op AS "crudOp",
                 b.committed_at AS "committedAt",b.deleted_at AS "deletedAt"
          FROM cc_storage_file_branch fb
          JOIN cc_storage_block b
            ON b.principal_id=fb.principal_id AND b.path=fb.path AND b.revision=fb.head_revision AND b.state='committed'
          WHERE fb.principal_id=${owner}::uuid AND fb.path=${path} AND fb.branch_id=${branchId}::text AND fb.state='active'
        `);
        if(branchRow)return branchRow;
        if(branchId!=='main')return null;
        const hasAnyMain=first(await sql`
          SELECT 1 AS hit FROM cc_storage_file_branch
          WHERE principal_id=${owner}::uuid AND path=${path} AND branch_id='main' LIMIT 1
        `);
        if(hasAnyMain)return null;
      }
      return first(await sql`
        SELECT b.operation,b.revision,b.hash,b.size,b.record_order::text AS "recordOrder",
               b.branch_id AS "branchId",b.tombstone,b.content_hash AS "contentHash",
               b.dependency_refs AS "dependencyRefs",b.crud_op AS "crudOp",
               b.committed_at AS "committedAt",b.deleted_at AS "deletedAt"
        FROM cc_storage_head h
        JOIN cc_storage_block b
          ON b.principal_id=h.principal_id AND b.path=h.path AND b.revision=h.revision AND b.state='committed'
        WHERE h.principal_id=${owner}::uuid AND h.path=${path}
      `);
    },

    async roomErased(owner,prefix,ctx){
      const sql=sqlFor(ctx);
      const row=first(await sql`SELECT CASE WHEN EXISTS(SELECT 1 FROM cc_storage_tombstone
        WHERE principal_id=${owner}::uuid AND path IN (${prefix},'chat/')) THEN 1 ELSE 0 END AS erased`);
      return Number(row?.erased)===1;
    },

    async expired(limit,ctx){
      const sql=sqlFor(ctx);
      return sql`
        SELECT principal_id AS owner,operation AS id
        FROM cc_storage_block
        WHERE state IN ('reserved','deleting') AND expires_at<=now()
        ORDER BY expires_at
        LIMIT ${limit}
      `;
    },

    async lru(owner,enabled,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`
        INSERT INTO cc_storage_account(principal_id,lru_enabled)
        VALUES(${owner}::uuid,${enabled})
        ON CONFLICT(principal_id) DO UPDATE SET lru_enabled=EXCLUDED.lru_enabled
        RETURNING lru_enabled AS enabled
      `);
    },

    async reserve(owner,b,ctx){
      const sql=sqlFor(ctx);
      return status(await sql`
        SELECT cc_storage_reserve(${owner}::uuid,${b.id}::uuid,${b.path},${b.revision},${b.expected},${b.hash},${b.size},${b.recordOrder??null}::bigint) AS state
      `);
    },

    async commit(owner,id,ctx){
      const sql=sqlFor(ctx);
      return status(await sql`SELECT cc_storage_commit(${owner}::uuid,${id}::uuid) AS state`);
    },

    async cancel(owner,id,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`SELECT cc_storage_cancel(${owner}::uuid,${id}::uuid) AS changed`)?.changed===true;
    },

    async release(owner,id,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`SELECT cc_storage_release(${owner}::uuid,${id}::uuid) AS changed`)?.changed===true;
    },

    async publishManifest(owner,row,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`
        SELECT cc_storage_manifest_publish(
          ${owner}::uuid,${row.id}::uuid,${row.manifestId},${row.path},${row.domain},
          ${row.parent},${row.branch??'main'},${row.displayName??null},${row.displayPath??null},
          ${JSON.stringify(row.entries)}::jsonb,${JSON.stringify(row.dependencies??[])}::jsonb,
          ${row.logicalBytes}::bigint,${Boolean(row.pinned)}
        ) AS result
      `)?.result;
    },

    async readManifest(owner,path,manifestId,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`
        SELECT m.manifest_id AS "manifestId",m.path,m.domain,m.parent,m.branch,
               m.display_name AS "displayName",m.entries,m.dependencies,
               m.logical_bytes::text AS "logicalBytes",m.pinned,
               m.replica_confirmed AS "replicaConfirmed",m.state,m.committed_at AS "committedAt"
        FROM cc_storage_manifest m
        WHERE m.principal_id=${owner}::uuid
          AND m.path=${path}
          AND m.state='committed'
          AND m.manifest_id=COALESCE(
            ${manifestId}::text,
            (SELECT h.manifest_id FROM cc_storage_manifest_head h WHERE h.principal_id=${owner}::uuid AND h.path=${path})
          )
      `);
    },

    async listBlockHistory(owner,paths,ctx){
      const sql=sqlFor(ctx);
      return sql`
        SELECT b.path,b.revision,b.parent,b.hash,b.size,b.operation,b.record_order::text AS "recordOrder",b.committed_at AS "committedAt",
               EXISTS(SELECT 1 FROM cc_storage_head h WHERE h.principal_id=b.principal_id AND h.revision=b.revision) AS head
        FROM cc_storage_block b WHERE b.principal_id=${owner}::uuid AND b.state='committed'
          AND EXISTS(SELECT 1 FROM unnest(${paths}::text[]) t(target) WHERE cc_storage_path_matches(b.path,t.target))
        ORDER BY b.committed_at,b.revision LIMIT 257
      `;
    },
    async findBackupMaterial(owner,hash,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`
        SELECT object_key AS "objectKey",size FROM cc_storage_blob
        WHERE principal_id=${owner}::uuid AND hash=${hash} AND state='committed'
        UNION ALL SELECT 'accounts/'||principal_id::text||'/blocks/'||operation::text,size
        FROM cc_storage_block WHERE principal_id=${owner}::uuid AND hash=${hash} AND state='committed' LIMIT 1
      `);
    },
    async createRestorePlan(owner,{id,digest,generation,ttlSeconds},ctx){
      const sql=sqlFor(ctx);
      await sql`INSERT INTO cc_storage_restore_plan(id,principal_id,digest,generation,expires_at)
        VALUES(${id}::uuid,${owner}::uuid,${digest},${generation},now()+${ttlSeconds}*interval '1 second')`;
    },
    async readRestorePlan(owner,id,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`SELECT digest,generation::text AS generation,expires_at AS "expiresAt",result
        FROM cc_storage_restore_plan WHERE principal_id=${owner}::uuid AND id=${id}::uuid`);
    },
    async restoreArchive(owner,id,digest,archive,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`SELECT cc_storage_restore_archive(${owner}::uuid,${id}::uuid,${digest},${JSON.stringify(archive)}::jsonb) AS result`)?.result;
    },
    async listManifestHistory(owner,paths,ctx){
      const sql=sqlFor(ctx);
      return sql`
        SELECT manifest_id AS "manifestId",path,domain,parent,branch,display_name AS "displayName",
               entries,dependencies,logical_bytes::text AS "logicalBytes",committed_at AS "committedAt",pinned,
               EXISTS(SELECT 1 FROM cc_storage_manifest_head h WHERE h.principal_id=cc_storage_manifest.principal_id AND h.manifest_id=cc_storage_manifest.manifest_id) AS head
        FROM cc_storage_manifest
        WHERE principal_id=${owner}::uuid
          AND state='committed'
          AND EXISTS (
            SELECT 1 FROM unnest(${paths}::text[]) AS t(target)
            WHERE cc_storage_path_matches(path,t.target)
          )
        ORDER BY committed_at ASC,manifest_id LIMIT 257
      `;
    },

    async touchLru(owner,paths,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`SELECT cc_storage_lru_touch(${owner}::uuid,${paths}::text[]) AS updated`)?.updated??0;
    },

    async planLru(owner,neededBytes,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`SELECT cc_storage_lru_reclaim(${owner}::uuid,${neededBytes}::bigint,true) AS result`)?.result;
    },

    async reclaimLru(owner,neededBytes,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`SELECT cc_storage_lru_reclaim(${owner}::uuid,${neededBytes}::bigint,false) AS result`)?.result;
    },

    async registerDevice(owner,deviceId,tokenHash=null,ctx=undefined){
      const realCtx=tokenHash&&typeof tokenHash==='object'?tokenHash:ctx;
      const hash=typeof tokenHash==='string'?tokenHash:null;
      const sql=sqlFor(realCtx);
      return first(await sql`SELECT cc_storage_device_register(${owner}::uuid,${deviceId},${hash}) AS result`)?.result;
    },

    async revokeDevice(owner,deviceId,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`SELECT cc_storage_device_revoke(${owner}::uuid,${deviceId}) AS result`)?.result;
    },

    async listDevices(owner,ctx){
      const sql=sqlFor(ctx);
      return sql`
        SELECT device_id AS "deviceId",registered_seq::text AS "registeredSeq",
               generation::text AS generation,last_seen_at AS "lastSeenAt",revoked_at AS "revokedAt"
        FROM cc_storage_device WHERE principal_id=${owner}::uuid
        ORDER BY last_seen_at DESC,device_id ASC
      `;
    },

    async listBranches(owner,path,includeArchived=false,ctx){
      const sql=sqlFor(ctx);
      return sql`
        SELECT branch_id AS "branchId",path,head_revision AS "headRevision",
               base_revision AS "baseRevision",state,committed_at AS "committedAt",updated_at AS "updatedAt"
        FROM cc_storage_file_branch
        WHERE principal_id=${owner}::uuid AND path=${path}
          AND (${Boolean(includeArchived)} OR state='active')
        ORDER BY committed_at DESC,branch_id ASC
      `;
    },

    async archiveBranch(owner,path,branchId,action,ctx){
      const sql=sqlFor(ctx);
      const nextState=action==='recover'?'active':'archived';
      return first(await sql`
        UPDATE cc_storage_file_branch
        SET state=${nextState},updated_at=now()
        WHERE principal_id=${owner}::uuid AND path=${path} AND branch_id=${branchId}
          AND branch_id<>'main'
        RETURNING branch_id AS "branchId",path,head_revision AS "headRevision",state,updated_at AS "updatedAt"
      `);
    },

    async latestRevision(owner,path,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`SELECT cc_storage_latest_revision(${owner}::uuid,${path}) AS result`)?.result;
    },

    async reserveBranch(owner,b,ctx){
      const sql=sqlFor(ctx);
      return status(await sql`
        SELECT cc_storage_reserve_branch(
          ${owner}::uuid,${b.id}::uuid,${b.path},${b.branchId??'main'},${b.revision},${b.expected},
          ${b.hash},${b.size},${b.recordOrder??null}::bigint,${Boolean(b.tombstone)},
          ${b.contentHash??null},${JSON.stringify(b.dependencyRefs??[])}::jsonb,${b.crudOp??null}
        ) AS state
      `);
    },

    async commitBranch(owner,id,deviceId,tokenHash=null,ctx=undefined){
      const realCtx=tokenHash&&typeof tokenHash==='object'?tokenHash:ctx;
      const hash=typeof tokenHash==='string'?tokenHash:null;
      const sql=sqlFor(realCtx);
      return first(await sql`SELECT cc_storage_commit_branch(${owner}::uuid,${id}::uuid,${deviceId??null},${hash}) AS result`)?.result;
    },

    async forcePrepare(owner,id,device,token,generation,entries,ttl,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`SELECT cc_storage_force_prepare(${owner}::uuid,${id}::uuid,${device},${token},${generation}::bigint,${JSON.stringify(entries)}::jsonb,${ttl}::integer) AS result`)?.result;
    },
    async forceStage(owner,plan,device,token,b,ctx){
      const sql=sqlFor(ctx);
      return status(await sql`SELECT cc_storage_force_stage(${owner}::uuid,${plan}::uuid,${device},${token},${b.id}::uuid,${b.path},${b.revision},${b.expected},${b.hash},${b.size},${b.recordOrder}::bigint,${b.tombstone},${b.contentHash},${JSON.stringify(b.dependencies)}::jsonb) AS state`);
    },
    async forceReady(owner,plan,id,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`SELECT cc_storage_force_ready(${owner}::uuid,${plan}::uuid,${id}::uuid) AS ready`)?.ready;
    },
    async forceAbort(owner,plan,device,token,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`SELECT cc_storage_force_abort(${owner}::uuid,${plan}::uuid,${device},${token}) AS result`)?.result;
    },
    async forcePrune(limit,hours,ctx){
      const sql=sqlFor(ctx);
      return (await sql`DELETE FROM cc_storage_force_plan WHERE id IN (
        SELECT id FROM cc_storage_force_plan WHERE expires_at<now() AND (result IS NULL OR expires_at<now()-make_interval(hours=>${hours}::integer))
        ORDER BY expires_at LIMIT ${limit}) RETURNING id`).length;
    },
    async forceCommit(owner,plan,device,token,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`SELECT cc_storage_force_commit(${owner}::uuid,${plan}::uuid,${device},${token}) AS result`)?.result;
    },

    async resolvePointer(owner,deviceId,path,tokenHash=null,actorRole='user',ctx=undefined){
      const realCtx=tokenHash&&typeof tokenHash==='object'?tokenHash:(actorRole&&typeof actorRole==='object'?actorRole:ctx);
      const hash=typeof tokenHash==='string'?tokenHash:null;
      const role=typeof actorRole==='string'?actorRole:'user';
      const sql=sqlFor(realCtx);
      return first(await sql`SELECT cc_storage_pointer_resolve(${owner}::uuid,${deviceId??''},${path},${hash},${role}) AS result`)?.result;
    },

    async readAccountIntent(owner,path,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`
        SELECT path,target_branch AS "targetBranch",target_revision AS "targetRevision",
               op_kind AS "opKind",intent_generation::text AS "intentGeneration",
               op_id AS "opId",updated_at AS "updatedAt"
        FROM cc_storage_account_pointer_intent
        WHERE principal_id=${owner}::uuid AND path=${path}
      `);
    },

    async planPointerOp(owner,plan,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`
        SELECT cc_storage_pointer_plan(
          ${owner}::uuid,${plan.id}::uuid,${plan.actorId}::uuid,${plan.actorRole},
          ${plan.scope},${plan.deviceId??null},${plan.path},${plan.opKind},
          ${plan.branchId??null},${plan.revision??null},${plan.idempotencyKey??null},${plan.ttlSeconds},
          ${plan.tokenHash??null}
        ) AS result
      `)?.result;
    },

    async commitPointerOp(owner,req,idempotencyKeyOrCtx=undefined,ctx=undefined){
      if(typeof req==='string'){
        const realCtx=idempotencyKeyOrCtx&&typeof idempotencyKeyOrCtx==='object'?idempotencyKeyOrCtx:ctx;
        const idem=typeof idempotencyKeyOrCtx==='string'?idempotencyKeyOrCtx:null;
        const sql=sqlFor(realCtx);
        return first(await sql`SELECT cc_storage_pointer_commit(${owner}::uuid,${req}::uuid,${idem}) AS result`)?.result;
      }
      const sql=sqlFor(idempotencyKeyOrCtx);
      return first(await sql`
        SELECT cc_storage_pointer_commit(
          ${owner}::uuid,${req.planId}::uuid,${req.idempotencyKey??null},
          ${req.actorId??null}::uuid,${req.actorRole??null},${req.scope??null},${req.opKind??null},
          ${req.path??null},${req.deviceId??null},${req.branchId??null},${req.revision??null},
          ${req.tokenHash??null}
        ) AS result
      `)?.result;
    },

    async ackPointerOps(owner,deviceId,ops,tokenHash=null,ctx=undefined){
      const realCtx=tokenHash&&typeof tokenHash==='object'?tokenHash:ctx;
      const hash=typeof tokenHash==='string'?tokenHash:null;
      const sql=sqlFor(realCtx);
      return first(await sql`SELECT cc_storage_pointer_ack(${owner}::uuid,${deviceId},${JSON.stringify(ops??[])}::jsonb,${hash}) AS result`)?.result;
    },

    async pointerOpStatus(owner,id,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`
        SELECT id,scope,device_id AS "deviceId",path,target_branch AS "targetBranch",
               target_revision AS "targetRevision",op_kind AS "opKind",state,
               intent_generation::text AS "intentGeneration",preview,
               pending_devices AS "pendingDevices",confirmed_devices AS "confirmedDevices",
               failed_devices AS "failedDevices",result,expires_at AS "expiresAt",
               created_at AS "createdAt",committed_at AS "committedAt"
        FROM cc_storage_pointer_op
        WHERE principal_id=${owner}::uuid AND id=${id}::uuid
      `);
    },

    async pointerOpCancel(owner,id,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`SELECT cc_storage_pointer_op_cancel(${owner}::uuid,${id}::uuid) AS result`)?.result;
    },

    async purgeExpiredDeleted(owner,retentionHours,limit=100,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`SELECT cc_storage_purge_expired_deleted(${owner}::uuid,${retentionHours}::integer,${limit}::integer) AS result`)?.result;
    },

    async createDeletePlan(owner,plan,ctx){
      const sql=sqlFor(ctx);
      await sql`INSERT INTO cc_storage_account(principal_id) VALUES(${owner}::uuid) ON CONFLICT DO NOTHING`;
      const acct=first(await sql`
        SELECT COALESCE(generation,0)::text AS generation
        FROM cc_storage_account WHERE principal_id=${owner}::uuid
      `);
      const generation=acct?Number(acct.generation):0;
      const devices=await sql`
        SELECT device_id AS "deviceId",last_seen_at AS "lastSeenAt"
        FROM cc_storage_device WHERE principal_id=${owner}::uuid
      `;
      const counts=first(await sql`
        SELECT
          (SELECT count(*)::int FROM cc_storage_manifest WHERE principal_id=${owner}::uuid AND EXISTS(
            SELECT 1 FROM unnest(${plan.paths}::text[]) AS t(target)
            WHERE cc_storage_path_matches(path,t.target)
          )) AS manifests,
          (SELECT count(*)::int FROM cc_storage_block WHERE principal_id=${owner}::uuid AND EXISTS(
            SELECT 1 FROM unnest(${plan.paths}::text[]) AS t(target)
            WHERE cc_storage_path_matches(path,t.target)
          )) AS blocks
      `);
      const preview={...plan.preview,counts,devices};
      await sql`
        INSERT INTO cc_storage_delete_plan(id,principal_id,generation,paths,preview,expires_at)
        VALUES(${plan.id}::uuid,${owner}::uuid,${generation}::bigint,
               ${JSON.stringify(plan.paths)}::jsonb,${JSON.stringify(preview)}::jsonb,
               now()+${plan.ttlSeconds}*interval '1 second')
      `;
      return {id:plan.id,generation,preview};
    },

    async commitDelete(owner,planId,jobId,actorDevice,paths,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`
        SELECT cc_storage_delete_commit(${owner}::uuid,${planId}::uuid,${jobId}::uuid,${actorDevice??null},${JSON.stringify(paths)}::jsonb) AS result
      `)?.result;
    },

    async ackDelete(owner,deviceId,paths,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`
        SELECT cc_storage_delete_ack(${owner}::uuid,${deviceId},${paths??[]}::text[]) AS result
      `)?.result;
    },

    async authorizeDirect(owner,row,ctx){
      const sql=sqlFor(ctx);
      return status(await sql`
        SELECT cc_storage_direct_authorize(
          ${owner}::uuid,${row.id}::uuid,${row.path},${row.hash},
          ${row.size}::bigint,${row.objectKey},${row.ttlSeconds}
        ) AS state
      `);
    },

    async getDirect(owner,uploadId,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`
        SELECT id,path,hash,size::text AS size,object_key AS "objectKey",state,expires_at AS "expiresAt"
        FROM cc_storage_direct_upload
        WHERE id=${uploadId}::uuid AND principal_id=${owner}::uuid
      `);
    },

    async finalizeDirect(owner,uploadId,ctx){
      const sql=sqlFor(ctx);
      return status(await sql`SELECT cc_storage_direct_finalize(${owner}::uuid,${uploadId}::uuid) AS state`);
    },

    async expiredDirectUploads(limit,ctx){
      const sql=sqlFor(ctx);
      return sql`
        SELECT principal_id AS owner,id,object_key AS "objectKey",size::text AS size
        FROM cc_storage_direct_upload WHERE state='reserved' AND expires_at<=now()
        ORDER BY expires_at LIMIT ${limit}
      `;
    },

    async releaseDirectQuota(owner,id,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`SELECT cc_storage_direct_abort(${owner}::uuid,${id}::uuid) AS changed`)?.changed===true;
    },

    async purgeDue(limit,ctx){
      return Number(first(await sqlFor(ctx)`SELECT cc_storage_purge_due(${limit}::integer) AS count`)?.count??0);
    },
    async pruneAborted(horizonHours,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`SELECT cc_storage_prune_aborted(${horizonHours}) AS removed`)?.removed??0;
    },

    async ensureOrphanJob(horizonHours,ctx){
      const sql=sqlFor(ctx);
      await sql`INSERT INTO cc_storage_job(id,kind,state,checkpoint)
        SELECT ${crypto.randomUUID()}::uuid,'orphan_reconcile','queued','{}'::jsonb
        WHERE NOT EXISTS(SELECT 1 FROM cc_storage_job WHERE principal_id IS NULL AND kind='orphan_reconcile'
          AND (state IN ('queued','running','paused') OR updated_at>now()-make_interval(hours=>${horizonHours})))
        ON CONFLICT DO NOTHING`;
    },
    async jobCreate(owner,kind,checkpoint,ctx){
      const sql=sqlFor(ctx);
      const id=crypto.randomUUID();
      return first(await sql`
        INSERT INTO cc_storage_job(id,principal_id,kind,state,checkpoint)
        VALUES(${id}::uuid,${owner??null}::uuid,${kind},'queued',${JSON.stringify(checkpoint??{})}::jsonb)
        RETURNING id,kind,state,revision,checkpoint,result,error_code AS "errorCode",created_at AS "createdAt",updated_at AS "updatedAt"
      `);
    },

    async jobClaim(lease,leaseSeconds,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`
        UPDATE cc_storage_job
        SET state='running',revision=revision+1,lease_id=${lease}::uuid,
            lease_until=now()+${leaseSeconds}*interval '1 second',updated_at=now()
        WHERE id=(
          SELECT id FROM cc_storage_job
          WHERE state='queued' OR (state='paused' AND CASE WHEN jsonb_typeof(checkpoint->'retryAt')='number' THEN (checkpoint->>'retryAt')::numeric<=extract(epoch FROM now())*1000 ELSE true END) OR (state='running' AND lease_until<=now())
          ORDER BY created_at ASC
          LIMIT 1
          FOR UPDATE SKIP LOCKED
        )
        RETURNING id,principal_id AS "principalId",kind,state,revision,checkpoint,result
      `);
    },

    async jobSave({id,lease,revision,state,checkpoint,result,errorCode,leaseSeconds},ctx){
      const sql=sqlFor(ctx);
      return first(await sql`
        UPDATE cc_storage_job
        SET state=CASE WHEN ${state}='pending_devices' AND kind='bulk_delete' AND NOT EXISTS(SELECT 1 FROM cc_storage_tombstone t WHERE t.principal_id=cc_storage_job.principal_id AND t.job_id=cc_storage_job.id AND t.state='pending_devices') THEN 'completed' ELSE ${state} END,revision=revision+1,
            checkpoint=COALESCE(${checkpoint===undefined?null:JSON.stringify(checkpoint)}::jsonb,checkpoint),
            result=COALESCE(${result===undefined?null:JSON.stringify(result)}::jsonb,result),
            error_code=${errorCode??null},
            lease_id=CASE WHEN ${state}='running' THEN lease_id ELSE NULL END,
            lease_until=CASE WHEN ${state}='running' THEN now()+${leaseSeconds}*interval '1 second' ELSE NULL END,
            updated_at=now()
        WHERE id=${id}::uuid AND revision=${revision} AND lease_id=${lease}::uuid AND lease_until>now()
        RETURNING id,kind,state,revision,checkpoint,result,error_code AS "errorCode",updated_at AS "updatedAt"
      `);
    },

    async jobStatus(owner,id,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`
        SELECT id,kind,CASE WHEN state='pending_devices' AND kind='bulk_delete' AND NOT EXISTS(SELECT 1 FROM cc_storage_tombstone t WHERE t.job_id=cc_storage_job.id AND t.principal_id=cc_storage_job.principal_id AND t.state='pending_devices') THEN 'completed' ELSE state END AS state,revision,checkpoint,result,error_code AS "errorCode",created_at AS "createdAt",updated_at AS "updatedAt"
        FROM cc_storage_job
        WHERE id=${id}::uuid AND (${owner??null}::uuid IS NULL OR principal_id=${owner}::uuid)
      `);
    },

    async jobList(owner,limit,ctx){
      const sql=sqlFor(ctx);
      return sql`
        SELECT id,kind,CASE WHEN state='pending_devices' AND kind='bulk_delete' AND NOT EXISTS(SELECT 1 FROM cc_storage_tombstone t WHERE t.job_id=cc_storage_job.id AND t.principal_id=cc_storage_job.principal_id AND t.state='pending_devices') THEN 'completed' ELSE state END AS state,revision,checkpoint,result,error_code AS "errorCode",created_at AS "createdAt",updated_at AS "updatedAt"
        FROM cc_storage_job
        WHERE principal_id=${owner}::uuid
        ORDER BY created_at DESC
        LIMIT ${limit}
      `;
    },

    async jobCancel(owner,id,ctx){
      const sql=sqlFor(ctx);
      return first(await sql`
        UPDATE cc_storage_job
        SET state='cancelled',lease_id=NULL,lease_until=NULL,updated_at=now()
        WHERE id=${id}::uuid AND principal_id=${owner}::uuid AND kind<>'bulk_delete' AND state IN ('queued','paused','running')
        RETURNING id,kind,state,revision,updated_at AS "updatedAt"
      `);
    },

    async listReferencedObjectKeys(keys,ctx){
      const sql=sqlFor(ctx);
      const blobs=await sql`
        SELECT object_key AS key FROM cc_storage_blob WHERE object_key=ANY(${keys}::text[])
      `;
      const blocks=await sql`
        SELECT ('accounts/'||principal_id::text||'/blocks/'||operation::text) AS key
        FROM cc_storage_block
        WHERE ('accounts/'||principal_id::text||'/blocks/'||operation::text)=ANY(${keys}::text[])
          AND state IN ('reserved','committed','deleting')
      `;
      const directs=await sql`
        SELECT object_key AS key FROM cc_storage_direct_upload
        WHERE object_key=ANY(${keys}::text[]) AND state='reserved'
      `;
      return new Set([...blobs,...blocks,...directs].map(r=>r.key));
    },

    async probe(ctx){
      const sql=sqlFor(ctx);
      await sql`SELECT 1 AS ok`;
      return {ok:true};
    }
  };
}

// Optional horizontal shard router (R07/R14) when multiple storage DB stores are configured.
export function createShardedStorageStore(shards){
  if(!Array.isArray(shards)||!shards.length)throw Error('At least one storage shard required');
  if(shards.length===1)return shards[0];
  const pick=owner=>{
    if(typeof owner!=='string'||!owner)return shards[0];
    let h=2166136261;
    for(let i=0;i<owner.length;i++)h=Math.imul(h^owner.charCodeAt(i),16777619);
    return shards[(h>>>0)%shards.length];
  };
  const ownerOps=[
    'usage','page','find','roomErased','lru','reserve','commit','cancel','release',
    'publishManifest','readManifest','listManifestHistory','listBlockHistory','findBackupMaterial','createRestorePlan','readRestorePlan','restoreArchive','touchLru','planLru','reclaimLru',
    'registerDevice','revokeDevice','listDevices','listBranches','archiveBranch','latestRevision','reserveBranch','commitBranch',
    'forcePrepare','forceStage','forceReady','forceCommit','forceAbort','resolvePointer','readAccountIntent','planPointerOp','commitPointerOp','ackPointerOps','pointerOpStatus','pointerOpCancel','purgeExpiredDeleted',
    'createDeletePlan','commitDelete','ackDelete',
    'authorizeDirect','getDirect','finalizeDirect','releaseDirectQuota',
    'jobCreate','jobStatus','jobList','jobCancel'
  ];
  const store={
    shardCount:shards.length,
    ensureOrphanJob:(hours,ctx)=>shards[0].ensureOrphanJob(hours,ctx),
    async expired(limit,ctx){
      const rows=await Promise.all(shards.map(s=>s.expired(limit,ctx)));
      return rows.flat().slice(0,limit);
    },
    async expiredDirectUploads(limit,ctx){
      const rows=await Promise.all(shards.map(s=>s.expiredDirectUploads(limit,ctx)));
      return rows.flat().slice(0,limit);
    },
    async purgeDue(limit,ctx){
      const counts=await Promise.all(shards.map(s=>s.purgeDue(Math.max(1,Math.floor(limit/shards.length)),ctx)));
      return counts.reduce((n,v)=>n+v,0);
    },
    async forcePrune(limit,hours,ctx){
      const counts=await Promise.all(shards.map(s=>s.forcePrune(Math.max(1,Math.floor(limit/shards.length)),hours,ctx)));
      return counts.reduce((n,v)=>n+v,0);
    },
    async pruneAborted(hours,ctx){
      const counts=await Promise.all(shards.map(s=>s.pruneAborted(hours,ctx)));
      return counts.reduce((n,v)=>n+v,0);
    },
    async jobClaim(lease,leaseSeconds,ctx){
      for(const s of shards){
        const job=await s.jobClaim(lease,leaseSeconds,ctx);
        if(job)return job;
      }
      return null;
    },
    async jobSave(args,ctx){
      const rows=await Promise.all(shards.map(s=>s.jobSave(args,ctx)));
      return rows.find(Boolean)??null;
    },
    async listReferencedObjectKeys(keys,ctx){
      const sets=await Promise.all(shards.map(s=>s.listReferencedObjectKeys(keys,ctx)));
      return new Set(sets.flatMap(s=>[...s]));
    },
    async probe(ctx){
      await Promise.all(shards.map(s=>s.probe(ctx)));
      return {ok:true,shards:shards.length};
    }
  };
  for(const op of ownerOps){
    store[op]=(owner,...args)=>pick(owner)[op](owner,...args);
  }
  return store;
}
