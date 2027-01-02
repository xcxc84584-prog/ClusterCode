import {retryBlockIO} from '../data/index-trans.mjs';
import {blobRefs} from '../data/version.mjs';
import {documentRef} from '../data/document-range.mjs';
import {pieces,verifyBlockTree,checkTreeKey,readBlockTree} from '../data/block-tree.mjs';
import {sha256,blobDigest} from '../data/stream.mjs';
import {localPath} from '../data/block-tree.mjs';
import {prepareLegacyBackup,validateLegacyBackup,verifyLegacyBlobIds,legacyBlocks} from '../data/legacy-capture.mjs';
import {createRestoreJobs} from './local-restore.mjs';
import {backupDue} from '../data/delta-meter.mjs';

const fail=code=>Object.assign(Error(code),{code});
const readUnavailable=e=>['MOUNT_SOURCE_REQUIRED','MOUNT_SOURCE_DAMAGED','MOUNT_REQUIRED','MOUNT_PERMISSION_REQUIRED','MISSING_DATA','HASH_MISMATCH','NotFoundError','NotAllowedError','CORRUPT_BLOCK','MOUNT_DATA_MISSING'].includes(typeof e.code==='string'?e.code:e.name==='Error'?e.message:e.name);
const metaUnavailable=e=>['CORRUPT_VALUE','CORRUPT_BLOB','INVALID_TREE','HASH_MISMATCH','MISSING_DATA','NotFoundError'].includes(typeof e.code==='string'?e.code:e.name==='Error'?e.message:e.name);
const coverage=body=>(body.missing?.length||body.corruptMeta?.length)?'PARTIAL':'VALID';
function requiredBlocks(values,additional=[]){
 const result=new Map();
 for(const {manifest} of values)for(const p of pieces(manifest.root)){
  const h=p.head,old=result.get(h.key);if(old&&(old.hash!==h.hash||old.size!==h.length))throw fail('CORRUPT_BLOCK_REFERENCE');
  result.set(h.key,{key:h.key,hash:h.hash,size:h.length});
 }
 for(const row of additional){const old=result.get(row.key);if(old&&(old.hash!==row.hash||old.size!==row.size))throw fail('CORRUPT_BLOCK_REFERENCE');result.set(row.key,row);}
 return [...result.values()].sort((a,b)=>a.key.localeCompare(b.key));
}
async function verifyData(data,row){
 if(!(data instanceof Blob)||data.size!==row.size||await sha256(await data.arrayBuffer())!==row.hash)throw fail('HASH_MISMATCH');
}
async function runBounded(items,concurrency,fn,signal){
 const limit=Math.max(1,Math.min(8,Math.floor(concurrency||2)));
 let i=0;
 const workers=Array.from({length:Math.min(limit,items.length)},async()=>{
  while(i<items.length){
   signal?.throwIfAborted();
   const idx=i++;
   await fn(items[idx],idx);
  }
 });
 await Promise.all(workers);
}
export function createLocalBackup(it,folder,{onEvent=()=>{},restoreDocument,restoreFiles,restoreLegacy,policy=()=>({})}={}){
 let active,closed=false;
 const metaCache=new Map();
 const ensure=()=>{if(closed)throw fail('STORAGE_CLOSED');};
 // Diagnosis opens a separate model; lazily resolve its persisted mount rather
 // than requiring the user to visit the account-data UI first.
 async function mountState(){const state=folder.status();return ['loading','checking'].includes(state.status)&&folder.check?folder.check():state;}
 async function metadata(record){
  if(!record||!['VALID','PARTIAL'].includes(record.status))throw fail('BACKUP_NOT_VALID');
  const cacheKey=record.mountId+':'+record.id+':'+record.hash;
  const cached=metaCache.get(cacheKey);
  if(cached&&cached.status===record.status){
   const pool=await folder.openBackup(record.kind,record.id,{mountId:record.mountId});
   return {pool,body:cached.body,localBlocksMap:cached.localBlocksMap};
  }
  const pool=await folder.openBackup(record.kind,record.id,{mountId:record.mountId}),blob=await pool.read('manifest.json');
  const manifest=JSON.parse(await blob.text()),body=manifest.body;
  if(manifest.hash!==record.hash||await sha256(JSON.stringify(body))!==manifest.hash||body.id!==record.id||body.kind!==record.kind||body.base!==record.base||coverage(body)!==record.status||body.owner!==undefined&&body.owner!==it.scope)throw fail('BACKUP_HASH_MISMATCH');
  const localBlocksMap=new Map(body.localBlocks.map(r=>[r.key,r]));
  if(metaCache.size>=16)metaCache.delete(metaCache.keys().next().value);
  metaCache.set(cacheKey,{status:record.status,body,localBlocksMap});
  return {pool,body,localBlocksMap};
 }
 async function validate(body,pool,base,onBlock=async()=>{},{verifiedBlocks=null,concurrency=2,metadataOnly=false}={}){
  // Validate the fixed manifests, version records and independent physical data,
  // never fall back to the live IndexedDB or LRF pool.
  if(![1,2,3].includes(body.schemaVersion)||!['FULL','DIFF'].includes(body.kind)||body.kind==='FULL'&&body.base!==null||!Number.isSafeInteger(body.time)||!/^\d+$/.test(body.counter)||!Array.isArray(body.localBlocks)||!Array.isArray(body.values)||!Array.isArray(body.docs)||!Array.isArray(body.dirty))throw fail('INVALID_BACKUP_MANIFEST');
  if(body.corruptMeta!==undefined&&(!Array.isArray(body.corruptMeta)||body.corruptMeta.some(x=>!x||typeof x.code!=='string')))throw fail('INVALID_BACKUP_MANIFEST');
  const values=new Map();
  for(const ref of body.values){
   if(values.has(ref.value)||await sha256(JSON.stringify(ref.data))!==ref.value||ref.data[1]!==ref.key)throw fail('CORRUPT_VALUE');
   if(!['blob','tree-blob'].includes(ref.data[0])||ref.data[0]==='tree-blob'&&(ref.data[2]!==ref.manifest.type||ref.data[3]!==ref.manifest.size))throw fail('CORRUPT_VALUE');await checkTreeKey(ref.key,ref.manifest);await verifyBlockTree(ref.manifest);values.set(ref.value,ref);
  }
  async function version(v,member,requireValue=true){if(!v||v.member!==member||requireValue&&!values.has(v.value)||await sha256(JSON.stringify([v.member,v.previous,v.before,v.value,v.sequence,v.time,v.nonce]))!==v.id)throw fail('CORRUPT_MEMBER_VERSION');}
  const paths=new Set(),fileIds=new Set(),memberIds=new Set();
  for(const file of body.docs){
   if(localPath(file.path)!==file.path||!file.path.startsWith('cluster/local/documents/')||file.path.endsWith('/')||paths.has(file.path)||fileIds.has(file.id))throw fail('INVALID_BACKUP_PATH');paths.add(file.path);fileIds.add(file.id);
   if(file.members.filter(m=>m.id===file.main&&!m.deletedAt).length!==1)throw fail('INVALID_MAIN_PROJECTION');
   for(const m of file.members){
    if(memberIds.has(m.id))throw fail('DUPLICATE_MEMBER');memberIds.add(m.id);
    await version(m.version,m.id);if(m.source){if(!file.members.some(x=>x.id===m.source.member&&x.id!==m.id)||m.sourceVersion?.id!==m.source.version)throw fail('CORRUPT_SOURCE_VERSION');await version(m.sourceVersion,m.source.member,body.schemaVersion!==3||!m.sourceVersion.metadataOnly);}
    if(body.schemaVersion>=2){const rows=m.history;if(!Array.isArray(rows)||rows[0]?.id!==m.version.id)throw fail('CORRUPT_MEMBER_VERSION');const ids=new Set();let previous;
     for(const row of rows){await version(row,m.id);if(ids.has(row.id)||previous&&(previous.previous!==row.id||previous.before!==row.value||previous.sequence!==row.sequence+1))throw fail('CORRUPT_MEMBER_VERSION');ids.add(row.id);previous=row;}
     if(m.boundary?previous?.id!==m.boundary.version:previous?.previous!==null||previous?.sequence!==0||previous?.before!==null)throw fail('CORRUPT_MEMBER_VERSION');
     if(m.boundary){const ref=values.get(previous.value);if(m.boundary.value!==previous.value||m.boundary.tree!==ref.key||m.boundary.rootHash!==(ref.manifest.root?.hash??null))throw fail('CORRUPT_BOUNDARY_SNAPSHOT');}
     if(m.source&&!m.boundary&&previous.value!==m.sourceVersion.value)throw fail('CORRUPT_SOURCE_VERSION');
     for(const snap of m.snapshots??[]){const v=rows.find(v=>v.id===snap.version),ref=v&&values.get(v.value);if(!v||v.value!==snap.value||ref.key!==snap.tree||(ref.manifest.root?.hash??null)!==snap.rootHash)throw fail('CORRUPT_SNAPSHOT');}
    }
   }
  }
  for(const w of body.dirty){if(!values.has(w.value)||w.baseVersion?.id!==w.base)throw fail('CORRUPT_WORK');await version(w.baseVersion,w.member);}
  const legacyBlocks=body.legacy?await validateLegacyBackup(body.legacy):[];
  const required=requiredBlocks(body.values,legacyBlocks),local=new Map(body.localBlocks.map(row=>[row.key,row])),baseData=new Map((base?.body.localBlocks??[]).map(row=>[row.key,row])),missing=new Map((body.missing??[]).map(row=>[row.key,row]));
   if(body.missing!==undefined&&(!Array.isArray(body.missing)||body.missing.length!==missing.size)||local.size!==body.localBlocks.length)throw fail('INVALID_BACKUP_MANIFEST');
   const exact=(a,b)=>a?.hash===b.hash&&a.size===b.size;
   const byKey=new Map(required.map(r=>[r.key,r]));for(const row of [...local.values(),...missing.values()])if(!byKey.has(row.key)||!exact(row,byKey.get(row.key)))throw fail('INVALID_BACKUP_MANIFEST');
  if(body.kind==='DIFF'&&(!base||base.body.id!==body.base||base.body.kind!=='FULL'||base.pool.mountId!==pool.mountId))throw fail('FULL_BACKUP_REQUIRED');
  const verifiedThisPass=new Set();
  await runBounded(required,concurrency,async row=>{
   await onBlock();const isLocal=local.has(row.key),source=isLocal?local:baseData,found=source.get(row.key);
   if(missing.has(row.key)){if(found||!exact(missing.get(row.key),row))throw fail('INVALID_BACKUP_MANIFEST');return;}
   if(!exact(found,row))throw fail('MISSING_BACKUP_DATA');
   if(metadataOnly)return;
   if(verifiedBlocks&&(isLocal?verifiedBlocks.local?.has(row.key):verifiedBlocks.base?.has(row.key))){verifiedThisPass.add(row.key);return;}
   await verifyData(await retryBlockIO(()=>(isLocal?pool:base.pool).read(row.key)),row);
   verifiedThisPass.add(row.key);
  });
  const baseEntry={body,pool,localBlocksMap:local},baseObj=base?{...base,localBlocksMap:base.localBlocksMap??baseData}:null;
  for(const ref of body.values)if(!metadataOnly&&!ref.key.startsWith('tree:')&&!requiredBlocks([ref]).some(r=>missing.has(r.key))){
   if(verifiedBlocks&&requiredBlocks([ref]).every(r=>verifiedThisPass.has(r.key)))continue;
   const refByKey=new Map(requiredBlocks([ref]).map(row=>[row.key,row]));
   const data=await readBlockTree(ref.manifest,async key=>{await onBlock();return physicalBlock(refByKey.get(key),baseEntry,baseObj);});
   if(await blobDigest(data)!==ref.key)throw fail('HASH_MISMATCH');
  }
  if(!metadataOnly&&body.legacy&&!missing.size&&!verifiedBlocks)await verifyLegacyBlobIds(body.legacy,async row=>{await onBlock();return physicalBlock(row,baseEntry,baseObj);});
  return {blocks:required.length,files:body.docs.length,missing:[...missing.values()],available:required.length-missing.size,corruptMeta:body.corruptMeta??[]};
 }
 async function create(kind='FULL',{includeDirty=false,automatic=false,onProgress=()=>{},expectedMount,latestOnly,concurrency}={}){
  ensure();if(active)throw fail('BACKUP_BUSY');if(!['FULL','DIFF'].includes(kind))throw fail('INVALID_BACKUP_KIND');
  const ioConcurrency=concurrency??policy?.().localBackupConcurrency??2;
  const id=crypto.randomUUID();let succeeded=false;
  active=(async()=>{
   let capture,writtenBytes=0;
   try{
    const mount=await mountState();if(mount.status!=='mounted')throw fail('MOUNT_REQUIRED');if(expectedMount&&(mount.mountId!==expectedMount.id||(mount.binding??null)!==expectedMount.binding))throw fail('MOUNT_CHANGED');capture=await it.captureBackup({id,kind,includeDirty,automatic,mountId:mount.mountId??undefined,binding:mount.binding,latestOnly:latestOnly??!!mount.mountId});
    const {record}=capture,corruptMeta=[...(capture.corruptMeta??[])],affected=new Set(corruptMeta.map(x=>x.path).filter(Boolean));
    const base=record.base?await metadata(await it.getBackup(record.base)):null;
    const verifiedBase=new Set();
    if(base){await validate(base.body,base.pool,null,()=>it.touchBackup(id),{concurrency:ioConcurrency});for(const r of base.body.localBlocks)verifiedBase.add(r.key);}
    const pool=await folder.openBackup(record.kind,id,{create:true,mountId:record.mountId}),values=[],badValues=new Set();if(record.binding!==undefined&&pool.binding!==record.binding)throw fail('MOUNT_CHANGED');
    for(const value of record.documentPins??record.pins){
     ensure();
     try{const ref=await documentRef(it,value);values.push({...ref,data:await it.get('values',value)});}
     catch(e){if(!metaUnavailable(e))throw e;badValues.add(value);corruptMeta.push({value,kind:'VALUE_OR_MANIFEST',code:typeof e.code==='string'?e.code:e.message??e.name});}
    }
    const refsByValue=new Map(values.map(v=>[v.value,v]));
    const docs=[],badPaths=new Set();
    for(const doc of capture.docs){
     const broken=doc.members.some(m=>m.history.some(v=>badValues.has(v.value)||!refsByValue.has(v.value))||(record.scope!=='account-latest'&&m.sourceVersion&&badValues.has(m.sourceVersion.value)));
     if(broken){badPaths.add(doc.path);affected.add(doc.path);corruptMeta.push({path:doc.path,kind:'VALUE_OR_MANIFEST',code:'CORRUPT_VALUE'});continue;}
     if(record.scope==='account-latest')for(const m of doc.members){
      const ref=refsByValue.get(m.version.value);
      m.boundary={version:m.version.id,value:m.version.value,tree:ref.key,rootHash:ref.manifest.root?.hash??null,time:record.time,kind:'boundary'};
      if(m.sourceVersion&&!refsByValue.has(m.sourceVersion.value))m.sourceVersion={...m.sourceVersion,metadataOnly:true};
     }
     docs.push(doc);
    }
    const dirty=[];
    for(const w of capture.dirty){
     if(badPaths.has(w.path)||badValues.has(w.value)||badValues.has(w.baseVersion?.value)){affected.add(w.path);corruptMeta.push({path:w.path,member:w.member,kind:'DIRTY_VALUE',code:'CORRUPT_VALUE'});continue;}
     dirty.push(w);
    }
    const legacyCapture=capture.legacy?await prepareLegacyBackup(it,capture.legacy,base?.body.legacy):null;
    const required=requiredBlocks(values,legacyCapture?.blocks??[]),baseRows=new Map((base?.body.localBlocks??[]).map(row=>[row.key,row])),localBlocks=[],missing=[],verifiedLocal=new Set();
    let checked=0;onProgress({phase:'write',done:0,total:required.length});
    await runBounded(required,ioConcurrency,async row=>{
     ensure();await it.touchBackup(id);const previous=baseRows.get(row.key);
     if(previous?.hash===row.hash&&previous.size===row.size){onProgress({phase:'write',done:++checked,total:required.length});return;}
     let data;try{data=legacyCapture?.localData?.get(row.key)??await it.readBlock(row.key);if(!data)throw fail('MISSING_DATA');await verifyData(data,row);}
     catch(e){if(!readUnavailable(e))throw e;missing.push({...row,code:typeof e.code==='string'?e.code:e.name==='Error'?e.message:e.name,...(e.sourceId?{sourceId:e.sourceId}:{})});onProgress({phase:'write',done:++checked,total:required.length});return;}
     await retryBlockIO(()=>pool.write(row.key,data));writtenBytes+=row.size;await verifyData(await retryBlockIO(()=>pool.read(row.key)),row);
     verifiedLocal.add(row.key);localBlocks.push(row);onProgress({phase:'write',done:++checked,total:required.length});
    });
    localBlocks.sort((a,b)=>a.key.localeCompare(b.key));missing.sort((a,b)=>a.key.localeCompare(b.key));
    const missingKeys=new Set(missing.map(r=>r.key)),missingValues=new Set(missingKeys.size?values.filter(v=>requiredBlocks([v]).some(r=>missingKeys.has(r.key))).map(v=>v.value):[]),dirtyPaths=new Set(dirty.filter(w=>missingValues.has(w.value)||missingValues.has(w.baseVersion.value)).map(w=>w.path));
    for(const f of docs)if(f.members.some(m=>m.history.some(v=>missingValues.has(v.value))||missingValues.has(m.sourceVersion?.value))||dirtyPaths.has(f.path))affected.add(f.path);
    if(legacyCapture&&missingKeys.size){const legacy=legacyCapture.legacy,missingBlobs=new Set(legacy.blobs.filter(b=>requiredBlocks([{manifest:b.manifest}]).some(r=>missingKeys.has(r.key))).map(b=>b.key)),bad=new Set(legacy.values.filter(v=>[...blobRefs(v.data)].some(k=>missingBlobs.has(k))).map(v=>v.value));for(const [path,v] of legacy.refs)if(bad.has(v))affected.add('cluster/local/'+path);}
    const body={schemaVersion:record.scope==='account-latest'?3:2,owner:it.scope,id,kind:record.kind,base:record.base,time:record.time,counter:record.counter,scope:record.scope,captureHead:record.captureHead,docs,dirty,values,localBlocks,missing,affectedPaths:[...affected].sort(),...(corruptMeta.length?{corruptMeta}:{}),...(legacyCapture?{legacy:legacyCapture.legacy}:{})};
    const hash=await sha256(JSON.stringify(body)),json=new Blob([JSON.stringify({hash,body})],{type:'application/json'});
    await pool.write('manifest.json',json);writtenBytes+=json.size;const reread=JSON.parse(await (await pool.read('manifest.json')).text());
    if(reread.hash!==hash||await sha256(JSON.stringify(reread.body))!==hash)throw fail('BACKUP_HASH_MISMATCH');
    onProgress({phase:'verify'});await validate(reread.body,pool,base,()=>it.touchBackup(id),{verifiedBlocks:{local:verifiedLocal,base:verifiedBase},concurrency:ioConcurrency});ensure();await it.touchBackup(id);
    const localBlockKeys=localBlocks.map(r=>r.key);
    const result=await it.publishBackup(id,{hash,bytes:localBlocks.reduce((n,r)=>n+r.size,0)+json.size,mountId:pool.mountId,files:docs.length,dirtyCount:dirty.length,missing,corruptMeta,affectedPaths:[...affected].sort(),availableBlocks:required.filter(r=>!missingKeys.has(r.key)).map(r=>r.key),localBlockKeys});
    succeeded=result.status==='VALID';onEvent(succeeded?'backup.complete':'backup.partial',{kind:record.kind,bytes:result.bytes,missing:missing.length});if(succeeded)try{await cleanup();}catch{}return result;
   }catch(e){if(capture)await it.failBackup(id,e.code??e.message??e.name,writtenBytes).catch(()=>{});onEvent('backup.failed',{code:e.code??e.name});throw e;}
  })().finally(()=>{active=null;if(succeeded&&!closed)queueMicrotask(()=>{void auto().catch(()=>{});});});
  return active;
 }
 async function withBackup(id,work){
  ensure();const record=await it.getBackup(id);if(!['VALID','PARTIAL'].includes(record?.status))throw fail('BACKUP_NOT_VALID');
  const ids=record.base?[id,record.base]:[id],token=crypto.randomUUID();await it.pinBackupRead(ids,token);let refreshed=Date.now();
  try{
   const entry=await metadata(record),base=record.base?await metadata(await it.getBackup(record.base)):null;
   const touch=async()=>{ensure();if(Date.now()-refreshed>60_000){await it.pinBackupRead(ids,token);refreshed=Date.now();}};
   return await work(entry,base,touch);
  }finally{await it.pinBackupRead(ids,token,{release:true}).catch(()=>{});}
 }
 async function verify(id){return withBackup(id,async(entry,base,touch)=>({id,integrity:coverage(entry.body)==='PARTIAL'?'PARTIAL':'PASS',...await validate(entry.body,entry.pool,base,touch)}));}
 async function previewRestore(id,{metadataOnly=false}={}){
  return withBackup(id,async(entry,base,touch)=>{
   if(coverage(entry.body)==='PARTIAL')throw fail('BACKUP_INCOMPLETE');await validate(entry.body,entry.pool,base,touch,{metadataOnly});
   const currentRows=await it.managedOverview(),current=new Map(currentRows.map(row=>[row.path,row])),target=new Map(entry.body.docs.map(row=>[row.path,row]));
   const added=[],removed=[],changed=[],unchanged=[];
   for(const [path,f] of target){const c=current.get(path);if(!c){added.push(path);continue;}
    const equal=c.id===f.id&&c.main===f.main&&c.members.length===f.members.filter(m=>!m.deletedAt).length&&f.members.filter(m=>!m.deletedAt).every(m=>c.members.some(x=>x.id===m.id&&x.value===m.version.value));
    (equal?unchanged:changed).push(path);
   }
   for(const path of current.keys())if(!target.has(path))removed.push(path);
   let legacySignature=null,legacyChanges=null;if(entry.body.legacy){const {refs:live,meta}=await it.state(),managed=new Set([...(meta.managedPaths??[]),...await it.keys('managedFiles')]),target=new Map(entry.body.legacy.refs),old=new Map([...live].filter(([k])=>!managed.has(k))),next=new Map([...target].filter(([k])=>!(entry.body.legacy.managed??[]).includes(k)));legacySignature=await sha256(JSON.stringify([...old].sort(([a],[b])=>a.localeCompare(b))));legacyChanges={added:[...next.keys()].filter(k=>!old.has(k)),removed:[...old.keys()].filter(k=>!next.has(k)),changed:[...next.keys()].filter(k=>old.has(k)&&old.get(k)!==next.get(k))};}
   return {id,legacySignature,legacyChanges,previewOnly:true,added,removed,changed,unchanged,scope:entry.body.scope??(entry.body.legacy?'account-local':'managed-documents'),expected:currentRows.map(f=>({path:f.path,id:f.id,main:f.main,heads:f.members.map(m=>m.head)})),manifestHash:(await it.getBackup(id)).hash};
  });
 }
 // A deliberately non-destructive recovery path: import one independently
 // validated backup member into a NEW logical document. Existing files are
 // never overwritten, no identity or tombstone rules are bypassed.
 async function extract(id,path,target,{member,signal}={}){
  if(!restoreDocument)throw fail('RESTORE_UNAVAILABLE');
  return withBackup(id,async(entry,base,touch)=>{
   const file=entry.body.docs.find(f=>f.path===path),m=file?.members.find(m=>m.id===(member??file.main));
   if(!m)throw fail('BACKUP_MEMBER_NOT_FOUND');
   const ref=entry.body.values.find(v=>v.value===m.version.value);
   if(!ref||await sha256(JSON.stringify(ref.data))!==ref.value||ref.data[1]!==ref.key||!['blob','tree-blob'].includes(ref.data[0])||ref.data[0]==='tree-blob'&&(ref.data[2]!==ref.manifest.type||ref.data[3]!==ref.manifest.size))throw fail('CORRUPT_VALUE');
   if(entry.body.kind==='DIFF'&&(!base||base.body.id!==entry.body.base||base.body.kind!=='FULL'))throw fail('FULL_BACKUP_REQUIRED');
   await checkTreeKey(ref.key,ref.manifest);await verifyBlockTree(ref.manifest);
   if(m.version.member!==m.id||await sha256(JSON.stringify([m.version.member,m.version.previous,m.version.before,m.version.value,m.version.sequence,m.version.time,m.version.nonce]))!==m.version.id)throw fail('CORRUPT_MEMBER_VERSION');
   const local=new Map(entry.body.localBlocks.map(r=>[r.key,r])),baseData=new Map((base?.body.localBlocks??[]).map(r=>[r.key,r])),parts=[];
   let previous,data;
   for(const piece of pieces(ref.manifest.root)){
    signal?.throwIfAborted();await touch();const h=piece.head;
    if(previous!==h.key){
     const own=local.has(h.key),row=(own?local:baseData).get(h.key);
     if(!row||row.hash!==h.hash||row.size!==h.length)throw fail('MISSING_BACKUP_DATA');
     data=await retryBlockIO(()=>(own?entry.pool:base.pool).read(h.key),{signal});await verifyData(data,row);previous=h.key;
    }
    parts.push(data.slice(piece.offset,piece.offset+piece.length,ref.manifest.type));
   }
   signal?.throwIfAborted();const result=await restoreDocument(target,new Blob(parts,{type:'text/plain'}),{signal});
   return {backup:id,source:path,member:m.id,target,bytes:ref.manifest.size,...result};
  });
 }
 async function physicalBlock(row,entry,base){
  const own=entry.localBlocksMap?.get(row.key)??entry.body.localBlocks.find(x=>x.key===row.key);
  const from=own?entry:base;
  const found=own??base?.localBlocksMap?.get(row.key)??base?.body.localBlocks.find(x=>x.key===row.key);
  if(!found||found.hash!==row.hash||found.size!==row.size||!from)throw fail('MISSING_BACKUP_DATA');const data=await retryBlockIO(()=>from.pool.read(row.key));await verifyData(data,row);return data;
 }
 async function readReferencedBlock(row){return withBackup(row.location.backupId,(entry,base)=>physicalBlock(row,entry,base));}
 async function recoverBlock(row){
  const candidates=it.findBackupsForBlock?await it.findBackupsForBlock(row.key):(await it.listBackups()).filter(x=>['VALID','PARTIAL'].includes(x.status)).sort((a,b)=>b.time-a.time);
  for(const b of candidates)try{
   return await withBackup(b.id,async(entry,base)=>physicalBlock(row,entry,base));
  }catch{}throw fail('MISSING_BACKUP_DATA');
 }
 async function recoverManifest(key){
  for(const b of (await it.listBackups()).filter(x=>['VALID','PARTIAL'].includes(x.status)).sort((a,b)=>b.time-a.time))try{
   const result=await withBackup(b.id,async(entry,base,touch)=>{const ref=entry.body.values.find(v=>v.key===key)??entry.body.legacy?.blobs?.find(v=>v.key===key);if(!ref)throw fail('MISSING_BACKUP_DATA');await checkTreeKey(key,ref.manifest);await verifyBlockTree(ref.manifest);const byKey=new Map(requiredBlocks([ref]).map(row=>[row.key,row]));const load=async key=>{await touch();return physicalBlock(byKey.get(key),entry,base);};if(key.startsWith('tree:')){for(const k of byKey.keys())await load(k);}else if(await blobDigest(await readBlockTree(ref.manifest,load))!==key)throw fail('HASH_MISMATCH');return ref.manifest;});return result;
  }catch{}throw fail('MISSING_BACKUP_DATA');
 }
 async function recoverMemberVersion(id,member){
  for(const b of (await it.listBackups()).filter(x=>['VALID','PARTIAL'].includes(x.status)).sort((a,b)=>b.time-a.time))try{
   return await withBackup(b.id,async(entry)=>{for(const file of entry.body.docs)for(const m of file.members){const v=[m.version,...m.history??[],m.sourceVersion].find(x=>x?.id===id&&x.member===member);if(v&&await sha256(JSON.stringify([v.member,v.previous,v.before,v.value,v.sequence,v.time,v.nonce]))===id)return v;}throw fail('MISSING_BACKUP_DATA');});
  }catch{}throw fail('MISSING_BACKUP_DATA');
 }
 async function recoverValue(hash){
  for(const b of (await it.listBackups()).filter(x=>['VALID','PARTIAL'].includes(x.status)).sort((a,b)=>b.time-a.time))try{
   return await withBackup(b.id,async(entry)=>{const ref=entry.body.values.find(v=>v.value===hash)??entry.body.legacy?.values?.find(v=>v.value===hash);if(!ref||await sha256(JSON.stringify(ref.data))!==hash)throw fail('MISSING_BACKUP_DATA');return ref.data;});
  }catch{}throw fail('MISSING_BACKUP_DATA');
 }
 // Rebuild a lost IDB catalog exclusively from owner-matched, independently
 // verified physical manifests, Fulls first, then Diffs. Invalid directories
 // are reported and never published as valid or used for retention.
 async function rebuildCatalog({finish=true,metadataOnly=false,onProgress=()=>{}}={}){
  ensure();if(!folder.listBackups)throw fail('CATALOG_UNAVAILABLE');const expected=await mountState(),records=[],failed=[],entries=new Map();
  const physical=(await folder.listBackups()).sort((a,b)=>(a.kind==='FULL'?0:1)-(b.kind==='FULL'?0:1));let done=0;
  for(const entry of physical){
   try{const pool=await folder.openBackup(entry.kind,entry.id),json=await pool.read('manifest.json'),m=JSON.parse(await json.text()),body=m.body;
    if(body.owner!==it.scope||body.id!==entry.id||body.kind!==entry.kind||await sha256(JSON.stringify(body))!==m.hash)throw fail('BACKUP_OWNER_OR_HASH_MISMATCH');
    const base=body.base?entries.get(body.base):null;await validate(body,pool,base,undefined,{metadataOnly});entries.set(entry.id,{body,pool});
    const localBlockKeys=body.localBlocks.map(r=>r.key);
    const missingKeys=new Set((body.missing??[]).map(r=>r.key));
    const availableBlocks=requiredBlocks(body.values,legacyBlocks(body.legacy)).filter(r=>!missingKeys.has(r.key)).map(r=>r.key);
    records.push({id:entry.id,kind:entry.kind,base:body.base,time:body.time,counter:body.counter,scope:body.scope,hash:m.hash,status:coverage(body),dataVerification:metadataOnly?'DEFERRED':'VERIFIED',missing:body.missing??[],corruptMeta:body.corruptMeta??[],affectedPaths:body.affectedPaths??[],mountId:pool.mountId,files:body.docs.length,dirtyCount:body.dirty.length,pins:[],availableBlocks,localBlockKeys,bytes:body.localBlocks.reduce((n,r)=>n+r.size,0)+json.size});
   }catch(e){failed.push({id:entry.id,code:e.code??e.message});}
   onProgress({done:++done,total:physical.length});
  }
  const imported=await it.importBackupCatalog(records);if(finish&&!failed.length)await folder.finishCatalog?.(expected);return {imported,valid:records.filter(r=>r.status==='VALID').length,partial:records.filter(r=>r.status==='PARTIAL').length,failed};
 }
 const jobs=createRestoreJobs(it,{withBackup,validate,physicalBlock,previewRestore,restoreFiles,restoreLegacy,onEvent});
 async function remove(id){
  ensure();const mount=await mountState();if(mount.status!=='mounted')throw fail('MOUNT_REQUIRED');const records=(await it.listBackups()).filter(b=>!mount.mountId||b.mountId===mount.mountId),target=records.find(b=>b.id===id),latest=records.filter(b=>b.status==='VALID'&&b.kind==='FULL').sort((a,b)=>b.time-a.time||b.id.localeCompare(a.id))[0];
  if(!target)throw fail('MOUNT_REQUIRED');
  if(target.status==='VALID'&&target.kind==='FULL'&&latest&&latest.id!==id){await verify(latest.id);const latestDiff=records.filter(b=>b.status==='VALID'&&b.base===latest.id).sort((a,b)=>b.time-a.time||b.id.localeCompare(a.id))[0];if(latestDiff)await verify(latestDiff.id);}
  const group=await it.beginBackupDelete(id,{mountId:mount.mountId??undefined}),removed=[];
  for(const b of group){await folder.removeBackup(b.kind,b.id,b.mountId);await it.finishBackupDelete(b.id);await it.purgeBackupRecord?.(b.id);for(const k of metaCache.keys())if(k.includes(':'+b.id+':'))metaCache.delete(k);removed.push(b.id);}
  return {removed};
 }
 async function measureRecordBytes(b,mount){
  if(mount.status==='mounted'&&folder.measureBackup&&(!mount.mountId||b.mountId===mount.mountId)){
   try{const m=await folder.measureBackup(b.kind,b.id,b.mountId);if(m.exists)return m.bytes;return 0;}catch{}
  }
  return Number.isSafeInteger(b.bytes)&&b.bytes>=0?b.bytes:0;
 }
 async function listOrphanDirs(mount,records){
  if(mount.status!=='mounted'||!folder.listBackups)return [];
  const activeIds=new Set(records.filter(b=>['VALID','PARTIAL','WRITING'].includes(b.status)).map(b=>b.id));
  let entries=[];try{entries=await folder.listBackups();}catch{return [];}
  const orphans=[];
  for(const e of entries){
   if(activeIds.has(e.id))continue;
   if(records.some(b=>b.id===e.id&&['FAILED','DELETING'].includes(b.status)))continue;
   let size=0;try{size=(await folder.measureBackup?.(e.kind,e.id,mount.mountId))?.bytes??0;}catch{}
   orphans.push({...e,bytes:size});
  }
  return orphans;
 }
 const busyWith=(b,tasks,now)=>tasks.some(t=>!['COMPLETE','CANCELLED'].includes(t.status)&&(t.backupId===b.id||t.base===b.id))||Object.values(b.readers??{}).some(t=>t>now);
 async function cleanup({preview=false}={}){
  const mount=await mountState(),settings=await it.backupRetention(),now=Date.now();
  if(mount.status==='mounted')await it.reconcileBackups?.(mount.mountId??undefined,now);
  const allMountRecords=(await it.listBackups()).filter(b=>mount.status==='mounted'&&(!mount.mountId||b.mountId===mount.mountId)).sort((a,b)=>a.time-b.time||a.id.localeCompare(b.id));
  const tasks=await it.listRestoreTasks?.()??[];
  const records=allMountRecords.filter(b=>['VALID','PARTIAL'].includes(b.status));
  const fulls=records.filter(b=>b.status==='VALID'&&b.kind==='FULL'),latest=fulls.at(-1),latestDiff=records.filter(b=>b.status==='VALID'&&b.kind==='DIFF'&&b.base===latest?.id).at(-1);
  const failedTargets=[],partialTargets=[],targets=[];
  let reclaimableBytes=0;
  for(const b of allMountRecords)if(['FAILED','DELETING'].includes(b.status)&&!busyWith(b,tasks,now)){
   const bBytes=await measureRecordBytes(b,mount);reclaimableBytes+=bBytes;
   failedTargets.push(b.id);targets.push(b.id);
  }
  for(const p of records.filter(b=>b.status==='PARTIAL')){
   const superseded=latest&&(latest.time>p.time||(latest.time===p.time&&latest.id!==p.id));
   if(superseded&&!busyWith(p,tasks,now)){partialTargets.push(p.id);reclaimableBytes+=p.bytes??0;targets.push(p.id);}
  }
  const orphanDirs=await listOrphanDirs(mount,allMountRecords);
  for(const o of orphanDirs)reclaimableBytes+=o.bytes;
  let total=records.reduce((n,b)=>n+b.bytes,0),count=fulls.length;
  for(const pId of partialTargets){const p=records.find(x=>x.id===pId);if(p)total-=p.bytes??0;}
  const over=()=>settings.bytes!==null&&total>settings.bytes;
  for(const full of fulls){
   if(full.id===latest?.id||records.some(b=>b.status==='PARTIAL'&&!partialTargets.includes(b.id)&&b.base===full.id))continue;
   const group=records.filter(b=>b.status==='VALID'&&(b.id===full.id||b.base===full.id));
   if(over()||settings.groups!==null&&count>settings.groups||settings.days!==null&&now-Math.max(...group.map(x=>x.time))>settings.days*86_400_000){targets.push(full.id);total-=group.reduce((n,b)=>n+b.bytes,0);count--;}
  }
  for(const diff of records.filter(b=>b.status==='VALID'&&b.kind==='DIFF'&&b.base===latest?.id&&b.id!==latestDiff?.id)){
   if(over()||settings.days!==null&&now-diff.time>settings.days*86_400_000){targets.push(diff.id);total-=diff.bytes;}
  }
  if(preview)return {targets,failedTargets,partialTargets,orphanDirs,remainingBytes:total,reclaimableBytes,overLimit:over(),settings};
  const removed=[],orphanRemoved=[],failed=[];
  for(const id of targets){try{removed.push(...(await remove(id)).removed);}catch(e){failed.push({id,code:e.code??e.message??e.name});}}
  for(const dir of orphanDirs){
   try{
    const fresh=await it.getBackup(dir.id);
    if(fresh&&['VALID','PARTIAL','WRITING'].includes(fresh.status))continue;
    await folder.removeBackup(dir.kind,dir.id,mount.mountId);orphanRemoved.push(dir.id);
   }catch(e){failed.push({id:dir.id,code:e.code??e.message??e.name});}
  }
  const current=await status();return {removed,orphanRemoved,failed,bytes:current.bytes,overLimit:settings.bytes!==null&&current.bytes>settings.bytes,settings};
 }
 async function status(){
  const mount=await mountState(),id=mount.mountId??(mount.status==='mounted'?undefined:null);
  if(mount.status==='mounted')await it.reconcileBackups?.(id);
  const meter=await it.backupMeter(id),records=(await it.listBackups()).filter(b=>id===undefined||b.mountId===id),settings=await it.backupRetention();
  const validBytes=records.filter(b=>b.status==='VALID').reduce((n,b)=>n+b.bytes,0);
  const partialBytes=records.filter(b=>b.status==='PARTIAL').reduce((n,b)=>n+b.bytes,0);
  const failedRecs=records.filter(b=>b.status==='FAILED'),deletingRecs=records.filter(b=>b.status==='DELETING');
  let failedBytes=0;for(const b of [...failedRecs,...deletingRecs])failedBytes+=await measureRecordBytes(b,mount);
  const orphans=await listOrphanDirs(mount,records),orphanBytes=orphans.reduce((n,o)=>n+o.bytes,0);
  const fulls=records.filter(b=>b.status==='VALID'&&b.kind==='FULL').sort((a,b)=>a.time-b.time||a.id.localeCompare(b.id)),latest=fulls.at(-1);
  const supersededPartialBytes=records.filter(b=>b.status==='PARTIAL'&&latest&&(latest.time>b.time||latest.time===b.time&&latest.id!==b.id)).reduce((n,b)=>n+b.bytes,0);
  const bytes=validBytes+partialBytes+failedBytes+orphanBytes;
  return {due:backupDue(meter),meter,mountId:id,valid:records.filter(b=>b.status==='VALID').length,partial:records.filter(b=>b.status==='PARTIAL').length,failed:failedRecs.length,deleting:deletingRecs.length,orphanDirs:orphans.length,validBytes,partialBytes,failedBytes,orphanBytes,reclaimableBytes:failedBytes+orphanBytes+supersededPartialBytes,bytes,retention:settings,overLimit:settings.bytes!==null&&bytes>settings.bytes,scope:'fold-local'};
 }
 async function auto(){if(closed||active||folder.status().status!=='mounted')return;const state=await status(),due=state.due;if(due&&!active&&!(await it.listBackups()).some(b=>b.mountId===state.mountId&&b.status==='PARTIAL'&&b.counter===state.meter.committed))return create(due,{automatic:true});}
 return {create,verify,previewRestore,extract,restore:jobs.restore,tasks:jobs.tasks,retry:jobs.retry,cancel:jobs.cancel,resume:jobs.resume,rebuildCatalog,readReferencedBlock,recoverBlock,recoverManifest,recoverMemberVersion,recoverValue,status,auto,remove,cleanup,retention:settings=>it.backupRetention(settings),list:()=>it.listBackups(),info:id=>it.getBackup(id),async close(){closed=true;metaCache.clear();await jobs.close();await active?.catch(()=>{});}};
}
