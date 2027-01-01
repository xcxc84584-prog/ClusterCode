import {
  storagePath,
  storageProtocol,
  isStorageHash,
  validateManifest,
  externalBackupsNotice
} from '../../contracts/public/storage-apis.mjs';
import {runtimePolicyDefaults as defaults} from '../../contracts/public/iam-policy.mjs';
import {fail} from '../../contracts/primitives.mjs';
import {edgeAdmissionLeaseMs,edgeMaintenanceBatch,createAdmission} from '../../contracts/admission.mjs';

const uuidPattern=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const encoder=new TextEncoder();
const blockKey=(owner,operation)=>'accounts/'+owner+'/blocks/'+operation;
const directKey=(owner,uploadId)=>'accounts/'+owner+'/direct/'+uploadId;

async function sha256Hex(value){
  const bytes=typeof value==='string'?encoder.encode(value):value;
  const buf=await crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(buf),b=>b.toString(16).padStart(2,'0')).join('');
}

function encodeBackupBytes(bytes){
  let value='';
  for(let i=0;i<bytes.length;i+=32768)value+=String.fromCharCode(...bytes.subarray(i,i+32768));
  return btoa(value);
}
function decodeBackupBytes(value){
  try{return Uint8Array.from(atob(value),c=>c.charCodeAt(0));}
  catch{fail('INVALID_BACKUP','Invalid base64 material');}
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
    // Record-owned immutable chunks are part of a file, not unrelated siblings.
    if(!trailing&&/^(agents\/[^/]+|chat\/[^/]+\/(draft|(?:files|messages)\/[^/]+))$/.test(rel))seen.add(rel+'/.parts/');

  }
  return [...seen].sort();
}

// Full chat erasure includes the directory/agent identity. Record-level
// deletion and backup selection retain their existing narrower semantics.
function normalizeDeletePaths(paths){
  const selected=new Set(normalizeBulkPaths(paths));
  for(const path of selected){
    const match=/^chat\/([^/]+)\/$/.exec(path);
    if(match&&match[1]!=='~draft'){selected.add('agents/'+match[1]);selected.add('agents/'+match[1]+'/.parts/');}
  }
  return [...selected].sort();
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
  const perPrincipalActive=createAdmission({leaseMs:edge?edgeAdmissionLeaseMs:0});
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
    return observe('storage.metadata',()=>work(store),ctx,[...(metadataProviders??[])].find(([,candidate])=>candidate===store)?.[0]);
  }

  async function objectStore(work,ctx){
    const store=await resolveObjects(ctx);
    if(!store)fail('CAPABILITY_UNAVAILABLE','Cloud storage objects not configured');
    return observe('storage.objects',()=>work(store),ctx,[...(objectProviders??[])].find(([,candidate])=>candidate===store)?.[0]);
  }

  // Per-principal fairness admission (R03/R14): one busy account cannot consume
  // every concurrent slot on an instance and starve other accounts.
  async function withFairness(owner,work,ctx){
    const cap=getPolicy().storagePerPrincipalMaxActive??defaults.storagePerPrincipalMaxActive;
    const permit=perPrincipalActive.acquire(owner,cap,{deadlineAt:ctx?.deadlineAt});
    if(!permit)throw Object.assign(Error('Per-account storage concurrency limit reached'),{code:'BACKPRESSURE',admissionCause:'STORAGE_PRINCIPAL_LIMIT'});
    try{
      ctx?.signal?.throwIfAborted?.();
      const result=await work();
      if(!permit.live())fail('OUTCOME_UNKNOWN','Storage admission expired; reconcile operation state');
      return result;
    }finally{
      permit.release();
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
    let store;try{store=await resolveObjects(ctx);}catch{return {deleted:0,failed:keys.length};}
    if(!store)return {deleted:0,failed:keys.length};
    const selected=edge?keys.slice(0,edgeMaintenanceBatch):keys;
    let deleted=0,failed=keys.length-selected.length;
    for(let i=0;i<selected.length;i+=width){
      const slice=selected.slice(i,i+width);
      await Promise.all(slice.map(async key=>{
        try{
          ctx.signal?.throwIfAborted();
          await observe('storage.objects',()=>store.delete(key),ctx,[...(objectProviders??[])].find(([,candidate])=>candidate===store)?.[0]);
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
      if(ctx.actor)fail('PERMISSION_DENIED','Internal storage operation');
      if(!configured)return {configured:false,processed:0,failed:0,directCleaned:0,prunedAborted:0};
      const configuredLimit=getPolicy().storagePageSize??storageProtocol.defaultPage;
      const limit=edge?Math.min(configuredLimit,Math.max(1,edgeMaintenanceBatch/2)):configuredLimit;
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
            await db(s=>s.releaseDirectQuota(d.owner,d.id,ctx),ctx);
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
        if(typeof store.forcePrune==='function')await db(s=>s.forcePrune(limit,hours,ctx),ctx);
        if(typeof store.ensureOrphanJob==='function')await db(s=>s.ensureOrphanJob(hours,ctx),ctx);
      }
      const purged=typeof store?.purgeDue==='function'?await db(s=>s.purgeDue(limit,ctx),ctx):0;
      return {configured:true,processed,failed,directCleaned,prunedAborted,purged};
    },

    'storage.reconcile.orphans':async({prefix='accounts/',cursor=null,limit=100},ctx)=>{
      if(ctx.actor)fail('PERMISSION_DENIED','Internal storage operation');
      if(!configured)return {configured:false,scanned:0,orphansRemoved:0,nextCursor:null};
      const bounded=Math.max(1,Math.min(edge?edgeMaintenanceBatch:200,Number.isInteger(limit)?limit:100));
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
        if(!Number.isFinite(ts)||ts>cutoff)continue;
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

    'storage.index.page':async({prefix,after=null,limit,generation=null,chronological=false},ctx)=>{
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
        return db(s=>s.page(owner,{prefix:p,after,limit:pageSize,generation,chronological:chronological===true},ctx),ctx);
      },ctx);
    },

    'storage.scope.head':async({path,branchId=null,deviceId=null},ctx)=>{
      const {owner}=await requireAccess(ctx);
      return withFairness(owner,async()=>{
        const rel=storagePath(path);
        const branch=branchId?String(branchId):null;
        if(branch&&!/^[A-Za-z0-9._:-]{1,128}$/.test(branch))fail('INVALID_BRANCH','Invalid branch ID');
        const dev=normalizeDeviceId(deviceId);
        if(path.endsWith('/')&&/^chat\/[^/]+$/.test(rel)){
          const erased=await db(s=>s.roomErased?s.roomErased(owner,rel+'/',ctx):false,ctx);
          return {head:null,erased:erased===true};
        }
        const r=await db(s=>s.find(owner,rel,null,ctx,branch),ctx);
        const tokenHash=dev?await tokenHashOf(ctx.deviceToken??null):null;
        const ptr=dev&&typeof (await resolveMetadata(ctx))?.resolvePointer==='function'
          ?await db(s=>s.resolvePointer(owner,dev,rel,tokenHash,'user',ctx),ctx):null;
        if(['DEVICE_REVOKED','DEVICE_UNREGISTERED','DEVICE_UNAUTHORIZED'].includes(ptr?.state)){
          fail(ptr.state,'Device pointer access denied');
        }
        return {
          head:r?{
            revision:r.revision,hash:r.hash,size:r.size,
            branchId:r.branchId??branch??'main',
            ...(r.tombstone?{tombstone:true}:{}),
            ...(r.contentHash?{contentHash:r.contentHash}:{}),
            ...(r.committedAt?{committedAt:r.committedAt}:{}),
            ...(r.deletedAt?{deletedAt:r.deletedAt}:{}),
            ...(r.recordOrder==null?{}:{recordOrder:Number(r.recordOrder)})
          }:null,
          ...(ptr?{pointer:ptr}:{})
        };
      },ctx);
    },

    'storage.block.read':async({path,revision=null,branchId=null},ctx)=>{
      const {owner}=await requireAccess(ctx);
      return withFairness(owner,async()=>{
        if(revision!==null&&!isStorageHash(revision))fail('INVALID_REQUEST','Invalid revision');
        const branch=branchId?String(branchId):null;
        if(branch&&!/^[A-Za-z0-9._:-]{1,128}$/.test(branch))fail('INVALID_BRANCH','Invalid branch ID');
        const rel=storagePath(path);
        const r=await db(s=>s.find(owner,rel,revision,ctx,branch),ctx);
        if(!r)fail('NOT_FOUND','Unknown block');
        const bytes=await objectStore(o=>o.get(blockKey(owner,r.operation),r.size),ctx);
        if(!bytes||bytes.byteLength!==r.size||await sha256Hex(bytes)!==r.hash){
          fail('CORRUPT_BLOCK','Stored block verification failed');
        }
        queueLruTouch(owner,rel,ctx);
        return {bytes,hash:r.hash,revision:r.revision,branchId:r.branchId??branch??'main',tombstone:Boolean(r.tombstone)};
      },ctx);
    },

    'storage.force.prepare':async({deviceId,generation,entries},ctx)=>{
      const {owner}=await requireAccess(ctx);
      const dev=normalizeDeviceId(deviceId),token=await tokenHashOf(ctx.deviceToken??null);
      if(!dev||!token||!Number.isSafeInteger(generation)||generation<0||!entries||typeof entries!=='object'||Array.isArray(entries))
        fail('INVALID_REQUEST','Invalid force preview');
      const paths=Object.entries(entries);
      if(!paths.length||paths.length>storageProtocol.maxBulkPaths)fail('INVALID_REQUEST','Force preview exceeds bounded file count');
      for(const [path,hash] of paths){
        if(storagePath('vp/'+path)!==path||!/^(agents\/[^/]+|chat\/[^/]+\/(draft|(?:files|messages)\/[^/]+))$/.test(path)
          ||hash!==null&&!isStorageHash(hash))fail('INVALID_REQUEST','Invalid force file entry');
      }
      return withFairness(owner,async()=>{
        const result=await db(s=>s.forcePrepare(owner,crypto.randomUUID(),dev,token,generation,entries,getPolicy().storagePointerPlanSeconds,ctx),ctx);
        if(result?.state!=='preview')fail(result?.state??'STORAGE_UNAVAILABLE','Force preview rejected');
        return result;
      },ctx);
    },
    'storage.force.abort':async({deviceId,plan},ctx)=>{
      const {owner}=await requireAccess(ctx);
      const dev=normalizeDeviceId(deviceId),token=await tokenHashOf(ctx.deviceToken??null);
      if(!dev||!token||!uuidPattern.test(plan??''))fail('INVALID_REQUEST','Invalid force abort');
      return withFairness(owner,async()=>{
        const result=await db(s=>s.forceAbort(owner,plan,dev,token,ctx),ctx);
        if(!['cancelled','committed'].includes(result?.state))fail(result?.state??'STORAGE_UNAVAILABLE','Force abort rejected');
        return result;
      },ctx);
    },
    'storage.force.commit':async({deviceId,plan},ctx)=>{
      const {owner}=await requireAccess(ctx);
      const dev=normalizeDeviceId(deviceId),token=await tokenHashOf(ctx.deviceToken??null);
      if(!dev||!token||!uuidPattern.test(plan??''))fail('INVALID_REQUEST','Invalid force confirmation');
      return withFairness(owner,async()=>{
        const result=await db(s=>s.forceCommit(owner,plan,dev,token,ctx),ctx);
        if(result?.state!=='committed')fail(result?.state??'STORAGE_UNAVAILABLE','Force confirmation rejected');
        return result;
      },ctx);
    },

    'storage.block.commit':async({path,id,expected=null,hash,bytes,recordOrder=null,branchId=null,deviceId=null,tombstone=false,contentHash=null,dependencyRefs=[],crudOp=null,forcePlan=null},ctx)=>{
      const {owner,usage}=await requireAccess(ctx);
      return withFairness(owner,async()=>{
        const rel=storagePath(path);
        const branch=branchId===null||branchId===undefined||branchId===''?'main':String(branchId);
        if(!/^[A-Za-z0-9._:-]{1,128}$/.test(branch))fail('INVALID_BRANCH','Invalid branch ID');
        const dev=normalizeDeviceId(deviceId);
        if(crudOp!==null&&!['00','01','10','11'].includes(crudOp))fail('INVALID_REQUEST','Invalid CRUD op');
        if(contentHash!==null&&!isStorageHash(contentHash))fail('INVALID_REQUEST','Invalid content hash');
        if(!Array.isArray(dependencyRefs)||dependencyRefs.length>256||dependencyRefs.some(d=>typeof d!=='string'||d.length>storageProtocol.maxPathLength)){
          fail('INVALID_REQUEST','Invalid dependency refs');
        }
        if(
          typeof id!=='string'||!uuidPattern.test(id)||
          expected!==null&&!isStorageHash(expected)||
          !isStorageHash(hash)||
          recordOrder!==null&&(!Number.isSafeInteger(recordOrder)||recordOrder<0)||
          !(bytes instanceof Uint8Array)||
          !bytes.length||
          bytes.length>storageProtocol.blockBytes||
          await sha256Hex(bytes)!==hash
        ){
          fail('INVALID_REQUEST','Invalid block commit');
        }
        const revision=await sha256Hex(JSON.stringify([rel,id,expected,hash,bytes.length]));
        const useBranch=Boolean(branch!=='main'||dev||tombstone||contentHash||dependencyRefs.length||crudOp);
        const store=await resolveMetadata(ctx);
        const row={path:rel,id,expected,hash,revision,size:bytes.length,recordOrder,branchId:branch,tombstone:Boolean(tombstone),contentHash,dependencyRefs,crudOp};
        const doBranch=useBranch&&typeof store?.reserveBranch==='function'&&typeof store?.commitBranch==='function';
        if(forcePlan!==null){
          const token=await tokenHashOf(ctx.deviceToken??null);
          if(!uuidPattern.test(forcePlan)||!dev||!token||branch!=='main'||!store?.forceStage)fail('INVALID_REQUEST','Invalid force stage');
          const dependencies=[];
          if(!rel.includes('/.parts/')){
            let descriptor;
            try{descriptor=JSON.parse(new TextDecoder().decode(bytes));}catch{fail('INVALID_REQUEST','Invalid record descriptor');}
            if(descriptor?.version!==1||Boolean(descriptor.deleted)!==Boolean(tombstone)
              ||(!tombstone&&descriptor.recordHash!==contentHash))fail('INVALID_REQUEST','Descriptor mismatch');
            if(!tombstone){
              if(descriptor.data!==undefined&&await sha256Hex(JSON.stringify(descriptor.data))!==contentHash)fail('CORRUPT_BLOCK','Record hash mismatch');
              if(!Array.isArray(descriptor.blobs)||((descriptor.data===undefined)===(!descriptor.parts?.length)))fail('INVALID_REQUEST','Incomplete record descriptor');
              for(const parts of [descriptor.parts??[],...descriptor.blobs.map(b=>b.parts)]){
                if(!Array.isArray(parts))fail('INVALID_REQUEST','Invalid chunk list');
                for(const item of parts){
                  const path=storagePath(item.path);
                  if(!path.startsWith(rel+'/.parts/')||!isStorageHash(item.hash)||!Number.isInteger(item.size)||item.size<1||item.size>storageProtocol.blockBytes)
                    fail('INVALID_REQUEST','Invalid chunk dependency');
                  dependencies.push({path,hash:item.hash,size:item.size});
                }
              }
            }
          }
          const state=await db(s=>s.forceStage(owner,forcePlan,dev,token,{...row,dependencies},ctx),ctx);
          if(!['reserved','OPERATION_PENDING'].includes(state))fail(state??'STORAGE_UNAVAILABLE','Force stage rejected');
          await objectStore(o=>o.put(blockKey(owner,id),bytes),ctx);
          const verified=await objectStore(o=>o.get(blockKey(owner,id),bytes.length),ctx);
          if(!verified||verified.byteLength!==bytes.length||await sha256Hex(verified)!==hash)fail('CORRUPT_BLOCK','Force stage verification failed');
          if(!await db(s=>s.forceReady(owner,forcePlan,id,ctx),ctx))fail('STALE_FORCE_PLAN','Force stage expired');
          return {state:'staged',revision};
        }

        let state=await db(s=>doBranch?s.reserveBranch(owner,row,ctx):s.reserve(owner,row,ctx),ctx);
        if(state==='QUOTA_EXCEEDED'){
          await handleQuotaWithLru(owner,usage,bytes.length,ctx);
          state=await db(s=>doBranch?s.reserveBranch(owner,row,ctx):s.reserve(owner,row,ctx),ctx);
        }
        if(state==='committed')return {revision,state,branchId:branch};
        if(state!=='reserved'&&state!=='OPERATION_PENDING')fail(state??'STORAGE_UNAVAILABLE','Storage reservation rejected');
        const tokenHash=ctx.deviceToken?await sha256Hex(new TextEncoder().encode(ctx.deviceToken)):null;
        try{
          await objectStore(o=>o.put(blockKey(owner,id),bytes),ctx);
          if(doBranch){
            const committed=await db(s=>s.commitBranch(owner,id,dev,tokenHash,ctx),ctx);
            if(committed?.state!=='committed')fail(committed?.state??'STORAGE_UNAVAILABLE','Storage commit rejected');
            return committed;
          }
          const result=await db(s=>s.commit(owner,id,ctx),ctx);
          if(result!=='committed')fail(result??'STORAGE_UNAVAILABLE','Storage commit rejected');
          return {revision,state:result,branchId:branch};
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
        if(size>16*storageProtocol.blockBytes)fail('DIRECT_VERIFICATION_UNAVAILABLE','Provider has no streaming checksum verification');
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
          try{await db(s=>s.releaseDirectQuota(owner,uploadId,{...ctx,signal:undefined}),{...ctx,signal:undefined});}catch{}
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
        if(expectedSize>16*storageProtocol.blockBytes){
          fail('DIRECT_VERIFICATION_UNAVAILABLE','Provider has no streaming checksum verification');
        }else{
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
      const {owner,usage}=await requireAccess(ctx);
      return withFairness(owner,async()=>{
        const normalized=normalizeBulkPaths(paths);
        const blocks=await db(s=>s.listBlockHistory(owner,normalized,ctx),ctx);
        const manifests=await db(s=>s.listManifestHistory(owner,normalized,ctx),ctx);
        if(blocks.length+manifests.length>storageProtocol.maxBackupRecords)fail('BACKUP_LIMIT','Select a smaller batch');
        let total=0;
        async function material(key,size,hash){
          total+=Number(size);
          if(total>storageProtocol.maxBackupBytes)fail('BACKUP_LIMIT','Select a smaller batch');
          const bytes=await objectStore(o=>o.get(key,Number(size)),ctx);
          if(!bytes||bytes.length!==Number(size)||await sha256Hex(bytes)!==hash)fail('CORRUPT_BLOCK','Backup material missing or corrupt');
          return encodeBackupBytes(bytes);
        }
        const exported=[];
        for(const b of blocks){
          const {operation,...row}=b;
          exported.push({...row,recordOrder:b.recordOrder==null?null:Number(b.recordOrder),size:Number(b.size),data:await material(blockKey(owner,operation),b.size,b.hash)});
        }
        const blobs=[];
        for(const hash of new Set(manifests.flatMap(m=>m.entries.map(e=>e.hash)))){
          const b=await db(s=>s.findBackupMaterial(owner,hash,ctx),ctx);
          if(!b)fail('MISSING_BLOCK','Referenced backup material missing');
          blobs.push({hash,size:Number(b.size),data:await material(b.objectKey,b.size,hash)});
        }
        if((await db(s=>s.usage(owner,ctx),ctx)).generation!==usage.generation)fail('INDEX_SNAPSHOT_EXPIRED','Backup changed during export');
        if(blocks.length+manifests.length+blobs.length>storageProtocol.maxBackupRecords)fail('BACKUP_LIMIT','Select a smaller batch');
        const archive={format:'cc-cloud-backup-v2',scope:'cloud-retained-history',paths:normalized.map(p=>'virtual path/'+p),
          manifests:manifests.map(m=>({...m,logicalBytes:Number(m.logicalBytes)})),blocks:exported,blobs,externalBackupsNotice};
        if(encoder.encode(JSON.stringify(archive)).length>storageProtocol.maxBackupJsonBytes)fail('BACKUP_LIMIT','Select a smaller batch');
        return archive;
      },ctx);
    },

    'storage.file.uploadrecover':async({target='virtual path/',backup,plan=null,confirm=false},ctx)=>{
      const {owner,usage}=await requireAccess(ctx);
      return withFairness(owner,async()=>{
        // Relocation is not yet a supported restore operation. Never ignore target.
        if(target!=='virtual path/')fail('INVALID_REQUEST','Restore requires original virtual paths');
        if(backup?.format!=='cc-cloud-backup-v2'||!Array.isArray(backup.blocks)||!Array.isArray(backup.manifests)||!Array.isArray(backup.blobs)
          ||!backup.blocks.length&&!backup.manifests.length||backup.blocks.length+backup.manifests.length+backup.blobs.length>storageProtocol.maxBackupRecords
          ||encoder.encode(JSON.stringify(backup)).length>storageProtocol.maxBackupJsonBytes)fail('INVALID_BACKUP','Complete bounded archive required');
        const paths=normalizeBulkPaths(backup.paths);
        const matches=p=>paths.some(t=>p===t||t.endsWith('/')&&p.startsWith(t));
        const digest=await sha256Hex(JSON.stringify({owner,target,backup}));
        const binary=new Map();let total=0;
        for(const row of [...backup.blocks,...backup.blobs]){
          if(!isStorageHash(row.hash)||!Number.isSafeInteger(row.size)||row.size<1||typeof row.data!=='string')fail('INVALID_BACKUP','Malformed material');
          total+=row.size;
          if(total>storageProtocol.maxBackupBytes)fail('BACKUP_LIMIT','Select a smaller batch');
          const bytes=decodeBackupBytes(row.data);
          if(bytes.length!==row.size||await sha256Hex(bytes)!==row.hash)fail('CORRUPT_BLOCK','Backup checksum mismatch');
          binary.set(row,bytes);
        }
        const blobHashes=new Map(backup.blobs.map(b=>[b.hash,b.size]));
        if(blobHashes.size!==backup.blobs.length)fail('INVALID_BACKUP','Duplicate blob');
        const ids=new Set(),heads=new Set();
        function validateRow(row,id){
          if(!isStorageHash(id)||ids.has(id)||!matches(storagePath('virtual path/'+row.path))
            ||typeof row.head!=='boolean'||!Number.isFinite(Date.parse(row.committedAt)))fail('INVALID_BACKUP','Invalid version row');
          if(row.head&&heads.has(row.path))fail('INVALID_BACKUP','Duplicate head');
          ids.add(id);if(row.head)heads.add(row.path);
        }
        for(const b of backup.blocks){validateRow(b,b.revision);if(b.size>storageProtocol.blockBytes||b.recordOrder!=null&&(!Number.isSafeInteger(b.recordOrder)||b.recordOrder<0))fail('INVALID_BACKUP','Invalid block metadata');}
        ids.clear();heads.clear();
        for(const m of backup.manifests){
          validateRow(m,m.manifestId);validateManifest(m);
          if(m.dependencies?.some(p=>!matches(String(p).replace(/^virtual path\//,''))))fail('INVALID_BACKUP','External manifest dependency');
          if(m.entries.some(e=>blobHashes.get(e.hash)!==e.size))fail('MISSING_BLOCK','Manifest material missing');
        }
        if(!confirm){
          const id=crypto.randomUUID();
          await db(s=>s.createRestorePlan(owner,{id,digest,generation:usage.generation,ttlSeconds:getPolicy().controlPlanSeconds},ctx),ctx);
          return {hash:id,generation:usage.generation,manifests:backup.manifests.length,blocks:backup.blocks.length,target,confirmRequired:true};
        }
        if(!uuidPattern.test(plan??''))fail('STALE_RESTORE_PLAN','Invalid restore plan');
        const stored=await db(s=>s.readRestorePlan(owner,plan,ctx),ctx);
        if(!stored||stored.digest!==digest)fail('STALE_RESTORE_PLAN','Restore confirmation mismatch');
        if(stored.result)return stored.result;
        if(Number(stored.generation)!==usage.generation||Date.parse(stored.expiresAt)<=Date.now())fail('STALE_RESTORE_PLAN','Restore generation or expiry changed');
        // Map retained ancestry into new immutable IDs. Missing older ancestors
        // (already reclaimed in the source) start a retained-history root.
        const archive={blocks:[],manifests:[],blobs:[]},staged=[];
        async function mapVersions(rows,key,build){
          const byId=new Map(rows.map(r=>[r[key],r])),mapped=new Map(),visiting=new Set();
          async function visit(row){
            if(mapped.has(row[key]))return mapped.get(row[key]);
            if(visiting.has(row[key]))fail('INVALID_BACKUP','Cyclic version chain');
            visiting.add(row[key]);
            const parentRow=byId.get(row.parent);
            if(parentRow&&parentRow.path!==row.path)fail('INVALID_BACKUP','Cross-path parent');
            const parent=parentRow?await visit(parentRow):null;
            const newId=await build(row,parent);
            visiting.delete(row[key]);mapped.set(row[key],newId);return newId;
          }
          for(const row of rows)await visit(row);
        }
        await mapVersions(backup.blocks,'revision',async(b,parent)=>{
          const operation=crypto.randomUUID(),revision=await sha256Hex(JSON.stringify([b.path,operation,parent,b.hash,b.size]));
          const {data,...row}=b;archive.blocks.push({...row,operation,revision,parent});
          staged.push([blockKey(owner,operation),binary.get(b)]);return revision;
        });
        for(const b of backup.blobs){
          const objectKey='accounts/'+owner+'/restore/'+crypto.randomUUID();
          archive.blobs.push({hash:b.hash,size:b.size,objectKey});staged.push([objectKey,binary.get(b)]);
        }
        await mapVersions(backup.manifests,'manifestId',async(m,parent)=>{
          const operation=crypto.randomUUID(),valid=validateManifest(m);
          const manifestId=await sha256Hex(JSON.stringify([valid.domain,valid.path,parent,operation,valid.entries,valid.dependencies,valid.logicalBytes]));
          archive.manifests.push({...valid,parent,operation,manifestId,branch:m.branch??'main',head:m.head,pinned:Boolean(m.pinned),committedAt:m.committedAt});
          return manifestId;
        });
        // Stage new immutable keys, then atomically publish metadata. Unknown DB
        // outcomes must not delete potentially committed keys; orphan sweep owns them.
        for(const [key,bytes] of staged){ctx.signal?.throwIfAborted();await objectStore(o=>o.put(key,bytes),ctx);}
        const outcome=await db(s=>s.restoreArchive(owner,plan,digest,archive,ctx),ctx);
        if(outcome?.state!=='committed')fail(outcome?.state??'STORAGE_UNAVAILABLE','Restore rejected');
        return outcome;
      },ctx);
    },

    'storage.file.delete':async({paths,plan=null,confirm=false,deviceId=null},ctx)=>{
      const {owner}=await requireAccess(ctx);
      return withFairness(owner,async()=>{
        const normalized=normalizeDeletePaths(paths);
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
        const result=await db(s=>s.commitDelete(owner,plan,jobId,dev,normalized,ctx),ctx);
        if(!result||!['completed','pending_devices','already_committed'].includes(result.state)){
          fail(result?.state??'STORAGE_UNAVAILABLE','Delete confirmation rejected');
        }
        const keys=result.deleteKeys??[];
        // The metadata transaction already committed a durable bulk-delete job.
        // Do not fan out potentially hundreds of R2 requests in the HTTP
        // invocation or race the fenced job runner. It owns physical cleanup.
        const deferred=edge&&keys.length>0;
        const sweep=deferred?{deleted:0,failed:0}:await deleteUnreferencedKeys(keys,ctx);
        return {
          jobId:result.jobId??jobId,
          status:result.state==='already_committed'?'pending_verification':deferred||sweep.failed?'pending_objects':result.state,
          erasedManifests:result.erasedManifests??0,
          erasedBlocks:result.erasedBlocks??0,
          deletedObjects:sweep.deleted,
          failedObjects:sweep.failed,
          pendingObjects:deferred?keys.length:sweep.failed,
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

    'storage.job.delete.objects':async({owner,keys},ctx)=>{
      if(ctx.actor)fail('PERMISSION_DENIED','Internal storage operation');
      if(!uuidPattern.test(owner??'')||!Array.isArray(keys)||keys.length>200||keys.some(k=>typeof k!=='string'||!k.startsWith('accounts/'+owner+'/')))fail('INVALID_REQUEST','Invalid delete checkpoint');
      const sweep=await deleteUnreferencedKeys(keys,ctx);
      if(sweep.failed)fail('STORAGE_UNAVAILABLE','Pending object removal');
      return sweep;
    },

    'storage.job.claim':async({lease,leaseSeconds=120},ctx)=>{
      if(ctx.actor)fail('PERMISSION_DENIED','Internal storage operation');
      if(typeof lease!=='string'||!uuidPattern.test(lease))fail('INVALID_REQUEST','Invalid lease ID');
      if(!configured)return null;
      return db(s=>s.jobClaim(lease,leaseSeconds,ctx),ctx);
    },

    'storage.job.save':async({id,lease,revision,state,checkpoint,result,errorCode,leaseSeconds=120},ctx)=>{
      if(ctx.actor)fail('PERMISSION_DENIED','Internal storage operation');
      if(typeof id!=='string'||!uuidPattern.test(id)||typeof lease!=='string'||!uuidPattern.test(lease)){
        fail('INVALID_REQUEST','Invalid job lease');
      }
      if(!['running','paused','pending_devices','completed','failed','cancelled'].includes(state)){
        fail('INVALID_REQUEST','Invalid job state');
      }
      return db(s=>s.jobSave({id,lease,revision,state,checkpoint,result,errorCode,leaseSeconds},ctx),ctx);
    },

    'storage.device.register':async({deviceId,deviceToken=null},ctx)=>{
      const {owner}=await requireAccess(ctx);
      const dev=normalizeDeviceId(deviceId);
      if(!dev)fail('INVALID_REQUEST','deviceId is required');
      const supplied=typeof deviceToken==='string'&&/^[A-Za-z0-9_-]{32,128}$/.test(deviceToken)?deviceToken:(ctx.deviceToken??null);
      const rawTok=supplied??mintDeviceToken();
      const tokenHash=await tokenHashOf(rawTok);
      const res=await db(s=>s.registerDevice(owner,dev,tokenHash,ctx),ctx);
      if(['DEVICE_REVOKED','DEVICE_UNAUTHORIZED'].includes(res?.state))fail(res.state,'Device registration rejected');
      return {...(res??{state:'active',deviceId:dev}),...(res?.state==='active'||!res?{deviceToken:rawTok}:{})};
    },

    'storage.device.revoke':async({deviceId,accountId=null},ctx)=>{
      const owner=await resolvePointerOwner(ctx,accountId);
      const dev=normalizeDeviceId(deviceId);
      if(!dev)fail('INVALID_REQUEST','deviceId is required');
      const res=await db(s=>s.revokeDevice(owner,dev,ctx),ctx);
      if(res?.state==='NOT_FOUND')fail('NOT_FOUND','Device not found');
      return res;
    },

    'storage.device.list':async({accountId=null},ctx)=>{
      const owner=await resolvePointerOwner(ctx,accountId);
      const items=await db(s=>s.listDevices?s.listDevices(owner,ctx):[],ctx);
      return {items};
    },

    'storage.file.branches':async({path,includeArchived=false,accountId=null},ctx)=>{
      const owner=await resolvePointerOwner(ctx,accountId);
      const rel=storagePath(path);
      const items=await db(s=>s.listBranches?s.listBranches(owner,rel,Boolean(includeArchived),ctx):[],ctx);
      return {path:rel,items};
    },

    'storage.file.branch.archive':async({path,branchId,action='archive',accountId=null},ctx)=>{
      const owner=await resolvePointerOwner(ctx,accountId);
      const rel=storagePath(path);
      if(typeof branchId!=='string'||!/^[A-Za-z0-9._:-]{1,128}$/.test(branchId)||branchId==='main'){
        fail('INVALID_BRANCH','Cannot archive or recover main branch');
      }
      if(!['archive','recover'].includes(action))fail('INVALID_REQUEST','Invalid branch action');
      const res=await db(s=>s.archiveBranch(owner,rel,branchId,action,ctx),ctx);
      if(!res)fail('NOT_FOUND','Branch not found');
      return res;
    },

    'storage.file.latest':async({path,accountId=null},ctx)=>{
      const owner=await resolvePointerOwner(ctx,accountId);
      const rel=storagePath(path);
      return db(s=>s.latestRevision(owner,rel,ctx),ctx);
    },

    'storage.pointer.get':async({path,scope='device',deviceId=null,accountId=null},ctx)=>{
      const owner=await resolvePointerOwner(ctx,accountId);
      const rel=storagePath(path);
      const s=String(scope??'device').toLowerCase();
      if(!['device','account'].includes(s))fail('INVALID_REQUEST','Invalid pointer scope');
      if(s==='account'){
        const intent=await db(st=>st.readAccountIntent?st.readAccountIntent(owner,rel,ctx):null,ctx);
        const latest=await db(st=>st.latestRevision(owner,rel,ctx),ctx);
        return {scope:'account',path:rel,intent,latest:latest?.latest??null,erased:Boolean(latest?.erased),newDeviceRule:'latest'};
      }
      const dev=normalizeDeviceId(deviceId);
      if(!dev)fail('INVALID_REQUEST','deviceId is required for device pointer scope');
      const actor=requireActor(ctx);
      const isAdmin=actor.role==='admin'&&actor.actorType==='admin';
      const tokenHash=isAdmin?null:await tokenHashOf(ctx.deviceToken??null);
      const res=await db(st=>st.resolvePointer(owner,dev,rel,tokenHash,isAdmin?'admin':'user',ctx),ctx);
      if(['DEVICE_REVOKED','DEVICE_UNREGISTERED','DEVICE_UNAUTHORIZED'].includes(res?.state))fail(res.state,'Device pointer access denied');
      return {scope:'device',deviceId:dev,path:rel,...res};
    },

    'storage.pointer.select':async({path,branchId,revision=null,scope='device',deviceId=null,accountId=null,plan=null,confirm=false,idempotencyKey=null},ctx)=>{
      const owner=await resolvePointerOwner(ctx,accountId);
      const rel=storagePath(path);
      const sc=String(scope??'device').toLowerCase();
      if(!['device','account'].includes(sc))fail('INVALID_REQUEST','Invalid pointer scope');
      const dev=sc==='device'?normalizeDeviceId(deviceId):null;
      if(sc==='device'&&!dev)fail('INVALID_REQUEST','deviceId is required for device scope');
      if(typeof branchId!=='string'||!/^[A-Za-z0-9._:-]{1,128}$/.test(branchId))fail('INVALID_BRANCH','Invalid branch ID');
      if(revision!==null&&!isStorageHash(revision))fail('INVALID_REVISION','Invalid revision hash');
      if(idempotencyKey!==null&&(typeof idempotencyKey!=='string'||idempotencyKey.length>128))fail('INVALID_REQUEST','Invalid idempotencyKey');
      return handlePointerOp(owner,{
        opKind:'select',scope:sc,deviceId:dev,path:rel,branchId,revision,plan,confirm:Boolean(confirm),idempotencyKey
      },ctx);
    },

    'storage.pointer.reset':async({path,scope='device',deviceId=null,accountId=null,plan=null,confirm=false,idempotencyKey=null},ctx)=>{
      const owner=await resolvePointerOwner(ctx,accountId);
      const rel=storagePath(path);
      const sc=String(scope??'device').toLowerCase();
      if(!['device','account'].includes(sc))fail('INVALID_REQUEST','Invalid pointer scope');
      const dev=sc==='device'?normalizeDeviceId(deviceId):null;
      if(sc==='device'&&!dev)fail('INVALID_REQUEST','deviceId is required for device scope');
      if(idempotencyKey!==null&&(typeof idempotencyKey!=='string'||idempotencyKey.length>128))fail('INVALID_REQUEST','Invalid idempotencyKey');
      return handlePointerOp(owner,{
        opKind:'reset',scope:sc,deviceId:dev,path:rel,branchId:null,revision:null,plan,confirm:Boolean(confirm),idempotencyKey
      },ctx);
    },

    'storage.pointer.ack':async({deviceId,ops=[]},ctx)=>{
      const {owner}=await requireAccess(ctx);
      const dev=normalizeDeviceId(deviceId);
      if(!dev)fail('INVALID_REQUEST','deviceId is required');
      if(!Array.isArray(ops)||ops.length>storageProtocol.maxBulkPaths)fail('INVALID_REQUEST','Invalid ack ops');
      const clean=ops.map(o=>{
        if(!o||typeof o!=='object'||!uuidPattern.test(o.opId??''))fail('INVALID_REQUEST','Invalid pointer op ack entry');
        return {
          opId:o.opId,
          applied:o.applied===true,
          ...(o.failed===true?{failed:true}:{}),
          ...(typeof o.branchId==='string'&&/^[A-Za-z0-9._:-]{1,128}$/.test(o.branchId)?{branchId:o.branchId}:{}),
          ...(o.revision&&isStorageHash(o.revision)?{revision:o.revision}:{})
        };
      });
      const tokenHash=await tokenHashOf(ctx.deviceToken??null);
      const res=await db(s=>s.ackPointerOps(owner,dev,clean,tokenHash,ctx),ctx);
      if(['DEVICE_REVOKED','DEVICE_UNREGISTERED','DEVICE_UNAUTHORIZED','INVALID_REQUEST'].includes(res?.state))fail(res.state,'Pointer ACK rejected');
      return res;
    },

    'storage.pointer.op.status':async({id,accountId=null},ctx)=>{
      const owner=await resolvePointerOwner(ctx,accountId);
      if(typeof id!=='string'||!uuidPattern.test(id))fail('INVALID_REQUEST','Invalid operation ID');
      const res=await db(s=>s.pointerOpStatus(owner,id,ctx),ctx);
      if(!res)fail('NOT_FOUND','Pointer operation not found');
      return res;
    },

    'storage.pointer.op.cancel':async({id,accountId=null},ctx)=>{
      const owner=await resolvePointerOwner(ctx,accountId);
      if(typeof id!=='string'||!uuidPattern.test(id))fail('INVALID_REQUEST','Invalid operation ID');
      const res=await db(s=>s.pointerOpCancel(owner,id,ctx),ctx);
      if(res?.state==='NOT_FOUND')fail('NOT_FOUND','Pointer operation not found');
      if(res?.state==='NOT_CANCELLABLE')fail('NOT_CANCELLABLE','Completed pointer operation cannot be cancelled');
      return res;
    },

    'storage.retention.purge':async({accountId=null,retentionHours=null},ctx)=>{
      if(ctx.actor&&!(ctx.actor.role==='admin'&&ctx.actor.actorType==='admin')){
        fail('PERMISSION_DENIED','Internal or admin retention operation');
      }
      if(!configured)return {configured:false,purged:0};
      const hours=retentionHours??getPolicy().storageDeletedRetentionHours??defaults.storageDeletedRetentionHours;
      if(!Number.isInteger(hours)||hours<1||hours>720)fail('INVALID_REQUEST','Invalid retentionHours');
      if(accountId!==null){
        if(!uuidPattern.test(accountId))fail('INVALID_REQUEST','Invalid accountId');
        return db(s=>s.purgeExpiredDeleted?s.purgeExpiredDeleted(accountId,hours,100,ctx):{purged:0},ctx);
      }
      const limit=getPolicy().storagePageSize??storageProtocol.defaultPage;
      const purged=await db(s=>s.purgeDue?s.purgeDue(limit,ctx):0,ctx);
      return {purged,retentionHours:hours};
    }
  };

  function mintDeviceToken(){
    const buf=new Uint8Array(32);
    crypto.getRandomValues(buf);
    return btoa(String.fromCharCode(...buf)).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
  }

  async function tokenHashOf(tok){
    return tok?await sha256Hex(new TextEncoder().encode(tok)):null;
  }

  async function resolvePointerOwner(ctx,accountId){
    const a=requireActor(ctx);
    if(a.role==='admin'&&a.actorType==='admin'){
      if(!accountId||!uuidPattern.test(accountId))fail('INVALID_REQUEST','Admin operation requires explicit accountId');
      return accountId;
    }
    if(accountId&&accountId!==a.id)fail('PERMISSION_DENIED','Cross-account pointer access denied');
    const {owner}=await requireAccess(ctx);
    return owner;
  }

  async function handlePointerOp(owner,{opKind,scope,deviceId,path,branchId,revision,plan,confirm,idempotencyKey},ctx){
    const ttl=getPolicy().storagePointerPlanSeconds??defaults.storagePointerPlanSeconds;
    const actor=requireActor(ctx);
    const actorRole=actor.role??actor.type??'user';
    const tokenHash=actorRole==='admin'&&actor.actorType==='admin'?null:await tokenHashOf(ctx.deviceToken??null);
    if(!confirm){
      const planId=plan&&uuidPattern.test(plan)?plan:crypto.randomUUID();
      const preview=await db(s=>s.planPointerOp(owner,{
        id:planId,actorId:actor.id,actorRole,
        scope,deviceId,path,opKind,branchId,revision,idempotencyKey,ttlSeconds:ttl,tokenHash
      },ctx),ctx);
      if(!preview||preview.state!=='preview')fail(preview?.state??'STORAGE_UNAVAILABLE','Pointer preview rejected');
      return preview;
    }
    let targetPlan=plan;
    if(!targetPlan){
      if(scope==='account')fail('CONFIRM_REQUIRED','Account scope confirm requires a preview plan UUID');
      // Convenience for single-step confirmed device selection: plan then commit atomically under CAS.
      const autoPlan=await db(s=>s.planPointerOp(owner,{
        id:crypto.randomUUID(),actorId:actor.id,actorRole,
        scope,deviceId,path,opKind,branchId,revision,idempotencyKey,ttlSeconds:ttl,tokenHash
      },ctx),ctx);
      if(!autoPlan||autoPlan.state!=='preview')fail(autoPlan?.state??'STORAGE_UNAVAILABLE','Pointer plan rejected');
      targetPlan=autoPlan.planId;
    }
    if(typeof targetPlan!=='string'||!uuidPattern.test(targetPlan))fail('INVALID_REQUEST','Invalid pointer plan UUID');
    const commitReq={planId:targetPlan,idempotencyKey,actorId:actor.id,actorRole,scope,opKind,path,deviceId,branchId,revision,tokenHash};
    const committed=await db(s=>s.commitPointerOp(owner,commitReq,ctx),ctx);
    if(!committed||['UNKNOWN_POINTER_PLAN','STALE_POINTER_PLAN','PATH_ERASED','DEVICE_REVOKED','DEVICE_UNREGISTERED','DEVICE_UNAUTHORIZED','PERMISSION_DENIED','OPERATION_CONFLICT','NOT_FOUND','INVALID_BRANCH','INVALID_REVISION'].includes(committed.state)){
      fail(committed?.state??'STORAGE_UNAVAILABLE','Pointer confirmation rejected');
    }
    return committed;
  }

  return {configured,handlers,flushLruBatch};
}
