import {
  storagePath,
  storageProtocol,
  isStorageHash,
  validateManifest,
  externalBackupsNotice
} from '../../contracts/public/storage-apis.mjs';
import {runtimePolicyDefaults as defaults} from '../../contracts/public/iam-policy.mjs';
import {fail} from '../../contracts/primitives.mjs';

const uuidPattern=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const encoder=new TextEncoder();
const blockKey=(owner,operation)=>'accounts/'+owner+'/blocks/'+operation;
const directKey=(owner,uploadId)=>'accounts/'+owner+'/direct/'+uploadId;

async function sha256Hex(value){
  const bytes=typeof value==='string'?encoder.encode(value):value;
  const buf=await crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(buf),b=>b.toString(16).padStart(2,'0')).join('');
}

function requireActor(ctx){
  const a=ctx.actor;
  if(!a||!uuidPattern.test(a.id)||a.type==='blacklist'){
    fail('PERMISSION_DENIED','Verified storage identity required');
  }
  return a;
}

function normalizeDeviceId(value){
  if(value===undefined||value===null||value==='')return null;
  if(typeof value!=='string'||value.length>128||!/^[A-Za-z0-9._:-]+$/.test(value)){
    fail('INVALID_REQUEST','Invalid device ID');
  }
  return value;
}

function normalizeBulkPaths(paths){
  if(!Array.isArray(paths)||!paths.length||paths.length>storageProtocol.maxBulkPaths){
    fail('INVALID_REQUEST','Supply 1 to '+storageProtocol.maxBulkPaths+' virtual paths');
  }
  const seen=new Set();
  for(const raw of paths){
    const rel=storagePath(raw,{root:false});
    const trailing=String(raw).endsWith('/')?'/':'';
    seen.add(rel+trailing);
  }
  return [...seen].sort();
}

export function createStorageService({
  metadata,
  objects,
  observe=(_cap,work)=>work(),
  policy=()=>({}),
  isDisabled=async()=>false,
  edge=false,
  metadataProviders=null,
  objectProviders=null,
  selectProvider=async(_cap)=>null
}={}){
  const configured=Boolean(metadata&&objects);
  const perPrincipalActive=new Map();
  const lruPending=new Map();
  let lruTimer=null;

  const getPolicy=()=>({...defaults,...policy()});

  async function resolveMetadata(ctx){
    if(await isDisabled('storage.metadata',ctx)){
      fail('CAPABILITY_UNAVAILABLE','Storage metadata capability disabled');
    }
    if(metadataProviders?.size){
      const id=await selectProvider('storage.metadata',ctx);
      if(id&&metadataProviders.has(id))return metadataProviders.get(id);
    }
    return metadata;
  }

  async function resolveObjects(ctx){
    if(await isDisabled('storage.objects',ctx)){
      fail('CAPABILITY_UNAVAILABLE','Storage objects capability disabled');
    }
    if(objectProviders?.size){
      const id=await selectProvider('storage.objects',ctx);
      if(id&&objectProviders.has(id))return objectProviders.get(id);
    }
    return objects;
  }

  async function db(work,ctx){
    const store=await resolveMetadata(ctx);
    if(!store)fail('CAPABILITY_UNAVAILABLE','Cloud storage metadata not configured');
    return observe('storage.metadata',()=>work(store),ctx);
  }

  async function objectStore(work,ctx){
    const store=await resolveObjects(ctx);
    if(!store)fail('CAPABILITY_UNAVAILABLE','Cloud storage objects not configured');
    return observe('storage.objects',()=>work(store),ctx);
  }

  // Per-principal fairness admission (R03/R14): one busy account cannot consume
  // every concurrent slot on an instance and starve other accounts.
  async function withFairness(owner,work,ctx){
    const cap=getPolicy().storagePerPrincipalMaxActive??defaults.storagePerPrincipalMaxActive;
    const active=perPrincipalActive.get(owner)??0;
    if(active>=cap){
      fail('BACKPRESSURE','Per-account storage concurrency limit reached');
    }
    perPrincipalActive.set(owner,active+1);
    try{
      ctx?.signal?.throwIfAborted?.();
      return await work();
    }finally{
      const next=(perPrincipalActive.get(owner)??1)-1;
      if(next<=0)perPrincipalActive.delete(owner);
      else perPrincipalActive.set(owner,next);
    }
  }

  async function requireAccess(ctx){
    const a=requireActor(ctx);
    if(!configured||!['user','member'].includes(a.type)){
      fail('CAPABILITY_UNAVAILABLE','Cloud storage unavailable');
    }
    const usage=await db(s=>s.usage(a.id,ctx),ctx);
    if(!usage)fail('PERMISSION_DENIED','Unknown storage account');
    return {owner:a.id,usage};
  }

  async function flushLruBatch(owner,ctx){
    const paths=lruPending.get(owner);
    if(!paths?.size)return 0;
    const batch=[...paths].slice(0,200);
    for(const p of batch)paths.delete(p);
    if(!paths.size)lruPending.delete(owner);
    return db(s=>s.touchLru?s.touchLru(owner,batch,ctx):0,ctx);
  }

  function queueLruTouch(owner,path,ctx){
    if(edge){
      // Avoid cross-request timers inside Cloudflare Workers edge runtime.
      if(ctx?.waitUntil){
        const task=db(s=>s.touchLru?s.touchLru(owner,[path],ctx):0,{...ctx,signal:undefined}).catch(()=>{});
        try{ctx.waitUntil(task);}catch{}
      }
      return;
    }
    let set=lruPending.get(owner);
    if(!set){
      set=new Set();
      lruPending.set(owner,set);
    }
    if(set.size<200)set.add(path);
    if(!lruTimer){
      const delay=Math.max(100,getPolicy().storageLruBatchMs??defaults.storageLruBatchMs);
      lruTimer=setTimeout(()=>{
        lruTimer=null;
        for(const acct of [...lruPending.keys()]){
          void flushLruBatch(acct,{}).catch(()=>{});
        }
      },delay);
      lruTimer.unref?.();
    }
  }

  async function deleteUnreferencedKeys(keys,ctx){
    if(!Array.isArray(keys)||!keys.length)return {deleted:0,failed:0};
    const width=Math.max(1,getPolicy().storageConcurrency??defaults.storageConcurrency);
    let deleted=0,failed=0;
    for(let i=0;i<keys.length;i+=width){
      const slice=keys.slice(i,i+width);
      await Promise.all(slice.map(async key=>{
        try{
          await objectStore(o=>o.delete(key),ctx);
          deleted++;
        }catch{
          failed++;
        }
      }));
    }
    return {deleted,failed};
  }

  async function handleQuotaWithLru(owner,usage,neededBytes,ctx){
    if(!usage.lruEnabled){
      fail('QUOTA_EXCEEDED','Quota exceeded and LRU automatic cleanup is disabled (reason: LRU_DISABLED)');
    }
    const store=await resolveMetadata(ctx);
    if(typeof store?.reclaimLru!=='function'){
      fail('QUOTA_EXCEEDED','Quota exceeded and safe LRU reclamation is unavailable');
    }
    const reclaimed=await db(s=>s.reclaimLru(owner,neededBytes,ctx),ctx);
    if(!reclaimed||reclaimed.reclaimedBytes<=0){
      fail('QUOTA_EXCEEDED','Quota exceeded with no safe LRU candidates (reason: NO_SAFE_LRU_CANDIDATES)');
    }
    await deleteUnreferencedKeys(reclaimed.deleteKeys,ctx);
    return reclaimed;
  }

  const handlers={
    'storage.account.usage':async(_args,ctx)=>{
      const a=requireActor(ctx);
      if(a.type==='visitor'){
        return {
          identityId:a.id,
          cloudStorage:{
            totalBytes:0,usedBytes:0,reservedBytes:0,
            logicalBytes:0,currentBytes:0,historyBytes:0,physicalBytes:0,
            generation:0,lruEnabled:false
          },
          configured:false
        };
      }
      if(!configured)fail('CAPABILITY_UNAVAILABLE','Cloud storage not configured');
      const usage=await db(s=>s.usage(a.id,ctx),ctx);
      if(!usage)fail('PERMISSION_DENIED','Unknown account');
      return {identityId:a.id,cloudStorage:usage,configured:true};
    },

    'storage.lru.set':async({enabled},ctx)=>{
      const {owner}=await requireAccess(ctx);
      if(typeof enabled!=='boolean')fail('INVALID_REQUEST','Invalid LRU preference');
      return db(s=>s.lru(owner,enabled,ctx),ctx);
    },

    'storage.lru.touch':async({paths},ctx)=>{
      const {owner}=await requireAccess(ctx);
      if(!Array.isArray(paths)||paths.length>200||paths.some(p=>typeof p!=='string'||!p||p.length>storageProtocol.maxPathLength)){
        fail('INVALID_REQUEST','Invalid paths for LRU touch');
      }
      if(!paths.length)return {updated:0};
      const updated=await db(s=>s.touchLru?s.touchLru(owner,paths,ctx):0,ctx);
      return {updated};
    },

    'storage.lru.plan':async({neededBytes=0},ctx)=>{
      const {owner}=await requireAccess(ctx);
      if(!Number.isSafeInteger(neededBytes)||neededBytes<0)fail('INVALID_REQUEST','Invalid neededBytes');
      const result=await db(s=>s.planLru?s.planLru(owner,neededBytes,ctx):{dryRun:true,reclaimedBytes:0,candidates:[],deleteKeys:[]},ctx);
      return {dryRun:true,reclaimedBytes:result.reclaimedBytes,candidates:result.candidates??[]};
    },

    'storage.lru.reclaim':async({neededBytes=0},ctx)=>{
      const {owner,usage}=await requireAccess(ctx);
      if(!Number.isSafeInteger(neededBytes)||neededBytes<0)fail('INVALID_REQUEST','Invalid neededBytes');
      if(!usage.lruEnabled){
        return {reclaimedBytes:0,candidates:[],paused:true,reason:'LRU_DISABLED',deletedObjects:0};
      }
      const result=await db(s=>s.reclaimLru?s.reclaimLru(owner,neededBytes,ctx):null,ctx);
      if(!result||!result.candidates?.length){
        return {reclaimedBytes:0,candidates:[],paused:true,reason:'NO_SAFE_LRU_CANDIDATES',deletedObjects:0};
      }
      const sweep=await deleteUnreferencedKeys(result.deleteKeys,ctx);
      return {
        reclaimedBytes:result.reclaimedBytes,
        candidates:result.candidates,
        paused:false,
        deletedObjects:sweep.deleted,
        failedDeletes:sweep.failed
      };
    },

    'storage.cleanup.staging':async(_args,ctx)=>{
      if(!configured)return {configured:false,processed:0,failed:0,directCleaned:0,prunedAborted:0};
      const limit=getPolicy().storagePageSize??storageProtocol.defaultPage;
      const rows=await db(s=>s.expired(limit,ctx),ctx);
      let processed=0,failed=0;
      const width=getPolicy().storageConcurrency??defaults.storageConcurrency;
      for(let i=0;i<rows.length;i+=width){
        await Promise.all(rows.slice(i,i+width).map(async row=>{
          try{
            if(await db(s=>s.cancel(row.owner,row.id,ctx),ctx)){
              await objectStore(o=>o.delete(blockKey(row.owner,row.id)),ctx);
              if(await db(s=>s.release(row.owner,row.id,ctx),ctx))processed++;
            }
          }catch{
            failed++;
          }
        }));
      }
      let directCleaned=0;
      const store=await resolveMetadata(ctx);
      if(typeof store?.expiredDirectUploads==='function'){
        const directs=await db(s=>s.expiredDirectUploads(limit,ctx),ctx);
        for(const d of directs){
          try{
            await objectStore(o=>o.delete(d.objectKey),ctx);
            await db(s=>s.releaseDirectQuota(d.owner,Number(d.size),ctx),ctx);
            directCleaned++;
          }catch{
            failed++;
          }
        }
      }
      let prunedAborted=0;
      if(typeof store?.pruneAborted==='function'){
        const hours=getPolicy().storageReplayHorizonHours??defaults.storageReplayHorizonHours;
        prunedAborted=await db(s=>s.pruneAborted(hours,ctx),ctx);
      }
      return {configured:true,processed,failed,directCleaned,prunedAborted};
    },

    'storage.reconcile.orphans':async({prefix='accounts/',cursor=null,limit=100},ctx)=>{
      if(!configured)return {configured:false,scanned:0,orphansRemoved:0,nextCursor:null};
      const bounded=Math.max(1,Math.min(200,Number.isInteger(limit)?limit:100));
      const listing=await objectStore(o=>o.list?o.list(prefix,{cursor,limit:bounded}):{keys:[],nextCursor:null},ctx);
      const candidates=listing.keys??[];
      if(!candidates.length)return {configured:true,scanned:0,orphansRemoved:0,nextCursor:listing.nextCursor??null};
      const horizonMs=(getPolicy().storageReplayHorizonHours??defaults.storageReplayHorizonHours)*3600*1000;
      const cutoff=Date.now()-horizonMs;
      const referenced=await db(s=>s.listReferencedObjectKeys?s.listReferencedObjectKeys(candidates.map(c=>c.key),ctx):new Set(),ctx);
      let orphansRemoved=0,failed=0;
      for(const item of candidates){
        if(referenced.has(item.key))continue;
        const ts=item.uploaded?Date.parse(item.uploaded):NaN;
        if(Number.isFinite(ts)&&ts>cutoff)continue;
        try{
          await objectStore(o=>o.delete(item.key),ctx);
          orphansRemoved++;
        }catch{
          failed++;
        }
      }
      return {
        configured:true,
        scanned:candidates.length,
        orphansRemoved,
        failed,
        nextCursor:listing.nextCursor??null
      };
    },

    'storage.index.page':async({prefix,after=null,limit,generation=null},ctx)=>{
      const {owner}=await requireAccess(ctx);
      return withFairness(owner,async()=>{
        const pageSize=limit??(getPolicy().storagePageSize??storageProtocol.defaultPage);
        const path=storagePath(prefix,{root:true});
        const p=path?path+'/':'';
        if(!Number.isInteger(pageSize)||pageSize<1||pageSize>storageProtocol.maxPage){
          fail('INVALID_REQUEST','Invalid page size');
        }
        if(after!==null&&(typeof after!=='string'||after.length>storageProtocol.maxPathLength||!after.startsWith(p))){
          fail('INVALID_REQUEST','Invalid page cursor');
        }
        if(generation!==null&&(!Number.isSafeInteger(generation)||generation<0)){
          fail('INVALID_REQUEST','Invalid snapshot generation');
        }
        return db(s=>s.page(owner,{prefix:p,after,limit:pageSize,generation},ctx),ctx);
      },ctx);
    },

    'storage.scope.head':async({path},ctx)=>{
      const {owner}=await requireAccess(ctx);
      return withFairness(owner,async()=>{
        const rel=storagePath(path);
        const r=await db(s=>s.find(owner,rel,null,ctx),ctx);
        return {head:r?{revision:r.revision,hash:r.hash,size:r.size}:null};
      },ctx);
    },

    'storage.block.read':async({path,revision=null},ctx)=>{
      const {owner}=await requireAccess(ctx);
      return withFairness(owner,async()=>{
        if(revision!==null&&!isStorageHash(revision))fail('INVALID_REQUEST','Invalid revision');
        const rel=storagePath(path);
        const r=await db(s=>s.find(owner,rel,revision,ctx),ctx);
        if(!r)fail('NOT_FOUND','Unknown block');
        const bytes=await objectStore(o=>o.get(blockKey(owner,r.operation),r.size),ctx);
        if(!bytes||bytes.byteLength!==r.size||await sha256Hex(bytes)!==r.hash){
          fail('CORRUPT_BLOCK','Stored block verification failed');
        }
        queueLruTouch(owner,rel,ctx);
        return {bytes,hash:r.hash,revision:r.revision};
      },ctx);
    },

    'storage.block.commit':async({path,id,expected=null,hash,bytes},ctx)=>{
      const {owner,usage}=await requireAccess(ctx);
      return withFairness(owner,async()=>{
        const rel=storagePath(path);
        if(
          typeof id!=='string'||!uuidPattern.test(id)||
          expected!==null&&!isStorageHash(expected)||
          !isStorageHash(hash)||
          !(bytes instanceof Uint8Array)||
          !bytes.length||
          bytes.length>storageProtocol.blockBytes||
          await sha256Hex(bytes)!==hash
        ){
          fail('INVALID_REQUEST','Invalid block commit');
        }
        const revision=await sha256Hex(JSON.stringify([rel,id,expected,hash,bytes.length]));
        const row={path:rel,id,expected,hash,revision,size:bytes.length};
        let state=await db(s=>s.reserve(owner,row,ctx),ctx);
        if(state==='QUOTA_EXCEEDED'){
          await handleQuotaWithLru(owner,usage,bytes.length,ctx);
          state=await db(s=>s.reserve(owner,row,ctx),ctx);
        }
        if(state==='committed')return {revision,state};
        if(state!=='reserved')fail(state??'STORAGE_UNAVAILABLE','Storage reservation rejected');
        try{
          await objectStore(o=>o.put(blockKey(owner,id),bytes),ctx);
          const result=await db(s=>s.commit(owner,id,ctx),ctx);
          if(result!=='committed')fail(result??'STORAGE_UNAVAILABLE','Storage commit rejected');
          return {revision,state:result};
        }catch(error){
          // A lost SQL response may hide a successful commit. Only delete after
          // the database has atomically fenced the reservation away from commit.
          try{
            const cleanup={...ctx,signal:undefined};
            if(await db(s=>s.cancel(owner,id,cleanup),cleanup)){
              await objectStore(o=>o.delete(blockKey(owner,id)),cleanup);
              await db(s=>s.release(owner,id,cleanup),cleanup);
            }
          }catch{}
          throw error;
        }
      },ctx);
    },

    'storage.manifest.publish':async({manifest,id,expected=null,branch='main',displayPath=null,pinned=false},ctx)=>{
      const {owner,usage}=await requireAccess(ctx);
      return withFairness(owner,async()=>{
        if(typeof id!=='string'||!uuidPattern.test(id)||expected!==null&&!isStorageHash(expected)){
          fail('INVALID_REQUEST','Invalid manifest publish arguments');
        }
        const valid=validateManifest(manifest);
        const manifestId=await sha256Hex(JSON.stringify([
          valid.domain,valid.path,expected,id,valid.entries,valid.dependencies,valid.logicalBytes
        ]));
        const payload={
          id,
          manifestId,
          path:valid.path,
          domain:valid.domain,
          parent:expected,
          branch,
          displayName:valid.displayName,
          displayPath:typeof displayPath==='string'?displayPath.slice(0,storageProtocol.maxPathLength):null,
          entries:valid.entries,
          dependencies:valid.dependencies,
          logicalBytes:valid.logicalBytes,
          pinned:Boolean(pinned)
        };
        let result=await db(s=>s.publishManifest(owner,payload,ctx),ctx);
        if(result?.state==='QUOTA_EXCEEDED'){
          await handleQuotaWithLru(owner,usage,valid.logicalBytes,ctx);
          result=await db(s=>s.publishManifest(owner,payload,ctx),ctx);
        }
        if(result?.state!=='committed'){
          fail(result?.state??'STORAGE_UNAVAILABLE','Manifest publish rejected');
        }
        return {manifestId:result.manifestId,generation:result.generation,state:'committed'};
      },ctx);
    },

    'storage.manifest.read':async({path,manifestId=null},ctx)=>{
      const {owner}=await requireAccess(ctx);
      return withFairness(owner,async()=>{
        if(manifestId!==null&&!isStorageHash(manifestId))fail('INVALID_REQUEST','Invalid manifest ID');
        const rel=storagePath(path);
        const row=await db(s=>s.readManifest(owner,rel,manifestId,ctx),ctx);
        if(!row)fail('NOT_FOUND','Unknown manifest');
        queueLruTouch(owner,rel,ctx);
        return {...row,logicalBytes:Number(row.logicalBytes)};
      },ctx);
    },

    'storage.direct.authorize':async({path,hash,size},ctx)=>{
      const {owner,usage}=await requireAccess(ctx);
      return withFairness(owner,async()=>{
        const rel=storagePath(path);
        const maxDirect=getPolicy().storageMaxDirectBytes??defaults.storageMaxDirectBytes;
        if(!isStorageHash(hash)||!Number.isSafeInteger(size)||size<1||size>maxDirect){
          fail('INVALID_REQUEST','Direct upload exceeds limits or has invalid hash');
        }
        const uploadId=crypto.randomUUID();
        const key=directKey(owner,uploadId);
        const ttl=storageProtocol.directUploadTtlSeconds;
        const expiresAt=new Date(Date.now()+ttl*1000).toISOString();
        let state=await db(s=>s.authorizeDirect(owner,{id:uploadId,path:rel,hash,size,objectKey:key,ttlSeconds:ttl},ctx),ctx);
        if(state==='QUOTA_EXCEEDED'){
          await handleQuotaWithLru(owner,usage,size,ctx);
          state=await db(s=>s.authorizeDirect(owner,{id:uploadId,path:rel,hash,size,objectKey:key,ttlSeconds:ttl},ctx),ctx);
        }
        if(state!=='reserved')fail(state??'STORAGE_UNAVAILABLE','Direct upload authorization rejected');
        try{
          const grant=await objectStore(o=>o.authorizeDirectUpload({key,size,hash,expiresAt}),ctx);
          return {uploadId,objectKey:key,hash,size,expiresAt,grant};
        }catch(error){
          try{await db(s=>s.releaseDirectQuota(owner,size,{...ctx,signal:undefined}),{...ctx,signal:undefined});}catch{}
          throw error;
        }
      },ctx);
    },

    'storage.direct.finalize':async({uploadId},ctx)=>{
      const {owner}=await requireAccess(ctx);
      return withFairness(owner,async()=>{
        if(typeof uploadId!=='string'||!uuidPattern.test(uploadId))fail('INVALID_REQUEST','Invalid upload ID');
        const row=await db(s=>s.getDirect(owner,uploadId,ctx),ctx);
        if(!row)fail('NOT_FOUND','Unknown direct upload');
        if(row.state==='committed')return {uploadId,state:'committed',hash:row.hash,size:Number(row.size)};
        const expectedSize=Number(row.size);
        const meta=await objectStore(o=>o.head?o.head(row.objectKey):null,ctx);
        if(!meta||meta.size!==expectedSize){
          fail('CORRUPT_BLOCK','Direct uploaded object missing or size mismatch');
        }
        // Stream/verify digest when within Worker memory limit (<=16 MiB)
        if(expectedSize<=16*storageProtocol.blockBytes){
          const body=await objectStore(o=>o.get(row.objectKey,expectedSize),ctx);
          if(!body||await sha256Hex(body)!==row.hash){
            await objectStore(o=>o.delete(row.objectKey),ctx).catch(()=>{});
            fail('CORRUPT_BLOCK','Direct uploaded object hash mismatch');
          }
        }
        const state=await db(s=>s.finalizeDirect(owner,uploadId,ctx),ctx);
        if(state!=='committed')fail(state??'STORAGE_UNAVAILABLE','Direct upload finalize rejected');
        return {uploadId,state:'committed',hash:row.hash,size:expectedSize};
      },ctx);
    },

    'storage.file.download':async({paths},ctx)=>{
      const {owner}=await requireAccess(ctx);
      return withFairness(owner,async()=>{
        const normalized=normalizeBulkPaths(paths);
        const store=await resolveMetadata(ctx);
        const manifests=typeof store?.listManifestHistory==='function'
          ?await db(s=>s.listManifestHistory(owner,normalized,ctx),ctx)
          :[];
        const blockRows=[];
        for(const p of normalized){
          const prefix=p.endsWith('/')?p:p;
          let cursor=null;
          do{
            const page=await db(s=>s.page(owner,{prefix,after:cursor,limit:storageProtocol.maxPage},ctx),ctx);
            for(const item of page.items){
              if(p.endsWith('/')||item.path===p)blockRows.push(item);
            }
            cursor=page.nextCursor;
          }while(cursor);
        }
        return {
          scope:'cloud-retained-history',
          paths:normalized.map(p=>'virtual path/'+p),
          manifests:manifests.map(m=>({...m,logicalBytes:Number(m.logicalBytes)})),
          blocks:blockRows,
          externalBackupsNotice
        };
      },ctx);
    },

    'storage.file.uploadrecover':async({target='virtual path/',backup,plan=null,confirm=false},ctx)=>{
      const {owner}=await requireAccess(ctx);
      return withFairness(owner,async()=>{
        storagePath(target,{root:true});
        if(!backup||typeof backup!=='object'||!Array.isArray(backup.manifests)&&!Array.isArray(backup.blocks)){
          fail('INVALID_REQUEST','Valid backup payload required');
        }
        const usage=await db(s=>s.usage(owner,ctx),ctx);
        const digest=await sha256Hex(JSON.stringify({
          manifests:backup.manifests??[],
          blocks:backup.blocks??[]
        }));
        const previewPlan={
          hash:digest,
          generation:usage.generation??0,
          manifests:(backup.manifests??[]).length,
          blocks:(backup.blocks??[]).length,
          target
        };
        if(!confirm){
          return {...previewPlan,confirmRequired:true,scope:'cloud-retained-history'};
        }
        if(plan!==digest){
          fail('STALE_RESTORE_PLAN','Backup restore confirmation plan mismatch');
        }
        let restoredManifests=0,restoredBlocks=0;
        const errors=[];
        for(const m of backup.manifests??[]){
          try{
            const opId=crypto.randomUUID();
            await handlers['storage.manifest.publish']({
              manifest:m,id:opId,expected:m.parent??null,branch:m.branch??'recover'
            },ctx);
            restoredManifests++;
          }catch(e){
            errors.push({path:m?.path??null,code:e.code??'RESTORE_FAILED'});
          }
        }
        return {
          committed:errors.length===0,
          restoredManifests,
          restoredBlocks,
          failed:errors,
          scope:'cloud-retained-history'
        };
      },ctx);
    },

    'storage.file.delete':async({paths,plan=null,confirm=false,deviceId=null},ctx)=>{
      const {owner}=await requireAccess(ctx);
      return withFairness(owner,async()=>{
        const normalized=normalizeBulkPaths(paths);
        const dev=normalizeDeviceId(deviceId);
        if(dev)await db(s=>s.registerDevice?s.registerDevice(owner,dev,ctx):undefined,ctx);
        const ttl=getPolicy().controlPlanSeconds??defaults.controlPlanSeconds;
        if(!confirm){
          const planId=crypto.randomUUID();
          const created=await db(s=>s.createDeletePlan(owner,{
            id:planId,
            paths:normalized,
            ttlSeconds:ttl,
            preview:{
              paths:normalized.map(p=>'virtual path/'+p),
              externalBackupsNotice
            }
          },ctx),ctx);
          return {
            confirmRequired:true,
            plan:created.id,
            generation:created.generation,
            expiresAt:new Date(Date.now()+ttl*1000).toISOString(),
            paths:normalized.map(p=>'virtual path/'+p),
            preview:created.preview,
            externalBackupsNotice
          };
        }
        if(typeof plan!=='string'||!uuidPattern.test(plan)){
          fail('INVALID_REQUEST','Confirmed delete requires a valid plan UUID');
        }
        const jobId=crypto.randomUUID();
        const result=await db(s=>s.commitDelete(owner,plan,jobId,dev,ctx),ctx);
        if(!result||['UNKNOWN_DELETE_PLAN','STALE_DELETE_PLAN'].includes(result.state)){
          fail(result?.state??'STORAGE_UNAVAILABLE','Delete confirmation rejected');
        }
        const sweep=await deleteUnreferencedKeys(result.deleteKeys??[],ctx);
        return {
          jobId,
          status:result.state,
          erasedManifests:result.erasedManifests??0,
          erasedBlocks:result.erasedBlocks??0,
          deletedObjects:sweep.deleted,
          failedObjects:sweep.failed,
          pendingDevices:result.pendingDevices??[],
          externalBackupsNotice
        };
      },ctx);
    },

    'storage.delete.ack':async({deviceId,paths=[]},ctx)=>{
      const {owner}=await requireAccess(ctx);
      const dev=normalizeDeviceId(deviceId);
      if(!dev)fail('INVALID_REQUEST','deviceId is required');
      if(!Array.isArray(paths)||paths.length>storageProtocol.maxBulkPaths){
        fail('INVALID_REQUEST','Invalid ack paths');
      }
      const cleanPaths=paths.map(p=>{
        const s=String(p);
        return s.startsWith('virtual path/')?storagePath(s)+(s.endsWith('/')?'/':''):s;
      });
      return db(s=>s.ackDelete(owner,dev,cleanPaths,ctx),ctx);
    },

    'storage.job.status':async({id},ctx)=>{
      const {owner}=await requireAccess(ctx);
      if(typeof id!=='string'||!uuidPattern.test(id))fail('INVALID_REQUEST','Invalid job ID');
      const job=await db(s=>s.jobStatus(owner,id,ctx),ctx);
      if(!job)fail('NOT_FOUND','Unknown storage job');
      return job;
    },

    'storage.job.list':async({limit=20},ctx)=>{
      const {owner}=await requireAccess(ctx);
      if(!Number.isInteger(limit)||limit<1||limit>100)fail('INVALID_REQUEST','Invalid job limit');
      return {items:await db(s=>s.jobList(owner,limit,ctx),ctx)};
    },

    'storage.job.cancel':async({id},ctx)=>{
      const {owner}=await requireAccess(ctx);
      if(typeof id!=='string'||!uuidPattern.test(id))fail('INVALID_REQUEST','Invalid job ID');
      const job=await db(s=>s.jobCancel(owner,id,ctx),ctx);
      if(!job)fail('NOT_FOUND','Job not cancellable or not found');
      return job;
    },

    'storage.job.claim':async({lease,leaseSeconds=120},ctx)=>{
      if(typeof lease!=='string'||!uuidPattern.test(lease))fail('INVALID_REQUEST','Invalid lease ID');
      if(!configured)return null;
      return db(s=>s.jobClaim(lease,leaseSeconds,ctx),ctx);
    },

    'storage.job.save':async({id,lease,revision,state,checkpoint,result,errorCode,leaseSeconds=120},ctx)=>{
      if(typeof id!=='string'||!uuidPattern.test(id)||typeof lease!=='string'||!uuidPattern.test(lease)){
        fail('INVALID_REQUEST','Invalid job lease');
      }
      if(!['running','paused','pending_devices','completed','failed','cancelled'].includes(state)){
        fail('INVALID_REQUEST','Invalid job state');
      }
      return db(s=>s.jobSave({id,lease,revision,state,checkpoint,result,errorCode,leaseSeconds},ctx),ctx);
    }
  };

  return {configured,handlers,flushLruBatch};
}
