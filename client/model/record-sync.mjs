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
      if(!head)await cloud.commit(part,bytes,{signal});
      entries.push({path:part,hash:sum,size:bytes.length});
    }
    return entries;
  }
  async function publish(entry){
    const key=entry.path.slice(13),row=await local.readRecord(key);
    if(row.hash!==entry.hash)return; // superseded by a newer atomic journal entry
    const observed=await sync.observe(entry.path,{signal});
    if(!observed.pending&&(observed.code==='010'||observed.code==='110'||observed.code==='000'&&observed.head))throw fail('REVISION_CONFLICT');
    let descriptor={version:1,deleted:row.value===null};
    let order=null;
    if(row.value!==null){
      const prepared=await prepareValue(row.value,{signal});
      if(prepared.hash!==entry.hash)throw fail('CORRUPT_VALUE');
      const data=encode(prepared.data);
      descriptor={version:1,data:prepared.data,blobs:[]};
      if(data.length>storageProtocol.blockBytes/2){
        delete descriptor.data;
        descriptor.parts=await storeChunks(entry.path,new Blob([data]),prepared.hash);
      }
      for(const [hash,blob] of prepared.blobs)descriptor.blobs.push({hash,parts:await storeChunks(entry.path,blob,hash)});
      if(key.includes('/messages/')&&Number.isSafeInteger(row.value.persistOrder))order=row.value.persistOrder;
    }else if(key.includes('/messages/')){
      order=(await cloud.head(entry.path,{signal})).head?.recordOrder??null;
    }
    const bytes=encode(descriptor);
    if(bytes.length>storageProtocol.blockBytes)throw fail('INVALID_BLOCK');
    await sync.write(entry.path,bytes,{signal});
    try{await sync.push(entry.path,{signal,recordOrder:order});}
    catch(e){if(e.code==='REVISION_CONFLICT')await sync.preserveConflict(entry.path,{signal});throw e;}
    await local.acknowledgeRecord(entry);
  }
  async function reconcile(){
    if(!deviceId)return;
    if(reconciling)return reconciling;
    reconciling=(async()=>{
      const {pendingPaths}=await cloud.ackDelete(deviceId,[],{signal});
      if(!pendingPaths?.length)return;
      await local.permanentErase(pendingPaths,{signal});
      await sync.eraseLedger(pendingPaths,{signal});
      await cloud.ackDelete(deviceId,pendingPaths,{signal});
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
        const eligible=entries.filter(e=>manual||e.state!=='terminal'&&(e.nextRunAt??0)<=Date.now());
        const batch=eligible.slice(0,storageProtocol.maxPage);
        onSyncStatus({state:'running',done,total:entries.length});
        // Leave conflicted/unsynced journal entries durable; no false ACK.
        for(const entry of batch){
          signal.throwIfAborted();
          try{await publish(entry);done++;onSyncStatus({state:'running',done,total:entries.length});}
          catch(e){
            failed++;lastCode=e.code??'STORAGE_UNAVAILABLE';
            if(e.code==='QUOTA_EXCEEDED')quotaPaused=true;
            const attempts=(manual?0:entry.attempts??0)+1;
            const retryable=['BACKPRESSURE','STORAGE_UNAVAILABLE','SERVICE_UNAVAILABLE','OUTCOME_UNKNOWN','TIMEOUT','QUOTA_EXCEEDED'].includes(lastCode);
            const ms=Math.min(60000,Math.max(e.retryAfterMs??0,cfg.storageOutboxBaseMs*2**Math.min(attempts-1,6))+Math.floor(Math.random()*250));
            await local.deferRecord?.(entry,{attempts,state:retryable&&attempts<cfg.storageOutboxMaxRetries?'retry':'terminal',lastError:lastCode,nextRunAt:Date.now()+ms});
            if(lastCode==='BACKPRESSURE')blockedUntil=Date.now()+ms;
            onEvent('storage.outbox.flush',{outcome:'failed',durationMs:0});
            if(retryable||['CAPABILITY_UNAVAILABLE','PATH_ERASED'].includes(lastCode))break;
          }
        }
        delay=failed?Math.min(60000,Math.max(cfg.storageOutboxBaseMs,delay*2)):0;failures=0;
        onEvent('storage.outbox.flush',{outcome:failed?'failed':'ok',durationMs:Date.now()-started});
        const remaining=await local.recordOutbox(),pending=remaining.length;const terminal=remaining.find(e=>e.state==='terminal');
        onSyncStatus(failed||terminal?{state:'paused',code:lastCode??terminal.lastError??'RETRY_LIMIT'}:{state:pending?'queued':'idle',done,total:entries.length});
        return {pending,failed};
      }catch(e){failures++;onSyncStatus({state:'paused',code:e.code??'STORAGE_UNAVAILABLE'});delay=Math.min(60000,Math.max(cfg.storageOutboxBaseMs,e.retryAfterMs??0,delay*2));blockedUntil=Date.now()+delay;throw e;}
    })();
    try{return await active;}finally{
      active=null;
      if(!closed&&failures<cfg.storageOutboxMaxRetries){
        const pending=(await local.recordOutbox()).filter(e=>e.state!=='terminal');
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
  async function pullRecord(key){
    const existing=await local.readRecord(key);
    const path='virtual path/'+key;
    if((await local.recordOutbox()).some(e=>e.path===path))return existing.value;
    if(existing.hash!==null){
      const observed=await sync.observe(path,{signal});
      if(observed.code!=='010')return existing.value;
    }
    const found=await sync.pull(path,{signal});
    if(!found.found)return null;
    const descriptor=decode(await sync.local(path));
    if(descriptor.version!==1)throw fail('CORRUPT_VALUE');
    if(descriptor.deleted){if(existing.hash!==null)await local.importRecord(key,null,{expectedHash:existing.hash});return null;}
    const data=descriptor.data??decode(new Uint8Array(await (await readParts(path,descriptor.parts)).arrayBuffer()));
    const blobMap=new Map((descriptor.blobs??[]).map(b=>[b.hash,b.parts]));
    const value=await decodeValue(data,hash=>readParts(path,blobMap.get(hash)),{verify:true,signal});
    if(existing.hash!==null)await local.importRecord(key,value,{expectedHash:existing.hash});
    return value;
  }
  async function directory({onProgress}={}){
    await reconcile();
    let after=null,generation=null,pages=0;
    do{
      const page=await cloud.page('virtual path/agents/',{after,generation,signal});
      generation=page.generation;
      for(const item of page.items??[]){
        if(item.path.split('/').length!==2)continue;
        const value=await pullRecord(item.path);
        if(value)await local.importRecord(item.path,value);
      }
      after=page.nextCursor??null;onProgress?.(++pages);
    }while(after);
    return {pages};
  }
  async function window(room,{limit,before=null}={}){
    if(globalThis.navigator?.onLine===false)return {hasMore:false};
    const root='chat/'+encodeURIComponent(room===null?'~draft':room);
    const state=before?roomCursors.get(root):null;
    if(before&&(!state||!state.after))return {hasMore:false};
    const page=await cloud.page('virtual path/'+root+'/messages/',{after:state?.after??null,limit,chronological:true,signal});
    for(const item of page.items??[]){
      const value=await pullRecord(item.path);
      if(!value)continue;
      for(const id of value.files??[]){
        const key=root+'/files/'+encodeURIComponent(id),file=await pullRecord(key);
        if(!file)throw fail('CORRUPT_ATTACHMENT');
        await local.importRecord(key,file);
      }
      await local.importRecord(item.path,value);
    }
    if(!before){const key=root+'/draft',draft=await pullRecord(key);if(draft)await local.importRecord(key,draft);}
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
