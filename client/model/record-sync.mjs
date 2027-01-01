// Bridges the canonical IndexedDB record journal to the existing block sync
// protocol. Immutable attachment chunks are transferred independently; a record
// head is published only after every dependency is present.
// Evolved in-place for PRD-01..40: file-level DAG conflict branches, sparse
// Device Pointers, Account pointer intent reconciliation, and bounded parallel VP sync.
import {createBlockSync} from './block-sync.mjs';
import {createCloudStorageClient} from './cloud-storage.mjs';
import {prepareValue,decodeValue} from '../data/version.mjs';
import {sha256} from '../data/stream.mjs';
import {storageProtocol,crudOps,validateCrudPrecondition,evaluateCrudMatrix} from '../../contracts/public/storage-apis.mjs';
import {runtimePolicyDefaults} from '../../contracts/public/iam-policy.mjs';

const fail=code=>Object.assign(Error(code),{code});
const encode=v=>new TextEncoder().encode(JSON.stringify(v));
const decode=b=>JSON.parse(new TextDecoder().decode(b));

export async function buildRecordDescriptor(key,entry,row,order,{signal,storeChunks}){
  let descriptor={version:1,deleted:row.value===null};
  if(row.value!==null){
    const prepared=await prepareValue(row.value,{signal});
    if(prepared.hash!==entry.hash)throw fail('CORRUPT_VALUE');
    const data=encode(prepared.data);
    descriptor={version:1,recordHash:prepared.hash,data:prepared.data,blobs:[]};
    if(data.length>storageProtocol.blockBytes/2){
      delete descriptor.data;
      descriptor.parts=await storeChunks(entry.path,new Blob([data]),prepared.hash);
    }
    for(const [hash,blob] of prepared.blobs)descriptor.blobs.push({hash,parts:await storeChunks(entry.path,blob,hash)});
    const chronology=row.value.timestamp??row.value.persistOrder;
    if(key.includes('/messages/')&&Number.isSafeInteger(chronology))order=chronology;
  }
  const bytes=encode(descriptor);
  if(bytes.length>storageProtocol.blockBytes)throw fail('INVALID_BLOCK');
  return {descriptor,bytes,blockHash:await sha256(bytes),order};
}

export function storageDeviceId(owner=null){
  try{
    const key=owner?'cc.storage.device.'+owner:'cc.storage.device';
    const old=localStorage.getItem(key);
    if(old)return old;
    const id=crypto.randomUUID();
    localStorage.setItem(key,id);
    return id;
  }catch{return null;}
}

// Persist a client-generated credential before registering. A lost response
// can then replay the same device/token without locking the device out.
// The existing authenticated device cookie may recover a prior PR52 binding.
export async function registerStorageDevice(owner,local,cloud,deviceId,{signal,initialToken=null}={}){
  if(!deviceId)throw fail('DEVICE_UNAUTHORIZED');
  const run=async()=>{
    signal?.throwIfAborted();
    const saved=await local.deviceIdentityGet?.();
    const current=saved?.deviceId===deviceId?saved:null;
    if(current?.revoked)throw fail('DEVICE_REVOKED');
    const existing=current?.deviceToken??initialToken??cloud.getDeviceToken?.(deviceId);
    let token=existing??btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
    if(!existing)await local.deviceIdentityPut?.({deviceId,deviceToken:token,registeredSeq:current?.registeredSeq??0,revoked:false,pendingRegistration:true});
    let result;
    try{result=await cloud.registerDevice(deviceId,{deviceToken:token,signal});}
    catch(e){
      if(e.code!=='DEVICE_UNAUTHORIZED'||existing&&!current?.pendingRegistration)throw e;
      // Only the server-validated cookie can recover a previously registered ID.
      result=await cloud.registerDevice(deviceId,{cookieOnly:true,signal});
    }
    if(result?.state!=='active')throw fail(result?.state??'INVALID_DEVICE_ACK');
    token=result?.deviceToken??token;
    if(typeof token!=='string'||!token)throw fail('DEVICE_UNAUTHORIZED');
    cloud.setDeviceToken?.(deviceId,token);
    await local.deviceIdentityPut?.({deviceId,deviceToken:token,registeredSeq:result?.registeredSeq??0,revoked:false});
    return token;
  };
  return globalThis.navigator?.locks?navigator.locks.request('cc-device-registration:'+owner+':'+deviceId,{signal},run):run();
}

export async function createRecordSync(owner,local,{
  policy=()=>runtimePolicyDefaults,
  onEvent=()=>{},
  onSyncStatus=()=>{},
  fetcher,
  openTrans,
  deviceId=storageDeviceId(owner),
  deviceToken=null
}={}){
  const cloud=createCloudStorageClient({identityId:owner,fetcher,deviceId,deviceToken});
  const sync=await createBlockSync(owner,{policy,onEvent,fetcher,openTrans,deviceId,deviceToken});
  const controller=new AbortController(),signal=controller.signal;
  let active=null,timer=null,closed=false,delay=0,quotaPaused=false,reconciling=null,failures=0,blockedUntil=0;
  let deviceRegistered=false,deviceRevoked=false,deviceError='DEVICE_UNAUTHORIZED',currentDeviceToken=deviceToken,registration=null;
  const roomCursors=new Map();
  const activeVPs=new Set();

  function bindToken(tok){
    if(!tok)return;
    currentDeviceToken=tok;
    cloud.setDeviceToken?.(deviceId,tok);
    sync.setDeviceToken?.(tok);
  }

  function schedule(ms=0){
    if(closed||timer||active||deviceRevoked)return;
    timer=setTimeout(()=>{timer=null;void flush().catch(()=>{});},Math.max(ms,blockedUntil-Date.now(),0));
  }

  async function ensureDevice(){
    if(deviceRevoked)return false;
    if(!deviceId||deviceRegistered)return true;
    if(registration)return registration;
    registration=(async()=>{
      try{
        const token=await registerStorageDevice(owner,local,cloud,deviceId,{signal,initialToken:currentDeviceToken});
        bindToken(token);deviceRegistered=true;return true;
      }catch(e){
        if(e.code==='DEVICE_REVOKED'||e.code==='DEVICE_UNAUTHORIZED'){
          deviceRevoked=true;deviceError=e.code;
          if(e.code==='DEVICE_REVOKED')await local.deviceIdentityPut?.({deviceId,deviceToken:currentDeviceToken??null,revoked:true});
          onSyncStatus({state:'paused',code:e.code});
          return false;
        }
        // Do not proceed to ACK, pointer access, or writes after an uncertain
        // registration. The durable registration will be retried on recovery.
        throw e;
      }
    })().finally(()=>{registration=null;});
    return registration;
  }

  async function storeChunks(path,blob,hash){
    const entries=[];
    for(let i=0,offset=0;offset<blob.size;i++,offset+=storageProtocol.blockBytes){
      signal.throwIfAborted();
      const bytes=new Uint8Array(await blob.slice(offset,offset+storageProtocol.blockBytes).arrayBuffer());
      const sum=await sha256(bytes),part=path+'/.parts/'+hash+'/'+i;
      const {head}=await cloud.head(part,{deviceId:deviceId||null,signal});
      if(head&&head.hash!==sum)throw fail('CORRUPT_BLOCK');
      if(!head){await sync.write(part,bytes,{signal});await sync.push(part,{signal});}
      await sync.eraseLedger([part],{signal});
      entries.push({path:part,hash:sum,size:bytes.length});
    }
    return entries;
  }

  async function settleDedup(key,entry,path,targetBranch,head,ptr,pointerGen){
    const remoteBytes=await cloud.read(path,{revision:head.revision,branchId:targetBranch!=='main'?targetBranch:null,signal});
    await sync.setBranchBaseline?.(path,{branchId:head.branchId??targetBranch,bytes:remoteBytes,cloudRevision:head.revision,signal});
    if(local.settleSyncedRecord){
      await local.settleSyncedRecord(key,entry,{
        deviceId,branchId:head.branchId??targetBranch,
        cloudRevision:head.revision,cloudGeneration:pointerGen??ptr?.cloudGeneration??0,signal
      });
    }else{
      if(local.setFilePointer){
        await local.setFilePointer(key,{deviceId,branchId:head.branchId??targetBranch,baselineRevision:ptr?.headRevision??head.revision,cloudRevision:head.revision,cloudGeneration:pointerGen??ptr?.cloudGeneration??0});
      }
      await local.acknowledgeRecord(entry);
    }
    onEvent('storage.sync.dedup',{outcome:'ok',durationMs:0});
  }

  function buildDescriptorAndBytes(key,entry,row,order){
    return buildRecordDescriptor(key,entry,row,order,{signal,storeChunks});
  }

  function isSameCanonical(head,isTombstone,contentHash,blockHash=null){
    if(!head)return false;
    if(isTombstone)return Boolean(head.tombstone);
    return !head.tombstone&&Boolean((contentHash&&head.contentHash===contentHash)||(blockHash&&head.hash===blockHash));
  }

  async function forkAndCommit(key,entry,branchId,conflictHead,bytes,blockHash,order,isTombstone,contentHash,ptr,origErr){
    await preserveRemoteRecord(key,entry.path,branchId);
    const devTag=(deviceId??'local').replace(/[^A-Za-z0-9_-]/g,'').slice(0,12)||'local';
    const forkBranchId='branch-'+devTag+'-'+blockHash.slice(0,12);
    const forkParent=ptr?.cloudRevision??null;
    const forkCrudOp=isTombstone?crudOps.DELETE:(forkParent?crudOps.WRITE:crudOps.CREATE);
    await sync.write(entry.path,bytes,{branchId:forkBranchId,signal});
    let res;
    try{
      res=await sync.push(entry.path,{
        signal,recordOrder:order,branchId:forkBranchId,tombstone:isTombstone,
        contentHash,crudOp:forkCrudOp,expectedOverride:forkParent
      });
    }catch(e){
      if(['INVALID_BRANCH','NOT_FOUND','CAPABILITY_UNAVAILABLE'].includes(e.code))throw origErr??fail('REVISION_CONFLICT');
      throw e;
    }
    if(res.superseded)throw fail('OUTCOME_UNKNOWN');
    await sync.setBranchBaseline?.(entry.path,{branchId:forkBranchId,bytes,cloudRevision:res.revision,signal});
    if(local.settleSyncedRecord){
      await local.settleSyncedRecord(key,entry,{
        deviceId,branchId:forkBranchId,cloudRevision:res.revision,
        cloudGeneration:res.pointerGeneration??ptr?.cloudGeneration??0,
        createLocalBranch:true,signal
      });
    }else{
      if(local.setFilePointer){
        await local.setFilePointer(key,{deviceId,branchId:forkBranchId,baselineRevision:ptr?.headRevision??res.revision,cloudRevision:res.revision,cloudGeneration:res.pointerGeneration??ptr?.cloudGeneration??0});
      }
      await local.acknowledgeRecord(entry);
    }
    onEvent('storage.branch.created',{outcome:'ok',durationMs:0});
  }

  async function publish(entry){
    const key=entry.path.slice(13),row=await local.readRecord(key);
    if(row.hash!==entry.hash)return; // superseded by a newer atomic journal entry
    if(!await ensureDevice())throw fail(deviceError);
    const ptr=local.filePointer?await local.filePointer(key):null;
    const branchId=ptr?.branchId??'main';
    const isTombstone=row.value===null;
    const contentHash=row.hash??null;
    const observed=await sync.observe(entry.path,{branchId,signal});
    if(observed.erased)throw fail('PATH_ERASED');
    const initialExists=Boolean(observed.head&&!observed.head.tombstone);
    const crudOp=isTombstone?crudOps.DELETE:(observed.head?crudOps.WRITE:crudOps.CREATE);
    const pre=validateCrudPrecondition({op:crudOp,exists:initialExists,erasedFence:observed.erased,idempotentMatch:isSameCanonical(observed.head,isTombstone,contentHash)});
    // Deleting an already-absent path is a clean no-op convergence.
    if(!pre.ok&&isTombstone&&!observed.head){
      if(local.settleSyncedRecord){
        await local.settleSyncedRecord(key,entry,{deviceId,branchId,cloudRevision:null,cloudGeneration:ptr?.cloudGeneration??0,signal});
      }else{
        await local.acknowledgeRecord(entry);
      }
      onEvent('storage.sync.dedup',{outcome:'ok',durationMs:0});
      return;
    }
    let order=isTombstone&&key.includes('/messages/')?(observed.head?.recordOrder??null):null;
    const prepared=await buildDescriptorAndBytes(key,entry,row,order);
    const {bytes,blockHash}=prepared;order=prepared.order;
    const sameContent=isSameCanonical(observed.head,isTombstone,contentHash,blockHash);
    // PRD-13 / LCS 111->001: identical concurrent write or duplicate tombstone deduplicates without branching.
    if(!observed.pending&&sameContent&&observed.head){
      await settleDedup(key,entry,entry.path,branchId,observed.head,ptr,observed.pointer?.generation);
      return;
    }
    const divergentLedger=!observed.pending&&(observed.code==='010'||observed.code==='110'||(observed.code==='000'&&observed.head));
    // A force/account-pointer commit can update the canonical record pointer
    // before its optional byte-cache ledger. If the server still has that
    // exact revision, rebase the ledger without downloading old payloads.
    const pointerMatches=Boolean(ptr?.cloudRevision&&observed.head?.revision===ptr.cloudRevision&&
      (observed.head.branchId??'main')===branchId);
    if(divergentLedger&&pointerMatches&&sync.setBranchBaseline){
      await sync.setBranchBaseline(entry.path,{branchId,cloudRevision:ptr.cloudRevision,signal});
    }
    const divergent=divergentLedger&&!pointerMatches;
    if(divergent&&observed.head){
      let baseExists,localOp,remoteOp,explicitRestore=false;
      if(ptr?.cloudRevision){
        baseExists=true;
        localOp=isTombstone?crudOps.DELETE:crudOps.WRITE;
        remoteOp=observed.head.tombstone?crudOps.DELETE:crudOps.WRITE;
        explicitRestore=!isTombstone&&Boolean(observed.head.tombstone);
      }else if(observed.head.tombstone){
        baseExists=true;
        localOp=isTombstone?crudOps.DELETE:crudOps.CREATE;
        remoteOp=crudOps.DELETE;
        explicitRestore=!isTombstone;
      }else{
        baseExists=isTombstone;
        localOp=isTombstone?crudOps.DELETE:crudOps.CREATE;
        remoteOp=isTombstone?crudOps.WRITE:crudOps.CREATE;
      }
      const matrix=evaluateCrudMatrix({
        initialExists:baseExists,opA:localOp,opB:remoteOp,sameVP:true,sameContent,
        sameTombstone:isTombstone&&Boolean(observed.head.tombstone),
        explicitRestore
      });
      if(matrix.branchCreated){
        await forkAndCommit(key,entry,branchId,observed.head,bytes,blockHash,order,isTombstone,contentHash,ptr,fail('REVISION_CONFLICT'));
        return;
      }
      await settleDedup(key,entry,entry.path,branchId,observed.head,ptr,observed.pointer?.generation);
      return;
    }
    await sync.write(entry.path,bytes,{branchId,signal});
    try{
      const result=await sync.push(entry.path,{
        signal,recordOrder:order,branchId,tombstone:isTombstone,
        contentHash,crudOp
      });
      if(result.superseded)throw fail('OUTCOME_UNKNOWN');
      if(local.settleSyncedRecord&&result.revision){
        await local.settleSyncedRecord(key,entry,{
          deviceId,branchId:result.branchId??branchId,
          cloudRevision:result.revision,
          cloudGeneration:result.pointerGeneration??ptr?.cloudGeneration??0,signal
        });
      }else{
        if(local.setFilePointer&&result.revision){
          await local.setFilePointer(key,{
            deviceId,branchId:result.branchId??branchId,
            baselineRevision:ptr?.headRevision??result.revision,
            cloudRevision:result.revision,
            cloudGeneration:result.pointerGeneration??ptr?.cloudGeneration??0
          });
        }
        await local.acknowledgeRecord(entry);
      }
    }catch(e){
      if(e.code==='REVISION_CONFLICT'||e.code==='ALREADY_EXISTS'){
        const {head:latest,pointer:latestPtr}=await cloud.head(entry.path,{branchId:branchId!=='main'?branchId:null,deviceId,signal});
        if(isSameCanonical(latest,isTombstone,contentHash,blockHash)){
          await settleDedup(key,entry,entry.path,branchId,latest,ptr,latestPtr?.generation);
          return;
        }
        if(latest){
          await forkAndCommit(key,entry,branchId,latest,bytes,blockHash,order,isTombstone,contentHash,ptr,e);
          return;
        }
      }
      throw e;
    }
  }

  async function reconcilePointerIntents(){
    if(!deviceId||deviceRevoked||typeof cloud.ackPointerOps!=='function')return;
    let res;
    try{res=await cloud.ackPointerOps(deviceId,[],{signal});}
    catch(e){
      if(e.code==='DEVICE_REVOKED'||e.code==='DEVICE_UNAUTHORIZED'){deviceRevoked=true;onSyncStatus({state:'paused',code:e.code});}
      return;
    }
    const ops=res?.pendingOps??[];
    if(!ops.length)return;
    const acks=[];
    for(const op of ops){
      signal.throwIfAborted();
      try{
        const ptr=local.filePointer?await local.filePointer(op.path):null;
        // Sparse rule (PRD-28/31): never pre-download unvisited VPs.
        if(!ptr){
          acks.push({opId:op.opId,applied:false});
          continue;
        }
        const targetBranch=op.branchId??'main';
        const targetRev=op.revision??null;
        // Idempotency after crash-before-ACK: already applied locally -> re-ACK without re-mutating.
        if((ptr.accountIntentGeneration??0)>=op.intentGeneration){
          acks.push({opId:op.opId,applied:true,branchId:targetBranch,revision:targetRev});
          continue;
        }
        // Compare authoritative cloudGeneration (never localSeq!) against Account intentGeneration (P0-03).
        const curCloudGen=ptr.cloudGeneration??ptr.generation??0;
        if(curCloudGen>=op.intentGeneration){
          acks.push({opId:op.opId,applied:false});
          continue;
        }
        let remoteBytes=null;
        if(targetRev&&local.preserveFileConflict){
          const dagInfo=local.fileBranches?await local.fileBranches(op.path,{includeArchived:true,signal}):null;
          if(!dagInfo?.branches?.some(b=>b.branchId===targetBranch&&b.headRevision===targetRev)){
            remoteBytes=await cloud.read('virtual path/'+op.path,{revision:targetRev,branchId:targetBranch!=='main'?targetBranch:null,signal});
            const descriptor=decode(remoteBytes);
            const value=await decodeDescriptor('virtual path/'+op.path,descriptor);
            await local.preserveFileConflict(op.path,{
              revisionId:targetRev,branchId:targetBranch,contentHash:descriptor.recordHash??null,
              tombstone:Boolean(descriptor.deleted),value
            },{signal});
          }
        }
        if(local.selectFileBranch){
          // Always preserve offline uncommitted edits before switching pointer (PRD-32 / T30).
          await local.selectFileBranch(op.path,targetBranch,{
            confirm:true,deviceId,cloudGeneration:op.intentGeneration,cloudRevision:targetRev,
            targetRevision:targetRev,syncBranchHead:Boolean(targetRev),
            accountIntentGeneration:op.intentGeneration,preserveUncommitted:true,pinned:false,clearOutbox:true,signal
          });
        }
        await sync.setBranchBaseline?.('virtual path/'+op.path,{branchId:targetBranch,bytes:remoteBytes,cloudRevision:targetRev,signal});
        acks.push({opId:op.opId,applied:true,branchId:targetBranch,revision:targetRev});
        onEvent('storage.pointer.ack',{outcome:'ok',durationMs:0});
      }catch(e){
        acks.push({opId:op.opId,applied:false,failed:true});
      }
    }
    if(acks.length)await cloud.ackPointerOps(deviceId,acks,{signal}).catch(()=>{});
  }

  async function reconcile(){
    if(!deviceId)return;
    if(reconciling)return reconciling;
    reconciling=(async()=>{
      if(!await ensureDevice())return;
      const {pendingPaths}=await cloud.ackDelete(deviceId,[],{signal});
      if(pendingPaths?.length){
        for(let i=0;i<pendingPaths.length;i+=storageProtocol.maxBulkPaths){
          const batch=pendingPaths.slice(i,i+storageProtocol.maxBulkPaths);
          await local.permanentErase(batch,{signal});
          await sync.eraseLedger(batch,{signal});
          await cloud.ackDelete(deviceId,batch,{signal});
        }
      }
      await reconcilePointerIntents();
    })().finally(()=>{reconciling=null;});
    return reconciling;
  }

  async function drainEntry(entry,manual,cfg,state){
    signal.throwIfAborted();
    try{
      await publish(entry);
      state.done++;
      onSyncStatus({state:'running',done:state.done,total:state.total});
      return true;
    }catch(e){
      if(e.code==='DEVICE_REVOKED'||e.code==='DEVICE_UNAUTHORIZED'){
        deviceRevoked=true;deviceError=e.code;
        state.failed++;state.lastCode=e.code;state.stop=true;
        return false;
      }
      if(e.code==='PATH_ERASED'){
        await reconcile();
        const remaining=(await local.recordOutbox()).find(current=>current.id===entry.id&&current.token===entry.token);
        if(!remaining||entry.hash===null&&await local.retireErasedRecord?.(entry)){
          state.done++;onSyncStatus({state:'running',done:state.done,total:state.total});return true;
        }
        await local.deferRecord?.(entry,{state:'terminal',lastError:'PATH_ERASED'});
        onEvent('storage.outbox.flush',{outcome:'PATH_ERASED',durationMs:0});
        return false;
      }
      state.failed++;state.lastCode=e.code??'STORAGE_UNAVAILABLE';
      if(e.code==='QUOTA_EXCEEDED')quotaPaused=true;
      const attempts=(manual||entry.state==='terminal'&&entry.lastError==='OPERATION_PENDING'?0:entry.attempts??0)+1;
      const retryable=['BACKPRESSURE','STORAGE_UNAVAILABLE','SERVICE_UNAVAILABLE','OUTCOME_UNKNOWN','TIMEOUT','QUOTA_EXCEEDED','OPERATION_PENDING','OPERATION_EXPIRED'].includes(state.lastCode);
      const ms=Math.min(60000,Math.max(e.retryAfterMs??0,cfg.storageOutboxBaseMs*2**Math.min(attempts-1,6))+Math.floor(Math.random()*250));
      await local.deferRecord?.(entry,{attempts,state:retryable&&attempts<cfg.storageOutboxMaxRetries?'retry':'terminal',lastError:state.lastCode,nextRunAt:Date.now()+ms});
      if(state.lastCode==='BACKPRESSURE')blockedUntil=Date.now()+ms;
      onEvent('storage.outbox.flush',{outcome:'failed',durationMs:0});
      // P1-04: Only global faults halt sibling VPs; per-VP retryables pause only that VP's queue.
      if(['BACKPRESSURE','QUOTA_EXCEEDED','DEVICE_REVOKED','CAPABILITY_UNAVAILABLE'].includes(state.lastCode)){
        state.stop=true;
      }
      return !retryable;
    }
  }

  async function flush({manual=false}={}){
    if(active)return active;if(closed||deviceRevoked||globalThis.navigator?.onLine===false)return;
    const cfg={...runtimePolicyDefaults,...policy()};
    if(manual){failures=0;clearTimeout(timer);timer=null;}
    if(Date.now()<blockedUntil){schedule(blockedUntil-Date.now());return {paused:'BACKPRESSURE'};}
    if(failures>=cfg.storageOutboxMaxRetries&&!manual)return {paused:'RETRY_LIMIT'};
    active=(async()=>{
      const started=Date.now();
      onSyncStatus({state:'running',done:0,total:null});
      try{
        await reconcile();
        if(deviceRevoked)return {paused:deviceError,pending:0,failed:0};
        if(quotaPaused){
          const usage=await cloud.usage({signal});
          if(!usage.lruEnabled&&usage.usedBytes+usage.reservedBytes>=usage.totalBytes){delay=30000;failures++;onSyncStatus({state:'paused',code:'QUOTA_EXCEEDED'});return {paused:'QUOTA_EXCEEDED'};}
          quotaPaused=false;
        }
        const entries=await local.recordOutbox();
        const st={failed:0,done:0,lastCode:null,total:entries.length,stop:false};
        for(const entry of entries){
          if(entry.lastError==='PATH_ERASED'&&entry.hash===null){
            if(await local.retireErasedRecord?.(entry))st.done++;
          }
        }
        const refreshed=st.done?await local.recordOutbox():entries;
        const eligible=refreshed.filter(e=>e.lastError!=='PATH_ERASED'&&(manual||e.state==='terminal'&&e.lastError==='OPERATION_PENDING'||e.state!=='terminal'&&(e.nextRunAt??0)<=Date.now()));
        const batch=eligible.slice(0,storageProtocol.maxPage);
        onSyncStatus({state:'running',done:st.done,total:entries.length});

        // Bounded parallel execution across independent VPs; same-VP entries stay serialized (PRD-38).
        const byVP=new Map();
        for(const entry of batch){
          const list=byVP.get(entry.path)??[];
          list.push(entry);
          byVP.set(entry.path,list);
        }
        const queues=[...byVP.entries()];
        const width=Math.max(1,Math.min(32,cfg.storageSyncMaxParallelVPs??runtimePolicyDefaults.storageSyncMaxParallelVPs));
        let idx=0;
        const worker=async()=>{
          while(idx<queues.length&&!st.stop&&!deviceRevoked){
            const [vp,items]=queues[idx++];
            if(activeVPs.has(vp))continue;
            activeVPs.add(vp);
            try{
              for(const entry of items){
                if(st.stop||deviceRevoked)break;
                const keepGoing=await drainEntry(entry,manual,cfg,st);
                if(!keepGoing)break;
              }
            }finally{activeVPs.delete(vp);}
          }
        };
        await Promise.all(Array.from({length:Math.min(width,queues.length)},worker));

        delay=st.failed?Math.min(60000,Math.max(cfg.storageOutboxBaseMs,delay*2)):0;failures=0;
        onEvent('storage.outbox.flush',{outcome:st.failed?'failed':'ok',durationMs:Date.now()-started});
        const remaining=await local.recordOutbox(),pending=remaining.length;const terminal=remaining.find(e=>e.state==='terminal'&&e.lastError!=='PATH_ERASED');
        const fenced=remaining.filter(e=>e.lastError==='PATH_ERASED').length;
        onSyncStatus(st.failed&&['OPERATION_PENDING','OPERATION_EXPIRED'].includes(st.lastCode)&&!terminal?{state:'queued',done:st.done,total:entries.length}:st.failed||terminal?{state:'paused',code:st.lastCode??terminal.lastError??'RETRY_LIMIT'}
          :remaining.some(e=>e.lastError!=='PATH_ERASED')?{state:'queued',done:st.done,total:entries.length}
          :fenced?{state:'partial',code:'PATH_ERASED',count:fenced,done:st.done,total:entries.length}
          :{state:'idle',done:st.done,total:entries.length});
        return {pending,failed:st.failed};
      }catch(e){failures++;onSyncStatus({state:'paused',code:e.code??'STORAGE_UNAVAILABLE'});delay=Math.min(60000,Math.max(cfg.storageOutboxBaseMs,e.retryAfterMs??0,delay*2));blockedUntil=Date.now()+delay;throw e;}
    })();
    try{return await active;}finally{
      active=null;
      if(!closed&&!deviceRevoked&&failures<cfg.storageOutboxMaxRetries){
        const pending=(await local.recordOutbox()).filter(e=>e.state!=='terminal'&&e.lastError!=='PATH_ERASED');
        if(pending.length){const earliest=pending.reduce((min,e)=>Math.min(min,e.nextRunAt??0),Infinity);schedule(Math.max(delay||1000,earliest-Date.now()));}
      }
    }
  }

  async function readParts(path,parts){
    if(!Array.isArray(parts)||parts.length>storageProtocol.maxManifestBlocks)throw fail('CORRUPT_BLOCK');
    const blobs=[];
    for(const p of parts){
      if(typeof p.path!=='string'||!p.path.startsWith(path+'/.parts/'))throw fail('CORRUPT_BLOCK');
      const bytes=await cloud.read(p.path,{signal});
      if(bytes.length!==p.size||await sha256(bytes)!==p.hash)throw fail('CORRUPT_BLOCK');
      blobs.push(bytes);
    }
    return new Blob(blobs);
  }

  async function decodeDescriptor(path,descriptor){
    if(descriptor.version!==1)throw fail('CORRUPT_VALUE');
    if(descriptor.deleted)return null;
    const data=descriptor.data??decode(new Uint8Array(await (await readParts(path,descriptor.parts)).arrayBuffer()));
    const blobMap=new Map((descriptor.blobs??[]).map(b=>[b.hash,b.parts]));
    const value=await decodeValue(data,hash=>readParts(path,blobMap.get(hash)),{verify:true,signal});
    if(descriptor.recordHash&&await sha256(JSON.stringify(data))!==descriptor.recordHash)throw fail('CORRUPT_VALUE');
    return value;
  }

  async function preserveRemoteRecord(key,path,branchId='main'){
    const conflict=await sync.preserveConflict(path,{branchId,signal});
    if(!conflict.conflict)return;
    const descriptor=decode(await sync.local(conflict.conflictPath));
    const value=await decodeDescriptor(path,descriptor);
    if(local.preserveFileConflict){
      const attachments=[];
      if(value&&key.includes('/messages/')){
        const root=key.split('/').slice(0,2).join('/');
        for(const id of value.files??[]){
          const fileKey=root+'/files/'+encodeURIComponent(id),filePath='virtual path/'+fileKey;
          const {head}=await cloud.head(filePath,{deviceId:deviceId||null,signal});
          if(!head)throw fail('CORRUPT_ATTACHMENT');
          const file=await decodeDescriptor(filePath,decode(await cloud.read(filePath,{revision:head.revision,signal})));
          if(!file)throw fail('CORRUPT_ATTACHMENT');
          attachments.push({path:fileKey,revisionId:head.revision,value:file});
        }
      }
      await local.preserveFileConflict(key,{
        revisionId:conflict.remoteRevision,contentHash:descriptor.recordHash??null,
        tombstone:Boolean(descriptor.deleted),value,attachments
      },{signal});
      return;
    }
    if(!local.preserveRemoteBranch||await local.hasRemoteBranch(conflict.remoteRevision))return;
    const records=new Map([[key,value]]);
    if(value&&key.includes('/messages/')){
      const root=key.split('/').slice(0,2).join('/');
      for(const id of value.files??[]){
        const fileKey=root+'/files/'+encodeURIComponent(id),filePath='virtual path/'+fileKey;
        const {head}=await cloud.head(filePath,{deviceId:deviceId||null,signal});
        if(!head)throw fail('CORRUPT_ATTACHMENT');
        const file=await decodeDescriptor(filePath,decode(await cloud.read(filePath,{revision:head.revision,signal})));
        if(!file)throw fail('CORRUPT_ATTACHMENT');records.set(fileKey,file);
      }
    }
    await local.preserveRemoteBranch(conflict.remoteRevision,records,{signal});
  }

  async function pullRecord(key,{beforeImport}={}){
    const roomKey=key.split('/')[1];
    if(roomKey&&await local.roomLogicallyDeleted?.(decodeURIComponent(roomKey)))return null;
    if(deviceId&&globalThis.navigator?.onLine!==false&&!await ensureDevice())throw fail(deviceError);
    const existing=await local.readRecord(key);
    const path='virtual path/'+key;
    const ptr=local.filePointer?await local.filePointer(key):null;
    let targetBranch=ptr?.branchId??'main';
    let targetRevision=null,resolvedIntent=null,resolvedGen=0;
    if(!ptr&&deviceId&&typeof cloud.getPointer==='function'){
      try{
        const resolved=await cloud.getPointer(path,{scope:'device',deviceId,signal});
        if(resolved?.erased)return null;
        if(resolved?.pendingIntent){
          targetBranch=resolved.pendingIntent.branchId??'main';
          targetRevision=resolved.pendingIntent.revision??null;
          resolvedIntent=resolved.pendingIntent;
          resolvedGen=resolved.pendingIntent.intentGeneration??resolved.pointer?.generation??0;
        }else if(resolved?.latest){
          targetBranch=resolved.latest.branchId??'main';
          targetRevision=resolved.latest.revision??null;
          resolvedGen=resolved.latest.pointerGeneration??resolved.pointer?.generation??0;
        }
      }catch{}
    }
    if((await local.recordOutbox()).some(e=>e.path===path)){
      const observed=await sync.observe(path,{branchId:targetBranch,signal});
      if(observed.head&&['000','010','110'].includes(observed.code)&&!observed.pending)await preserveRemoteRecord(key,path,targetBranch);
      return existing.value;
    }
    const found=await sync.pull(path,{branchId:targetBranch,revision:targetRevision,signal});
    if(!found.found)return existing.value; // Absence is not an authoritative deletion.
    if(found.unchanged&&existing.hash!==null)return existing.value; // Revisit 001 -> zero payload GET (PRD-26/T32).
    const descriptor=decode(await sync.local(path));
    if(descriptor.version!==1)throw fail('CORRUPT_VALUE');
    const pointerMeta=found.revision?{
      deviceId,branchId:found.branchId??targetBranch,cloudRevision:found.revision,
      cloudGeneration:resolvedGen||(ptr?.cloudGeneration??0),
      accountIntentGeneration:resolvedIntent?.intentGeneration??(ptr?.accountIntentGeneration??0)
    }:null;
    if(descriptor.deleted){
      if(existing.hash!==null)await local.importRecord(key,null,{expectedHash:existing.hash,pointer:pointerMeta});
      if(resolvedIntent?.opId&&typeof cloud.ackPointerOps==='function'){
        await cloud.ackPointerOps(deviceId,[{opId:resolvedIntent.opId,applied:true,branchId:found.branchId??targetBranch,revision:found.revision}],{signal}).catch(()=>{});
      }
      return null;
    }
    const recordHash=descriptor.recordHash??(descriptor.data?await sha256(JSON.stringify(descriptor.data)):descriptor.parts?.[0]?.path?.split('/').at(-2));
    if(existing.hash!==null&&existing.hash===recordHash)return existing.value;
    const value=await decodeDescriptor(path,descriptor);
    await beforeImport?.(value);
    const imported=await local.importRecord(key,value,{expectedHash:existing.hash,pointer:pointerMeta});
    if(imported&&resolvedIntent?.opId&&typeof cloud.ackPointerOps==='function'){
      await cloud.ackPointerOps(deviceId,[{opId:resolvedIntent.opId,applied:true,branchId:found.branchId??targetBranch,revision:found.revision}],{signal}).catch(()=>{});
    }
    return imported?value:(await local.readRecord(key)).value;
  }

  async function directory({onProgress}={}){
    await reconcile();
    if(deviceRevoked)throw fail(deviceError);
    let after=null,generation=null,pages=0;
    do{
      const page=await cloud.page('virtual path/agents/',{after,generation,signal});
      generation=page.generation;
      for(const item of page.items??[]){
        if(item.path.split('/').length!==2||await local.roomRetired?.(decodeURIComponent(item.path.split('/')[1])))continue;
        await pullRecord(item.path);
      }
      after=page.nextCursor??null;onProgress?.(++pages);
    }while(after);
    return {pages};
  }

  async function window(room,{limit,before=null,onRecord}={}){
    if(room===null||await local.roomLogicallyDeleted?.(room))return {hasMore:false};
    if(globalThis.navigator?.onLine===false)return {hasMore:false};
    if(deviceId&&!await ensureDevice())throw fail(deviceError);
    const root='chat/'+encodeURIComponent(room===null?'~draft':room);
    const state=before?roomCursors.get(root):null;
    if(before&&(!state||!state.after))return {hasMore:false};
    const page=await cloud.page('virtual path/'+root+'/messages/',{after:state?.after??null,limit,chronological:true,signal});
    for(const item of page.items??[]){
      const files=[];
      const dependencies=async value=>{
        for(const id of value.files??[]){
          const file=await pullRecord(root+'/files/'+encodeURIComponent(id));
          if(!file)throw fail('CORRUPT_ATTACHMENT');
          files.push(file);
        }
      };
      await local.flush?.();
      const value=await pullRecord(item.path,{beforeImport:dependencies});
      if(!value){await onRecord?.(null,decodeURIComponent(item.path.split('/').at(-1)));continue;}
      if(!files.length)await dependencies(value);
      await onRecord?.({...value,files},value.id);
    }
    if(!before)await pullRecord(root+'/draft');
    roomCursors.set(root,{after:page.nextCursor??null});
    return {hasMore:Boolean(page.nextCursor)};
  }

  const online=()=>{failures=0;schedule(0);};
  globalThis.addEventListener?.('online',online);
  schedule(0);
  return {
    schedule,flush,directory,window,pullRecord,reconcilePointerIntents,
    deviceId,
    async close(){
      closed=true;clearTimeout(timer);controller.abort();globalThis.removeEventListener?.('online',online);
      await active?.catch(()=>{});await reconciling?.catch(()=>{});await registration?.catch(()=>{});sync.close();
    }
  };
}
