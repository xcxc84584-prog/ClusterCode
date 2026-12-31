// Persistent bounded-block sync. This layer never infers a deletion from a cache miss.
import {openIndexTrans} from '../data/index-trans.mjs';
import {sha256} from '../data/stream.mjs';
import {storagePath,storageProtocol,syncState} from '../../contracts/public/storage-apis.mjs';
import {createCloudStorageClient} from './cloud-storage.mjs';
const fail=code=>Object.assign(Error(code),{code});
const initial=()=>({generation:0,local:null,baseline:null,pending:null});
const terminal=new Set(['REVISION_CONFLICT','QUOTA_EXCEEDED','OPERATION_EXPIRED']);
export async function createBlockSync(identityId,{openTrans=openIndexTrans,fetcher,onEvent=()=>{}}={}){
 if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(identityId))throw fail('INVALID_IDENTITY');
 const it=await openTrans(identityId),cloud=createCloudStorageClient({identityId,fetcher});
 const pathOf=path=>{const p=storagePath(path);if(path!=='virtual path/'+p)throw fail('INVALID_PATH');return path;};
 const get=async path=>await it.syncGet(pathOf(path))??initial();
 const put=(path,row,next)=>it.syncCAS(path,row.generation,{...row,...next});
 const state=(r,head,known=true)=>syncState({baseKnown:r.baseline!==null,baseLocalHead:r.baseline?.local??null,baseCloudHead:r.baseline?.cloud??null,localHead:r.local?.hash??null,cloudHead:head?.revision??null,localKnown:r.local!==null,loaded:r.local!==null,cloudKnown:known,pending:!!r.pending||r.local!==null&&r.baseline===null});
 async function observe(path,{signal}={}){
  const r=await get(path),{head}=await cloud.head(path,{signal});
  return {head,...state(r,head),pending:!!r.pending};
 }
 async function write(path,bytes,{signal}={}){
  if(!(bytes instanceof Uint8Array)||!bytes.length||bytes.length>storageProtocol.blockBytes)throw fail('INVALID_BLOCK');
  // Copy before hashing, so callers cannot mutate the committed bytes.
  const copy=bytes.slice(),hash=await sha256(copy);
  for(let i=0;i<4;i++){signal?.throwIfAborted();const r=await get(path);if(r.local?.hash===hash)return {hash,unchanged:true};
   try{await put(path,r,{local:{hash,bytes:copy}});return {hash};}catch(e){if(e.code!=='REVISION_CONFLICT'||i===3)throw e;}}
 }
 async function settle(path,op,revision){
  for(let i=0;i<4;i++){const r=await get(path);if(r.pending?.id!==op.id)return;
   try{await put(path,r,{baseline:{local:op.hash,cloud:revision},pending:null});return;}catch(e){if(e.code!=='REVISION_CONFLICT'||i===3)throw e;}}
 }
 async function clear(path,op){
  for(let i=0;i<4;i++){const r=await get(path);if(r.pending?.id!==op.id)return;
   try{await put(path,r,{pending:null});return;}catch(e){if(e.code!=='REVISION_CONFLICT'||i===3)throw e;}}
 }
 async function push(path,{signal}={}){
  let r=await get(path);signal?.throwIfAborted();let op=r.pending;
  if(!op){
   if(!r.local)throw fail('LOCAL_BLOCK_NOT_LOADED');
   const {head}=await cloud.head(path,{signal});
   if(r.baseline===null&&head!==null||r.baseline!==null&&(head?.revision??null)!==r.baseline.cloud)throw fail('REVISION_CONFLICT');
   if(r.baseline?.local===r.local.hash)return {unchanged:true};
   op={id:crypto.randomUUID(),hash:r.local.hash,bytes:r.local.bytes,expected:head?.revision??null};
   signal?.throwIfAborted();await put(path,r,{pending:op});
  }
  // Retry the same operation and exact content even if a later local edit exists.
  if(await sha256(op.bytes)!==op.hash)throw fail('CORRUPT_LOCAL_BLOCK');
  const expectedRevision=await sha256(JSON.stringify([storagePath(path),op.id,op.expected,op.hash,op.bytes.length]));
  try{
   const result=await cloud.commit(path,op.bytes,{expected:op.expected,id:op.id,signal});
   if(result.state!=='committed'||result.revision!==expectedRevision)throw fail('INVALID_COMMIT_ACK');
   // Persist acknowledgement even if the caller cancels after receiving success.
   await settle(path,op,result.revision);return result;
  }catch(e){if(terminal.has(e.code))await clear(path,op);throw e;}
 }
 async function pull(path,{signal}={}){
  const r=await get(path);if(r.pending||r.local&&r.local.hash!==r.baseline?.local)throw fail('UNSYNCED_LOCAL_BLOCK');
  const {head}=await cloud.head(path,{signal});
  if(!head){if(r.baseline?.cloud)throw fail('REVISION_CONFLICT');return {found:false};}
  if(r.local&&r.baseline?.cloud===head.revision)return {found:true,unchanged:true};
  const bytes=await cloud.read(path,{revision:head.revision,signal}),hash=await sha256(bytes);
  if(hash!==head.hash||bytes.length!==head.size)throw fail('CORRUPT_BLOCK');
  signal?.throwIfAborted();await put(path,r,{local:{hash,bytes},baseline:{local:hash,cloud:head.revision},pending:null});return {found:true,bytes:bytes.length};
 }
 const tracked=(name,fn)=>async(...args)=>{const start=Date.now();let outcome='ok';try{return await fn(...args);}catch(e){outcome=e.code??'failed';throw e;}finally{try{onEvent('storage.sync.'+name,{outcome,durationMs:Date.now()-start});}catch{}}};
 return {write:tracked('write',write),push:tracked('push',push),pull:tracked('pull',pull),observe:tracked('observe',observe),local:async path=>(await get(path)).local?.bytes??null,offlineState:async path=>state(await get(path),null,false),close:()=>it.close()};
}
