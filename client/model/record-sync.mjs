// Bridges the canonical IndexedDB record journal to the existing block sync
// protocol. Immutable attachment chunks are transferred independently; a record
// head is published only after every dependency is present.
import {createBlockSync} from './block-sync.mjs';
import {createCloudStorageClient} from './cloud-storage.mjs';
import {prepareValue,decodeValue} from '../data/version.mjs';
import {sha256} from '../data/stream.mjs';
import {storageProtocol} from '../../contracts/public/storage-apis.mjs';
import {runtimePolicyDefaults} from '../../contracts/public/iam-policy.mjs';

const fail=code=>Object.assign(Error(code),{code});
const encode=v=>new TextEncoder().encode(JSON.stringify(v));
const decode=b=>JSON.parse(new TextDecoder().decode(b));
export function storageDeviceId(){
  try{
    const key='cc.storage.device',old=localStorage.getItem(key);
    if(old)return old;
    const id=crypto.randomUUID();localStorage.setItem(key,id);return id;
  }catch{return null;}
}
export async function createRecordSync(owner,local,{policy=()=>runtimePolicyDefaults,onEvent=()=>{},onSyncStatus=()=>{},fetcher,openTrans,deviceId=storageDeviceId()}={}){
  const cloud=createCloudStorageClient({identityId:owner,fetcher});
  const sync=await createBlockSync(owner,{policy,onEvent,fetcher,openTrans,deviceId});
  const controller=new AbortController(),signal=controller.signal;
  let active=null,timer=null,closed=false,delay=0,quotaPaused=false,reconciling=null,failures=0,blockedUntil=0;
  const roomCursors=new Map();
  function schedule(ms=0){
    if(closed||timer||active)return;
    timer=setTimeout(()=>{timer=null;void flush().catch(()=>{});},Math.max(ms,blockedUntil-Date.now(),0));
  }
  async function storeChunks(path,blob,hash){
    const entries=[];
    for(let i=0,offset=0;offset<blob.size;i++,offset+=storageProtocol.blockBytes){
      signal.throwIfAborted();
      const bytes=new Uint8Array(await blob.slice(offset,offset+storageProtocol.blockBytes).arrayBuffer());
      const sum=await sha256(bytes),part=path+'/.parts/'+hash+'/'+i;
      const {head}=await cloud.head(part,{signal});
      if(head&&head.hash!==sum)throw fail('CORRUPT_BLOCK');
      if(!head){await sync.write(part,bytes,{signal});await sync.push(part,{signal});}
      await sync.eraseLedger([part],{signal});
      entries.push({path:part,hash:sum,size:bytes.length});
    }
    return entries;
  }
  async function publish(entry){
    const key=entry.path.slice(13),row=await local.readRecord(key);
    if(row.hash!==entry.hash)return; // superseded by a newer atomic journal entry
    const observed=await sync.observe(entry.path,{signal});
    if(!observed.pending&&(observed.code==='010'||observed.code==='110'||observed.code==='000'&&observed.head)){await preserveRemoteRecord(key,entry.path);throw fail('REVISION_CONFLICT');}
    let descriptor={version:1,deleted:row.value===null};
    let order=null;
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
    }else if(key.includes('/messages/')){
      order=(await cloud.head(entry.path,{signal})).head?.recordOrder??null;
    }
    const bytes=encode(descriptor);
    if(bytes.length>storageProtocol.blockBytes)throw fail('INVALID_BLOCK');
    await sync.write(entry.path,bytes,{signal});
    try{const result=await sync.push(entry.path,{signal,recordOrder:order});if(result.superseded)throw fail('OUTCOME_UNKNOWN');}
    catch(e){if(e.code==='REVISION_CONFLICT')await preserveRemoteRecord(key,entry.path);throw e;}
    await local.acknowledgeRecord(entry);
  }
  async function reconcile(){
    if(!deviceId)return;
    if(reconciling)return reconciling;
    reconciling=(async()=>{
      const {pendingPaths}=await cloud.ackDelete(deviceId,[],{signal});
      if(!pendingPaths?.length)return;
      for(let i=0;i<pendingPaths.length;i+=storageProtocol.maxBulkPaths){
        const batch=pendingPaths.slice(i,i+storageProtocol.maxBulkPaths);
        await local.permanentErase(batch,{signal});
        await sync.eraseLedger(batch,{signal});
        await cloud.ackDelete(deviceId,batch,{signal});
      }
    })().finally(()=>{reconciling=null;});
    return reconciling;
  }
  async function flush({manual=false}={}){
    if(active)return active;if(closed||globalThis.navigator?.onLine===false)return;
    const cfg={...runtimePolicyDefaults,...policy()};
    if(manual){failures=0;clearTimeout(timer);timer=null;}
    if(Date.now()<blockedUntil){schedule(blockedUntil-Date.now());return {paused:'BACKPRESSURE'};}
    if(failures>=cfg.storageOutboxMaxRetries&&!manual)return {paused:'RETRY_LIMIT'};
    active=(async()=>{
      const started=Date.now();
      onSyncStatus({state:'running',done:0,total:null});
      try{
        await reconcile();
        if(quotaPaused){
          const usage=await cloud.usage({signal});
          if(!usage.lruEnabled&&usage.usedBytes+usage.reservedBytes>=usage.totalBytes){delay=30000;failures++;onSyncStatus({state:'paused',code:'QUOTA_EXCEEDED'});return {paused:'QUOTA_EXCEEDED'};}
          quotaPaused=false;
        }
        const entries=await local.recordOutbox();
        let failed=0,done=0,lastCode=null;
        // Recover old terminal delete descriptors too, without resending them.
        // Live data rejected by an already-acknowledged fence remains local.
        for(const entry of entries){
          if(entry.lastError==='PATH_ERASED'&&entry.hash===null){
            if(await local.retireErasedRecord?.(entry))done++;
          }
        }
        const refreshed=done?await local.recordOutbox():entries;
        const eligible=refreshed.filter(e=>e.lastError!=='PATH_ERASED'&&(manual||e.state==='terminal'&&e.lastError==='OPERATION_PENDING'||e.state!=='terminal'&&(e.nextRunAt??0)<=Date.now()));
        const batch=eligible.slice(0,storageProtocol.maxPage);
        onSyncStatus({state:'running',done,total:entries.length});
        // Leave conflicted/unsynced journal entries durable; no false ACK.
        for(const entry of batch){
          signal.throwIfAborted();
          try{await publish(entry);done++;onSyncStatus({state:'running',done,total:entries.length});}
          catch(e){
            if(e.code==='PATH_ERASED'){
              // A delete may commit between reconcile() and publish(). Follow
              // the authoritative pending paths, not a guessed wider selector.
              await reconcile();
              const remaining=(await local.recordOutbox()).find(current=>current.id===entry.id&&current.token===entry.token);
              if(!remaining||entry.hash===null&&await local.retireErasedRecord?.(entry)){
                done++;onSyncStatus({state:'running',done,total:entries.length});continue;
              }
              // The server may retain a completed fence (or a chunk-only
              // fence). Never delete a live record just because a write failed.
              await local.deferRecord?.(entry,{state:'terminal',lastError:'PATH_ERASED'});
              onEvent('storage.outbox.flush',{outcome:'PATH_ERASED',durationMs:0});
              continue;
            }
            failed++;lastCode=e.code??'STORAGE_UNAVAILABLE';
            if(e.code==='QUOTA_EXCEEDED')quotaPaused=true;
            const attempts=(manual||entry.state==='terminal'&&entry.lastError==='OPERATION_PENDING'?0:entry.attempts??0)+1;
            const retryable=['BACKPRESSURE','STORAGE_UNAVAILABLE','SERVICE_UNAVAILABLE','OUTCOME_UNKNOWN','TIMEOUT','QUOTA_EXCEEDED','OPERATION_PENDING','OPERATION_EXPIRED'].includes(lastCode);
            const ms=Math.min(60000,Math.max(e.retryAfterMs??0,cfg.storageOutboxBaseMs*2**Math.min(attempts-1,6))+Math.floor(Math.random()*250));
            await local.deferRecord?.(entry,{attempts,state:retryable&&attempts<cfg.storageOutboxMaxRetries?'retry':'terminal',lastError:lastCode,nextRunAt:Date.now()+ms});
            if(lastCode==='BACKPRESSURE')blockedUntil=Date.now()+ms;
            onEvent('storage.outbox.flush',{outcome:'failed',durationMs:0});
            if(retryable||lastCode==='CAPABILITY_UNAVAILABLE')break;
          }
        }
        delay=failed?Math.min(60000,Math.max(cfg.storageOutboxBaseMs,delay*2)):0;failures=0;
        onEvent('storage.outbox.flush',{outcome:failed?'failed':'ok',durationMs:Date.now()-started});
        const remaining=await local.recordOutbox(),pending=remaining.length;const terminal=remaining.find(e=>e.state==='terminal'&&e.lastError!=='PATH_ERASED');
        const fenced=remaining.filter(e=>e.lastError==='PATH_ERASED').length;
        onSyncStatus(failed&&['OPERATION_PENDING','OPERATION_EXPIRED'].includes(lastCode)&&!terminal?{state:'queued',done,total:entries.length}:failed||terminal?{state:'paused',code:lastCode??terminal.lastError??'RETRY_LIMIT'}
          :remaining.some(e=>e.lastError!=='PATH_ERASED')?{state:'queued',done,total:entries.length}
          :fenced?{state:'partial',code:'PATH_ERASED',count:fenced,done,total:entries.length}
          :{state:'idle',done,total:entries.length});
        return {pending,failed};
      }catch(e){failures++;onSyncStatus({state:'paused',code:e.code??'STORAGE_UNAVAILABLE'});delay=Math.min(60000,Math.max(cfg.storageOutboxBaseMs,e.retryAfterMs??0,delay*2));blockedUntil=Date.now()+delay;throw e;}
    })();
    try{return await active;}finally{
      active=null;
      if(!closed&&failures<cfg.storageOutboxMaxRetries){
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
  async function preserveRemoteRecord(key,path){
    const conflict=await sync.preserveConflict(path,{signal});
    if(!conflict.conflict||!local.preserveRemoteBranch||await local.hasRemoteBranch(conflict.remoteRevision))return;
    const value=await decodeDescriptor(path,decode(await sync.local(conflict.conflictPath)));
    const records=new Map([[key,value]]);
    if(value&&key.includes('/messages/')){
      const root=key.split('/').slice(0,2).join('/');
      for(const id of value.files??[]){
        const fileKey=root+'/files/'+encodeURIComponent(id),filePath='virtual path/'+fileKey;
        const {head}=await cloud.head(filePath,{signal});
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
    const existing=await local.readRecord(key);
    const path='virtual path/'+key;
    if((await local.recordOutbox()).some(e=>e.path===path)){
      const observed=await sync.observe(path,{signal});
      if(observed.head&&['000','010','110'].includes(observed.code)&&!observed.pending)await preserveRemoteRecord(key,path);
      return existing.value;
    }
    const found=await sync.pull(path,{signal});
    if(!found.found)return existing.value; // Absence is not an authoritative deletion.
    const descriptor=decode(await sync.local(path));
    if(descriptor.version!==1)throw fail('CORRUPT_VALUE');
    if(descriptor.deleted){if(existing.hash!==null)await local.importRecord(key,null,{expectedHash:existing.hash});return null;}
    const recordHash=descriptor.recordHash??(descriptor.data?await sha256(JSON.stringify(descriptor.data)):descriptor.parts?.[0]?.path?.split('/').at(-2));
    if(existing.hash!==null&&existing.hash===recordHash)return existing.value;
    const value=await decodeDescriptor(path,descriptor);
    await beforeImport?.(value);
    const imported=await local.importRecord(key,value,{expectedHash:existing.hash});
    return imported?value:(await local.readRecord(key)).value;
  }
  async function directory({onProgress}={}){
    await reconcile();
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
  return {schedule,flush,directory,window,async close(){
    closed=true;clearTimeout(timer);controller.abort();globalThis.removeEventListener?.('online',online);
    await active?.catch(()=>{});await reconciling?.catch(()=>{});sync.close();
  }};
}
