// Persistent bounded-block & manifest sync with durable outbox, conflict branch
// preservation, offline guards, and erasure ledger cleanup.
// Never infers deletion from a cache miss.
import {openIndexTrans} from '../data/index-trans.mjs';
import {sha256} from '../data/stream.mjs';
import {storagePath,storageProtocol,evaluateFileLcs,convergeLcsState,aggregateSyncState,canonicalVirtualPath} from '../../contracts/public/storage-apis.mjs';
import {runtimePolicyDefaults} from '../../contracts/public/iam-policy.mjs';
import {createCloudStorageClient} from './cloud-storage.mjs';

const fail=code=>Object.assign(Error(code),{code});
const initial=()=>({generation:0,local:null,baseline:null,pending:null,branchId:'main',pointerGeneration:0});
const terminal=new Set(['REVISION_CONFLICT','QUOTA_EXCEEDED','OPERATION_EXPIRED','PATH_ERASED','DEVICE_REVOKED','DEVICE_UNREGISTERED','DEVICE_UNAUTHORIZED','ALREADY_EXISTS']);
const retryable=new Set(['BACKPRESSURE','STORAGE_UNAVAILABLE','SERVICE_UNAVAILABLE','TIMEOUT','OUTCOME_UNKNOWN','OPERATION_PENDING']);

function isRetryableError(err){
  if(!err?.code)return true; // Network/lost response failures are retryable.
  if(terminal.has(err.code)||err.code==='PERMISSION_DENIED'||err.code==='INVALID_REQUEST'||err.code==='INVALID_BLOCK'){
    return false;
  }
  return retryable.has(err.code)||err.name==='TypeError';
}

function backoffDelay(attempt,baseMs){
  const exp=Math.min(30000,baseMs*(2**Math.min(attempt,6)));
  const jitter=Math.floor(Math.random()*Math.max(100,baseMs));
  return exp+jitter;
}

export async function createBlockSync(identityId,{
  openTrans=openIndexTrans,
  fetcher,
  policy=()=>runtimePolicyDefaults,
  deviceId=null,
  deviceToken=null,
  onEvent=()=>{}
}={}){
  if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(identityId)){
    throw fail('INVALID_IDENTITY');
  }
  const it=await openTrans(identityId);
  const cloud=createCloudStorageClient({identityId,fetcher,deviceId,deviceToken});
  const pathOf=path=>{
    const p=storagePath(path,{allowTimestamp:true});
    const canonical=canonicalVirtualPath(path,{prefix:'virtual path/',allowTimestamp:true});
    if(canonical!=='virtual path/'+p)throw fail('INVALID_PATH');
    return canonical;
  };
  const get=async path=>(await it.syncGet(pathOf(path)))??initial();
  const put=(path,row,next)=>it.syncCAS(pathOf(path),row.generation,{...row,...next});
  const derive=(r,head,known=true)=>evaluateFileLcs({
    branchId:r.branchId??'main',
    baseKnown:r.baseline!==null,
    baseLocalHead:r.baseline?.local??null,
    baseCloudHead:r.baseline?.cloud??null,
    localHead:r.local?.hash??null,
    cloudHead:head?.revision??null,
    localKnown:r.local!==null,
    loaded:r.local!==null,
    cloudKnown:known,
    online:globalThis.navigator?.onLine!==false,
    tombstone:Boolean(head?.tombstone),
    confirmedAbsent:known&&head===null&&r.local===null,
    pending:Boolean(r.pending)||(r.local!==null&&r.baseline===null),
    sameCanonical:Boolean(head&&r.local&&head.hash===r.local.hash)
  });

  async function observe(path,{branchId=null,signal}={}){
    const canonical=pathOf(path);
    const r=await get(canonical);
    const branch=branchId??r.branchId??'main';
    const {head,erased}=await cloud.head(canonical,{branchId:branch!=='main'?branch:null,deviceId,signal});
    const raw=erased?evaluateFileLcs({branchId:branch,erasedFence:true}):derive(r,head);
    const converged=convergeLcsState(raw);
    return {head,erased:Boolean(erased),...raw,convergedCode:converged.code,pending:Boolean(r.pending)};
  }

  async function observeManifest(paths,{signal}={}){
    const childStates=[];
    for(const p of paths){
      signal?.throwIfAborted();
      childStates.push(await observe(p,{signal}));
    }
    return {...aggregateSyncState(childStates),children:childStates};
  }

  async function write(path,bytes,{branchId=null,signal}={}){
    if(!(bytes instanceof Uint8Array)||!bytes.length||bytes.length>storageProtocol.blockBytes){
      throw fail('INVALID_BLOCK');
    }
    const copy=bytes.slice();
    const hash=await sha256(copy);
    for(let i=0;i<4;i++){
      signal?.throwIfAborted();
      const r=await get(path);
      if(r.local?.hash===hash&&(!branchId||r.branchId===branchId))return {hash,unchanged:true};
      try{
        await put(path,r,{local:{hash,bytes:copy},...(branchId?{branchId}:{})});
        return {hash};
      }catch(e){
        if(e.code!=='REVISION_CONFLICT'||i===3)throw e;
      }
    }
  }

  async function settle(path,op,revision,branchId){
    for(let i=0;i<4;i++){
      const r=await get(path);
      if(r.pending?.id!==op.id)return;
      try{
        await put(path,r,{branchId:branchId??r.branchId??'main',baseline:{local:op.hash,cloud:revision},pending:null});
        return;
      }catch(e){
        if(e.code!=='REVISION_CONFLICT'||i===3)throw e;
      }
    }
  }

  async function clear(path,op){
    for(let i=0;i<4;i++){
      const r=await get(path);
      if(r.pending?.id!==op.id)return;
      try{
        await put(path,r,{pending:null});
        return;
      }catch(e){
        if(e.code!=='REVISION_CONFLICT'||i===3)throw e;
      }
    }
  }

  async function setBranchBaseline(path,{branchId='main',bytes=null,cloudRevision=null,signal}={}){
    const canonical=pathOf(path);
    let local=null,hash=null;
    if(bytes!==null){
      if(!(bytes instanceof Uint8Array)||!bytes.length||bytes.length>storageProtocol.blockBytes){
        throw fail('INVALID_BLOCK');
      }
      const copy=bytes.slice();
      hash=await sha256(copy);
      local={hash,bytes:copy};
    }
    const baseline=local?{local:hash,cloud:cloudRevision}:(cloudRevision?{local:null,cloud:cloudRevision}:null);
    for(let i=0;i<4;i++){
      signal?.throwIfAborted();
      const r=await get(canonical);
      try{
        await put(canonical,r,{branchId:branchId??'main',local,baseline,pending:null});
        return {hash,branchId:branchId??'main',cloudRevision};
      }catch(e){
        if(e.code!=='REVISION_CONFLICT'||i===3)throw e;
      }
    }
  }

  async function push(path,{signal,recordOrder=null,branchId=null,tombstone=false,contentHash=null,dependencyRefs=null,crudOp=null,expectedOverride=undefined}={}){
    const canonical=pathOf(path);
    let r=await get(canonical);
    signal?.throwIfAborted();
    let op=r.pending;
    if(!op){
      if(!r.local)throw fail('LOCAL_BLOCK_NOT_LOADED');
      const targetBranch=branchId??r.branchId??'main';
      const {head}=await cloud.head(canonical,{branchId:targetBranch!=='main'?targetBranch:null,deviceId,signal});
      const sameDedup=head&&(head.branchId??'main')===targetBranch&&(
        head.hash===r.local.hash||
        (tombstone&&Boolean(head.tombstone))||
        (contentHash&&!tombstone&&!head.tombstone&&head.contentHash===contentHash)
      );
      // PRD-13 / LCS 111: identical canonical content or duplicate tombstone deduplicates without branching!
      if(sameDedup){
        await put(canonical,r,{branchId:targetBranch,baseline:{local:r.local.hash,cloud:head.revision},pending:null});
        return {state:'committed',revision:head.revision,branchId:targetBranch,deduplicated:true,code:'001'};
      }
      const isNewSecondaryBranch=targetBranch!=='main'&&head===null;
      let expected;
      if(isNewSecondaryBranch){
        expected=expectedOverride!==undefined?expectedOverride:(r.baseline?.cloud??null);
      }else{
        if(r.baseline===null&&head!==null||r.baseline!==null&&(head?.revision??null)!==r.baseline.cloud){
          throw fail('REVISION_CONFLICT');
        }
        if(r.baseline?.local===r.local.hash&&(r.branchId??'main')===targetBranch)return {unchanged:true,code:'001'};
        expected=head?.revision??null;
      }
      op={id:crypto.randomUUID(),hash:r.local.hash,bytes:r.local.bytes,expected,recordOrder,branchId:targetBranch,tombstone:Boolean(tombstone),contentHash,dependencyRefs,crudOp};
      signal?.throwIfAborted();
      await put(canonical,r,{pending:op,branchId:targetBranch});
    }
    if(await sha256(op.bytes)!==op.hash)throw fail('CORRUPT_LOCAL_BLOCK');
    const targetBranch=op.branchId??'main';
    const expectedRevision=await sha256(JSON.stringify([storagePath(canonical),op.id,op.expected,op.hash,op.bytes.length]));
    try{
      const result=await cloud.commit(canonical,op.bytes,{
        expected:op.expected,id:op.id,recordOrder:op.recordOrder??null,
        branchId:targetBranch!=='main'?targetBranch:null,deviceId:deviceId||null,
        tombstone:Boolean(op.tombstone),contentHash:op.contentHash??null,
        dependencyRefs:op.dependencyRefs??null,crudOp:op.crudOp??null,signal
      });
      if(result.state!=='committed'||result.revision!==expectedRevision)throw fail('INVALID_COMMIT_ACK');
      await settle(canonical,op,result.revision,result.branchId??targetBranch);
      const latest=await get(canonical);
      return {...result,superseded:latest.local?.hash!==op.hash};
    }catch(e){
      if(terminal.has(e.code))await clear(canonical,op);
      throw e;
    }
  }

  async function pull(path,{branchId=null,revision=null,signal}={}){
    const canonical=pathOf(path);
    const r=await get(canonical);
    const targetBranch=branchId??r.branchId??'main';
    if(r.pending||r.local&&r.local.hash!==r.baseline?.local)throw fail('UNSYNCED_LOCAL_BLOCK');
    if(globalThis.navigator?.onLine===false&&!r.local)throw fail('OFFLINE_UNCACHED');
    if(revision){
      if(r.local&&r.baseline?.cloud===revision&&(r.branchId??'main')===targetBranch)return {found:true,unchanged:true,code:'001'};
      const bytes=await cloud.read(canonical,{revision,branchId:targetBranch!=='main'?targetBranch:null,signal});
      const hash=await sha256(bytes);
      await put(canonical,r,{branchId:targetBranch,local:{hash,bytes},baseline:{local:hash,cloud:revision},pending:null});
      return {found:true,bytes:bytes.length,revision,branchId:targetBranch,code:'001'};
    }
    const {head}=await cloud.head(canonical,{branchId:targetBranch!=='main'?targetBranch:null,deviceId,signal});
    if(!head){
      if(r.baseline?.cloud)throw fail('REVISION_CONFLICT');
      return {found:false};
    }
    // Revisit of verified 001 VP issues zero payload GETs (PRD-26 / T32).
    if(r.local&&r.baseline?.cloud===head.revision&&(r.branchId??'main')===targetBranch)return {found:true,unchanged:true,code:'001'};
    const bytes=await cloud.read(canonical,{revision:head.revision,branchId:targetBranch!=='main'?targetBranch:null,signal});
    const hash=await sha256(bytes);
    if(hash!==head.hash||bytes.length!==head.size)throw fail('CORRUPT_BLOCK');
    signal?.throwIfAborted();
    await put(canonical,r,{branchId:head.branchId??targetBranch,local:{hash,bytes},baseline:{local:hash,cloud:head.revision},pending:null});
    return {found:true,bytes:bytes.length,revision:head.revision,branchId:head.branchId??targetBranch,code:'001'};
  }

  // Preserves both local edits and conflicting remote revision (never silent LWW).
  async function preserveConflict(path,{branchId=null,signal}={}){
    const r=await get(path);
    const branch=branchId&&branchId!=='main'?branchId:null;
    const {head}=await cloud.head(path,{branchId:branch,deviceId,signal});
    if(!head)return {conflict:false,reason:'NO_REMOTE_HEAD'};
    const conflictPath=path+'.conflict-'+head.revision.slice(0,8);
    if((await get(conflictPath)).local?.hash===head.hash)return {conflict:true,conflictPath,remoteRevision:head.revision,localPreserved:true};
    const remoteBytes=await cloud.read(path,{revision:head.revision,branchId:branch,signal});
    const remoteHash=await sha256(remoteBytes);
    if(remoteHash!==head.hash)throw fail('CORRUPT_BLOCK');
    await write(conflictPath,remoteBytes,{signal});
    onEvent('storage.conflict.preserved',{outcome:'ok',durationMs:0});
    return {conflict:true,conflictPath,remoteRevision:head.revision,localPreserved:true};
  }

  // Durable outbox queue backed by IndexedDB metadata store ('outbox:<id>').
  async function enqueue(path,kind='push',{signal}={}){
    signal?.throwIfAborted();
    pathOf(path);
    if(!it.outboxPut)throw fail('OUTBOX_UNAVAILABLE');
    const id=crypto.randomUUID();
    const entry={
      id,
      path,
      kind,
      attempts:0,
      nextRunAt:Date.now(),
      state:'queued',
      lastError:null,
      createdAt:Date.now()
    };
    await it.outboxPut(entry);
    return entry;
  }

  async function listOutbox({signal}={}){
    if(!it.outboxList)return [];
    return it.outboxList({signal});
  }

  async function eraseLedger(paths,{signal}={}){
    if(!it.syncDelete)return {removed:0};
    let removed=0;
    const targets=paths.map(p=>p.startsWith('virtual path/')?p:'virtual path/'+p);
    const matches=p=>targets.some(t=>t.endsWith('/')?p.startsWith(t):p===t);
    if(it.syncList){
      for(const target of targets){
        if(!target.endsWith('/')){if(await it.syncGet(target)){await it.syncDelete(target);removed++;}continue;}
        for(;;){
          const rows=await it.syncList({prefix:target,limit:200,signal});
          if(!rows.length)break;
          for(const row of rows){if(matches(row.path)){await it.syncDelete(row.path);removed++;}}
          if(rows.length<200)break;
        }
      }
    }
    if(it.outboxList&&it.outboxDelete){
      const items=await it.outboxList({signal});
      for(const item of items){
        if(item.kind!=='record'&&matches(item.path))await it.outboxDelete(item.id);
      }
    }
    return {removed};
  }

  async function reconcileErasures({signal}={}){
    if(!deviceId)return {pendingPaths:[]};
    const ack=await cloud.ackDelete(deviceId,[],{signal});
    const pending=ack?.pendingPaths??[];
    if(!pending.length)return {pendingPaths:[]};
    await eraseLedger(pending,{signal});
    return {pendingPaths:pending,acknowledged:false};
  }

  async function resumeOutbox({signal,onProgress,concurrency,now=Date.now,wait=ms=>new Promise(r=>setTimeout(r,ms))}={}){
    const start=Date.now();
    await reconcileErasures({signal});
    const items=(await listOutbox({signal})).filter(e=>e.kind!=='record').sort((a,b)=>a.createdAt-b.createdAt);
    const cfg={...runtimePolicyDefaults,...policy()};
    const maxRetries=cfg.storageOutboxMaxRetries;
    const baseMs=cfg.storageOutboxBaseMs;
    const width=Math.max(1,Math.min(cfg.storageConcurrency,concurrency??cfg.storageConcurrency));
    let done=0,succeeded=0,failed=0,paused=0,conflicts=0;

    async function processEntry(entry){
      if(entry.state==='terminal'||entry.attempts>=maxRetries){
        paused++;return;
      }
      if(entry.nextRunAt>now()){
        paused++;return;
      }
      try{
        if(entry.kind==='push'){
          await push(entry.path,{signal});
        }else if(entry.kind==='pull'){
          await pull(entry.path,{signal});
        }
        await it.outboxDelete?.(entry.id);
        succeeded++;
      }catch(e){
        if(e.code==='PATH_ERASED'){
          await eraseLedger([entry.path],{signal});
          // Local workspace erasure must be verified by the storage coordinator before ACK.
          await it.outboxDelete?.(entry.id);
          return;
        }
        if(e.code==='REVISION_CONFLICT'){
          conflicts++;
          await it.outboxPut?.({...entry,attempts:entry.attempts+1,state:'conflict',lastError:e.code});
          return;
        }
        if(e.code==='QUOTA_EXCEEDED'){
          paused++;
          await it.outboxPut?.({...entry,attempts:entry.attempts+1,state:'paused',lastError:e.code});
          return;
        }
        const attempts=entry.attempts+1;
        if(!isRetryableError(e)||attempts>=maxRetries){
          failed++;
          await it.outboxPut?.({...entry,attempts,state:'terminal',lastError:e.code??'NETWORK_ERROR'});
          return;
        }
        const delay=Math.max(backoffDelay(attempts,baseMs),e.retryAfterMs??0);
        await it.outboxPut?.({...entry,attempts,state:'retry',nextRunAt:now()+delay,lastError:e.code??'NETWORK_ERROR'});
        if(wait&&delay<=50&&!signal?.aborted)await wait(delay);
        paused++;
      }finally{
        done++;
        onProgress?.(done,items.length);
      }
    }

    for(let i=0;i<items.length;i+=width){
      signal?.throwIfAborted();
      await Promise.all(items.slice(i,i+width).map(processEntry));
    }
    onEvent('storage.outbox.flush',{outcome:failed?'failed':'ok',durationMs:Date.now()-start});
    return {total:items.length,succeeded,failed,paused,conflicts};
  }

  const tracked=(name,fn)=>async(...args)=>{
    const start=Date.now();let outcome='ok';
    try{return await fn(...args);}
    catch(e){outcome=e.code??'failed';throw e;}
    finally{try{onEvent('storage.sync.'+name,{outcome,durationMs:Date.now()-start});}catch{}}
  };

  return {
    setDeviceToken:tok=>cloud.setDeviceToken?.(deviceId,tok),
    setBranchBaseline,
    write:tracked('write',write),
    push:tracked('push',push),
    pull:tracked('pull',pull),
    observe:tracked('observe',observe),
    observeManifest,
    preserveConflict,
    enqueue,
    listOutbox,
    resumeOutbox,
    eraseLedger,
    reconcileErasures,
    local:async path=>(await get(path)).local?.bytes??null,
    offlineState:async path=>derive(await get(path),null,false),
    close:()=>it.close()
  };
}
