import {documentRef} from '../data/document-range.mjs';
import {pieces,verifyBlockTree,checkTreeKey} from '../data/block-tree.mjs';
import {sha256} from '../data/stream.mjs';
import {backupDue} from '../data/delta-meter.mjs';

const fail=code=>Object.assign(Error(code),{code});
function requiredBlocks(values){
 const result=new Map();
 for(const {manifest} of values)for(const p of pieces(manifest.root)){
  const h=p.head,old=result.get(h.key);if(old&&(old.hash!==h.hash||old.size!==h.length))throw fail('CORRUPT_BLOCK_REFERENCE');
  result.set(h.key,{key:h.key,hash:h.hash,size:h.length});
 }
 return [...result.values()].sort((a,b)=>a.key.localeCompare(b.key));
}
async function verifyData(data,row){
 if(!(data instanceof Blob)||data.size!==row.size||await sha256(await data.arrayBuffer())!==row.hash)throw fail('HASH_MISMATCH');
}
export function createLocalBackup(it,folder,{onEvent=()=>{},restoreDocument}={}){
 let active,closed=false;
 const ensure=()=>{if(closed)throw fail('STORAGE_CLOSED');};
 async function metadata(record){
  if(!record||record.status!=='VALID')throw fail('BACKUP_NOT_VALID');
  const pool=await folder.openBackup(record.kind,record.id,{mountId:record.mountId}),blob=await pool.read('manifest.json');
  const manifest=JSON.parse(await blob.text()),body=manifest.body;
  if(manifest.hash!==record.hash||await sha256(JSON.stringify(body))!==manifest.hash||body.id!==record.id||body.kind!==record.kind||body.base!==record.base)throw fail('BACKUP_HASH_MISMATCH');
  return {pool,body};
 }
 async function validate(body,pool,base,onBlock=async()=>{}){
  // Validate the fixed manifests, version records and independent physical data,
  // never fall back to the live IndexedDB or LRF pool.
  const values=new Map();
  for(const ref of body.values){
   if(values.has(ref.value)||await sha256(JSON.stringify(ref.data))!==ref.value||ref.data[1]!==ref.key)throw fail('CORRUPT_VALUE');
   if(!['blob','tree-blob'].includes(ref.data[0])||ref.data[0]==='tree-blob'&&(ref.data[2]!==ref.manifest.type||ref.data[3]!==ref.manifest.size))throw fail('CORRUPT_VALUE');await checkTreeKey(ref.key,ref.manifest);await verifyBlockTree(ref.manifest);values.set(ref.value,ref);
  }
  async function version(v,member){if(!v||v.member!==member||!values.has(v.value)||await sha256(JSON.stringify([v.member,v.previous,v.before,v.value,v.sequence,v.time,v.nonce]))!==v.id)throw fail('CORRUPT_MEMBER_VERSION');}
  for(const file of body.docs){
   if(file.members.filter(m=>m.id===file.main).length!==1)throw fail('INVALID_MAIN_PROJECTION');
   for(const m of file.members){await version(m.version,m.id);if(m.source){if(m.sourceVersion?.id!==m.source.version)throw fail('CORRUPT_SOURCE_VERSION');await version(m.sourceVersion,m.source.member);}}
  }
  for(const w of body.dirty){if(!values.has(w.value)||w.baseVersion?.id!==w.base)throw fail('CORRUPT_WORK');await version(w.baseVersion,w.member);}
  const required=requiredBlocks(body.values),local=new Map(body.localBlocks.map(row=>[row.key,row])),baseData=new Map((base?.body.localBlocks??[]).map(row=>[row.key,row]));
  if(body.kind==='DIFF'&&(!base||base.body.id!==body.base||base.body.kind!=='FULL'))throw fail('FULL_BACKUP_REQUIRED');
  for(const row of required){
   await onBlock();const source=local.has(row.key)?local:baseData,found=source.get(row.key);
   if(!found||found.hash!==row.hash||found.size!==row.size)throw fail('MISSING_BACKUP_DATA');
   await verifyData(await (source===local?pool:base.pool).read(row.key),row);
  }
  return {blocks:required.length,files:body.docs.length};
 }
 async function create(kind='FULL',{includeDirty=false,automatic=false}={}){
  ensure();if(active)throw fail('BACKUP_BUSY');if(!['FULL','DIFF'].includes(kind))throw fail('INVALID_BACKUP_KIND');
  const id=crypto.randomUUID();let succeeded=false;
  active=(async()=>{
   let capture;
   try{
    capture=await it.captureBackup({id,kind,includeDirty,automatic});
    const {record,docs,dirty}=capture,base=record.base?await metadata(await it.getBackup(record.base)):null;
    if(base)await validate(base.body,base.pool,null,()=>it.touchBackup(id));const pool=await folder.openBackup(record.kind,id,{create:true}),values=[];
    for(const value of record.pins){ensure();const ref=await documentRef(it,value);values.push({...ref,data:await it.get('values',value)});}
    const required=requiredBlocks(values),baseRows=new Map((base?.body.localBlocks??[]).map(row=>[row.key,row])),localBlocks=[];
    for(const row of required){
     ensure();await it.touchBackup(id);const previous=baseRows.get(row.key);if(previous?.hash===row.hash&&previous.size===row.size)continue;
     const data=await it.readBlock(row.key);await verifyData(data,row);await pool.write(row.key,data);await verifyData(await pool.read(row.key),row);localBlocks.push(row);
    }
    const body={schemaVersion:1,id,kind:record.kind,base:record.base,time:record.time,counter:record.counter,scope:record.scope,docs,dirty,values,localBlocks};
    const hash=await sha256(JSON.stringify(body)),json=new Blob([JSON.stringify({hash,body})],{type:'application/json'});
    await pool.write('manifest.json',json);const reread=JSON.parse(await (await pool.read('manifest.json')).text());
    if(reread.hash!==hash||await sha256(JSON.stringify(reread.body))!==hash)throw fail('BACKUP_HASH_MISMATCH');
    await validate(reread.body,pool,base,()=>it.touchBackup(id));ensure();await it.touchBackup(id);
    const result=await it.publishBackup(id,{hash,bytes:localBlocks.reduce((n,r)=>n+r.size,0)+json.size,mountId:pool.mountId,files:docs.length,dirtyCount:dirty.length});
    succeeded=true;onEvent('backup.complete',{kind:record.kind,bytes:result.bytes});try{await cleanup();}catch{}return result;
   }catch(e){if(capture)await it.failBackup(id,e.code??e.message??e.name).catch(()=>{});onEvent('backup.failed',{code:e.code??e.name});throw e;}
  })().finally(()=>{active=null;if(succeeded&&!closed)queueMicrotask(()=>{void auto().catch(()=>{});});});
  return active;
 }
 async function withBackup(id,work){
  ensure();const record=await it.getBackup(id);if(record?.status!=='VALID')throw fail('BACKUP_NOT_VALID');
  const ids=record.base?[id,record.base]:[id],token=crypto.randomUUID();await it.pinBackupRead(ids,token);let refreshed=Date.now();
  try{
   const entry=await metadata(record),base=record.base?await metadata(await it.getBackup(record.base)):null;
   const touch=async()=>{ensure();if(Date.now()-refreshed>60_000){await it.pinBackupRead(ids,token);refreshed=Date.now();}};
   return await work(entry,base,touch);
  }finally{await it.pinBackupRead(ids,token,{release:true}).catch(()=>{});}
 }
 async function verify(id){return withBackup(id,async(entry,base,touch)=>({id,integrity:'PASS',...await validate(entry.body,entry.pool,base,touch)}));}
 async function previewRestore(id){
  return withBackup(id,async(entry,base,touch)=>{
   await validate(entry.body,entry.pool,base,touch);
   const current=new Map((await it.managedOverview()).map(row=>[row.path,row])),target=new Map(entry.body.docs.map(row=>[row.path,row]));
   const added=[],removed=[],changed=[],unchanged=[];
   for(const [path,f] of target){const c=current.get(path);if(!c){added.push(path);continue;}
    const equal=c.id===f.id&&c.main===f.main&&c.members.length===f.members.length&&f.members.every(m=>c.members.some(x=>x.id===m.id&&x.value===m.version.value));
    (equal?unchanged:changed).push(path);
   }
   for(const path of current.keys())if(!target.has(path))removed.push(path);
   return {id,previewOnly:true,added,removed,changed,unchanged,scope:'managed-documents',note:'Exact-set mutation is not yet implemented; use extract to recover one member to a new path.'};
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
     data=await (own?entry.pool:base.pool).read(h.key);await verifyData(data,row);previous=h.key;
    }
    parts.push(data.slice(piece.offset,piece.offset+piece.length,ref.manifest.type));
   }
   signal?.throwIfAborted();const result=await restoreDocument(target,new Blob(parts,{type:'text/plain'}),{signal});
   return {backup:id,source:path,member:m.id,target,bytes:ref.manifest.size,...result};
  });
 }
 async function remove(id){
  ensure();const records=await it.listBackups(),target=records.find(b=>b.id===id),latest=records.filter(b=>b.status==='VALID'&&b.kind==='FULL').sort((a,b)=>b.time-a.time||b.id.localeCompare(a.id))[0];
  if(target?.kind==='FULL'&&latest&&latest.id!==id){await verify(latest.id);const latestDiff=records.filter(b=>b.status==='VALID'&&b.base===latest.id).sort((a,b)=>b.time-a.time||b.id.localeCompare(a.id))[0];if(latestDiff)await verify(latestDiff.id);}
  const group=await it.beginBackupDelete(id),removed=[];
  for(const b of group){await folder.removeBackup(b.kind,b.id,b.mountId);await it.finishBackupDelete(b.id);removed.push(b.id);}
  return {removed};
 }
 async function cleanup({preview=false}={}){
  const settings=await it.backupRetention(),records=(await it.listBackups()).filter(b=>b.status==='VALID').sort((a,b)=>a.time-b.time||a.id.localeCompare(b.id));
  const fulls=records.filter(b=>b.kind==='FULL'),latest=fulls.at(-1),latestDiff=records.filter(b=>b.kind==='DIFF'&&b.base===latest?.id).at(-1),targets=[];
  let total=records.reduce((n,b)=>n+b.bytes,0),count=fulls.length;
  const over=()=>settings.bytes!==null&&total>settings.bytes;
  for(const full of fulls){
   if(full.id===latest?.id)continue;const group=records.filter(b=>b.id===full.id||b.base===full.id);
   if(over()||settings.groups!==null&&count>settings.groups||settings.days!==null&&Date.now()-Math.max(...group.map(x=>x.time))>settings.days*86_400_000){targets.push(full.id);total-=group.reduce((n,b)=>n+b.bytes,0);count--;}
  }
  for(const diff of records.filter(b=>b.kind==='DIFF'&&b.base===latest?.id&&b.id!==latestDiff?.id)){
   if(over()||settings.days!==null&&Date.now()-diff.time>settings.days*86_400_000){targets.push(diff.id);total-=diff.bytes;}
  }
  if(preview)return {targets,remainingBytes:total,overLimit:over(),settings};
  const removed=[],failed=[];for(const id of targets){try{removed.push(...(await remove(id)).removed);}catch(e){failed.push({id,code:e.code??e.message??e.name});}}
  const current=await status();return {removed,failed,bytes:current.bytes,overLimit:settings.bytes!==null&&current.bytes>settings.bytes,settings};
 }
 async function status(){const {meta}=await it.state({metadataOnly:true}),records=await it.listBackups(),settings=await it.backupRetention(),bytes=records.filter(b=>b.status==='VALID').reduce((n,b)=>n+b.bytes,0);return {due:backupDue(meta.deltaMeter),meter:meta.deltaMeter??{},valid:records.filter(b=>b.status==='VALID').length,bytes,retention:settings,overLimit:settings.bytes!==null&&bytes>settings.bytes,scope:'managed-documents'};}
 async function auto(){if(closed||active||folder.status().status!=='mounted')return;const due=(await status()).due;if(due&&!active)return create(due,{automatic:true});}
 return {create,verify,previewRestore,extract,status,auto,remove,cleanup,retention:settings=>it.backupRetention(settings),list:()=>it.listBackups(),info:id=>it.getBackup(id),async close(){closed=true;await active?.catch(()=>{});}};
}
