import {localPath,pieces,verifyBlockTree,checkTreeKey} from '../data/block-tree.mjs';
import {sha256} from '../data/stream.mjs';
const fail=code=>Object.assign(Error(code),{code});
const code=e=>e?.code??e?.message??e?.name??'RECOVERY_FAILED';
async function valid(blob,row){return blob instanceof Blob&&blob.size===row.size&&await sha256(await blob.arrayBuffer())===row.hash;}
// Recovery only repairs authenticated immutable bytes; using older content is
// a separate, explicitly confirmed version operation via the ordinary identity.
export function createLocalRecovery(it,folder,backup,documents,{onEvent=()=>{}}={}){
 async function target(path,member,requested,recovery){
  path=localPath(path);const key=path.slice('cluster/local/'.length),file=await it.get('managedFiles',key);
  const m=file?.members.find(x=>x.id===(member??file.main));if(!m)throw fail('FILE_NOT_FOUND');
  const wanted=requested??m.head;
  async function exact(store,hash,validate,lookup,errorCode){
   let original;
   try{original=await it.get(store,hash);if(await validate(original))return original;throw fail(errorCode);}catch(error){
    if(!recovery)throw error;
    recovery.note('L1','FAILED',error,hash);recovery.note('L2','UNAVAILABLE',fail('EXACT_LOCAL_RECORD_NOT_AVAILABLE'),hash);
    try{
     const found=await lookup();if(!await validate(found))throw fail('HASH_MISMATCH');
     const {meta}=await it.state({metadataOnly:true}),now=await it.get('managedFiles',key);
     if(now?.members.find(x=>x.id===m.id)?.head!==wanted)throw fail('STALE_BASE');
     await it.repairRecord(meta.generation,store,hash,found,recovery.id);recovery.note('L3','REPAIRED',null,hash);return found;
    }catch(e){recovery.note('L3','FAILED',e,hash);throw e;}
   }
  }
  const version=await exact('memberVersions',wanted,async v=>!!v&&v.member===m.id&&v.id===wanted&&await sha256(JSON.stringify([v.member,v.previous,v.before,v.value,v.sequence,v.time,v.nonce]))===wanted,()=>backup.recoverMemberVersion?.(wanted,m.id),'CORRUPT_MEMBER_VERSION');
  const value=await exact('values',version.value,async v=>Array.isArray(v)&&['blob','tree-blob'].includes(v[0])&&await sha256(JSON.stringify(v))===version.value,()=>backup.recoverValue?.(version.value),'CORRUPT_VALUE');
  return {path,key,member:m.id,version:version.id,value:version.value,tree:value[1]};
 }
 async function auto(path,{member,node,signal}={}){
  const id=crypto.randomUUID(),attempts=[],record={id,path,member:member??null,time:Date.now(),state:'RUNNING',attempts};
  const note=(level,outcome,error,key)=>{attempts.push({level,outcome,code:error?code(error):null,key:key??null});};
  async function finish(state,error){
   record.state=state;record.error=error?code(error):null;record.finished=Date.now();
   await it.recordRecovery(record);try{onEvent('storage.recovery',{state,code:record.error,attempts:attempts.length});}catch{}
   return record;
  }
  try{
   signal?.throwIfAborted();const t=await target(path,member,undefined,{id,note});Object.assign(record,t);
   let manifest;
   try{manifest=await it.blobManifest(t.tree);await verifyBlockTree(manifest);note('L1','TREE_VALID');}
   catch(e){
    note('L1','FAILED',e);note('L2','UNAVAILABLE',fail('EXACT_TREE_NOT_AVAILABLE'));
    try{
     if(!backup.recoverManifest||!t.tree.startsWith('tree:'))throw fail('EXACT_TREE_NOT_AVAILABLE');
     manifest=await backup.recoverManifest(t.tree);await checkTreeKey(t.tree,manifest);await verifyBlockTree(manifest);
     const {meta}=await it.state({metadataOnly:true});if((await target(path,member)).version!==t.version)throw fail('STALE_BASE');
     await it.repairManifest(meta.generation,t.tree,manifest,id);note('L3','TREE_REPAIRED');
    }catch(error){note('L3','FAILED',error);throw error;}
   }
   const heads=new Map();for(const p of pieces(manifest.root))heads.set(p.head.key,p.head);
   if(node&&!heads.has(node))throw fail('BLOCK_NOT_FOUND');
   for(const h of heads.values()){
    if(node&&h.key!==node)continue;
    signal?.throwIfAborted();const row={key:h.key,hash:h.hash,size:h.length},raw=await it.rawBlock(h.key);
    if(await valid(raw.data,row)){
     if(raw.meta?.hash!==row.hash||raw.meta?.size!==row.size||raw.meta.location){
      const {meta}=await it.state({metadataOnly:true});if((await target(path,member)).version!==t.version)throw fail('STALE_BASE');
      await it.repairBlock(meta.generation,row,raw.data,id);
     }
     note('L1','VALID',null,h.key);continue;
    }
    note('L1','FAILED',fail(raw.data?'HASH_MISMATCH':'MISSING_DATA'),h.key);
    let data;
    try{
     // LRF may still have an independently verified exact copy even when the
     // resident bytes/ledger were damaged; same-key lookup, no arbitrary path.
     try{const candidate=await folder.readBlock({...row,location:raw.meta?.location});if(await valid(candidate,row))data=candidate;}catch{}
     if(!data)for(const k of await it.sameHashBlocks(row.hash,row.size)){
      if(k===row.key)continue;try{const candidate=await it.readBlock(k);if(await valid(candidate,row)){data=candidate;break;}}catch{}
     }
     if(!data)throw fail('EXACT_LOCAL_DATA_NOT_FOUND');
     if(!raw.data&&raw.meta?.location&&raw.meta.hash===row.hash&&raw.meta.size===row.size){
      // An evicted block with an authenticated physical copy needs no recache.
      const verified=await it.readBlock(row.key);if(await valid(verified,row)){note('L2','FOLDER_VALID',null,h.key);continue;}
     }
    }catch(error){note('L2','FAILED',error,h.key);}
    let level='L2';
    if(!data){level='L3';try{data=await backup.recoverBlock(row);if(!await valid(data,row))throw fail('HASH_MISMATCH');}catch(error){note('L3','FAILED',error,h.key);throw error;}}
    const {meta}=await it.state({metadataOnly:true});if((await target(path,member)).version!==t.version)throw fail('STALE_BASE');
    await it.repairBlock(meta.generation,row,data,id);note(level,'REPAIRED',null,h.key);
   }
   if(!node)await it.verifyBlob(t.tree,{deep:true,signal});
   return await finish(node?'BLOCK_VERIFIED':'RECOVERED');
  }catch(error){
   if(signal?.aborted||['STALE_BASE','REVISION_CONFLICT','BLOCK_NOT_FOUND','FILE_NOT_FOUND'].includes(code(error)))return finish('BLOCKED',error);
   note('L4','CONFIRM_REQUIRED',error);note('L5','MANUAL_REVIEW',error);
   return finish('NEEDS_REVIEW',error);
  }
 }
 async function restoreOlder(path,member,version,{confirm=false,signal}={}){
  signal?.throwIfAborted();if(!confirm)throw fail('CONFIRM_REQUIRED');
  const identity=await documents.status(path,member);if(identity.status!=='EDITING')throw fail('IDENTITY_NOT_HELD');
  const historical=await target(path,member,version);
  await it.verifyBlob(historical.tree,{deep:true,signal});
  return documents.restore(path,member,identity.epoch,version);
 }
 async function logs(path){const rows=await it.recoveryLogs();return path?rows.filter(r=>r.path===path):rows;}
 return {auto,logs,restoreOlder};
}
