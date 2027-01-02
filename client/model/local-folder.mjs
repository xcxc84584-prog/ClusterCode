import {sha256} from '../data/stream.mjs';
// One active write destination. Rebinding preserves prior explicitly selected
// sources for reading immutable data; unmount removes all source access.
const fail=(code,sourceId)=>Object.assign(Error(code),{code,...(sourceId?{sourceId}:{})});
const permission={mode:'readwrite'};
const markerName='mount.json';
const dedicated=/^ClusterCode-([a-f0-9-]{36})$/;
const code=e=>typeof e.code==='string'?e.code:e.name;
const sameFolder=async(a,b)=>{if(a===b)return true;try{return !!await a?.isSameEntry?.(b);}catch{return false;}};
const damaged=e=>['NotFoundError','TypeMismatchError','MOUNT_IDENTITY_MISMATCH','MOUNT_DATA_MISSING'].includes(code(e));
async function marker(folder){
 const file=await (await folder.getFileHandle(markerName)).getFile();
 if(file.size>2048)throw fail('MOUNT_IDENTITY_MISMATCH');
 try{return JSON.parse(await file.text());}catch{throw fail('MOUNT_IDENTITY_MISMATCH');}
}
async function verify(record){
 const folder=record.direct?record.handle:await record.handle.getDirectoryHandle(record.directory);
 const value=await marker(folder);
 if(value?.schemaVersion!==1||value.id!==record.id||record.owner!==undefined&&value.owner!==record.owner)throw fail('MOUNT_IDENTITY_MISMATCH');
 return folder;
}
export function createLocalFolder(it,{picker=globalThis.showDirectoryPicker?.bind(globalThis),onChange=()=>{},onBindingChange=()=>{}}={}){
 let record,state={status:'loading'},busy=false,closed=false,checking,refreshPending=false,operation=0;
 const manifestCheckCache=new Map();
 async function runBatch(items,limit,fn){
  let i=0;const workers=Array.from({length:Math.min(limit,items.length)},async()=>{while(i<items.length){const item=items[i++];await fn(item);}});
  await Promise.all(workers);
 }
 const update=(status,code)=>{state={status,name:record?.handle?.name??null,mountId:record?.id??null,code,binding:record?.binding};if(!closed)try{onChange({...state});}catch{}return {...state};};
 const publish=async(previous,next,fault)=>{
  assertOpen();await it.setMount(previous?.id??null,next,{binding:previous?.binding??null,fault});record=next;manifestCheckCache.clear();
  try{onBindingChange();}catch{}
 };
 function assertOpen(){if(closed)throw fail('STORAGE_CLOSED');}
 async function invalidate(current,e){
  if(!current||!damaged(e))return;
  try{await publish(current,null,code(e));update(picker?'unmounted':'unsupported',code(e));}
  catch(error){if(error.code!=='MOUNT_CONFLICT')throw error;record=await it.getMount();update(record?'unavailable':picker?'unmounted':'unsupported',record?'MOUNT_CHANGED':await it.getMountFault?.());}
 }
 async function validated(current){
  try{return await verify(current);}catch(e){await invalidate(current,e);throw e;}
 }
 // Inspect committed references, not file bodies. Missing or truncated data is
 // detected on startup/focus; hashes are still checked on each actual read.
 // Repeated non-deep checks skip re-hashing unchanged manifest.json files.
 async function checkRefs(current,root,{deep=false}={}){
  const refs=await it.mountRefs?.(current.id);if(!refs)return;
  if(refs.blocks.length){
   const pool=await root.getDirectoryHandle('blocks');
   await runBatch(refs.blocks,4,async row=>{const file=await (await pool.getFileHandle(row.key+'.bin')).getFile();if(file.size!==row.size)throw fail('MOUNT_DATA_MISSING');});
  }
  if(refs.backups.length){
   const backups=await root.getDirectoryHandle('backups');
   await runBatch(refs.backups,4,async row=>{
    const group=await backups.getDirectoryHandle(row.kind.toLowerCase()),dir=await group.getDirectoryHandle(row.id);
    const manifest=await (await dir.getFileHandle('manifest.json')).getFile();
    const cacheKey=current.id+':'+(current.binding??'')+':'+row.id;
    const cached=manifestCheckCache.get(cacheKey);
    let localBlocks;
    if(!deep&&cached&&cached.hash===row.hash&&cached.size===manifest.size&&typeof manifest.lastModified==='number'&&cached.lastModified===manifest.lastModified){
     localBlocks=cached.localBlocks;
    }else{
     let saved;try{saved=JSON.parse(await manifest.text());}catch{throw fail('MOUNT_DATA_MISSING');}
     if(saved.hash!==row.hash||await sha256(JSON.stringify(saved.body))!==row.hash||!Array.isArray(saved.body?.localBlocks))throw fail('MOUNT_DATA_MISSING');
     localBlocks=saved.body.localBlocks.map(b=>({key:b.key,size:b.size}));
     if(manifestCheckCache.size>=128)manifestCheckCache.delete(manifestCheckCache.keys().next().value);
     manifestCheckCache.set(cacheKey,{hash:row.hash,size:manifest.size,lastModified:manifest.lastModified,localBlocks});
    }
    if(localBlocks.length&&row.dataVerification!=='DEFERRED'){
     const data=await dir.getDirectoryHandle('blocks');
     await runBatch(localBlocks,4,async block=>{
      if(!/^[a-f0-9-]{36}$/.test(block.key)||!Number.isSafeInteger(block.size)||block.size<0)throw fail('MOUNT_DATA_MISSING');
      if((await (await data.getFileHandle(block.key+'.bin')).getFile()).size!==block.size)throw fail('MOUNT_DATA_MISSING');
     });
    }
   });
  }
 }
 async function inspect(current,{deep=false}={}){
  const root=await verify(current);
  try{await checkRefs(current,root,{deep});}catch(e){if(deep||!damaged(e))throw e;await checkRefs(current,root,{deep:true});}
 }
 function release(){busy=false;if(refreshPending&&!closed){refreshPending=false;void check().catch(()=>{});}}
 async function check({claimPrompt=false,deep=false}={}){
  assertOpen();if(busy){refreshPending=true;return {...state};}if(checking)return checking;
  const epoch=operation,live=()=>!closed&&!busy&&epoch===operation;let candidate;
  const job=(async()=>{
   try{
    candidate=await it.getMount();if(!live())return {...state};record=candidate;
    if(!candidate){const fault=await it.getMountFault?.();return live()?update(picker?'unmounted':'unsupported',fault):{...state};}
    // Expose disconnect/rebind before asynchronous filesystem validation.
    if(state.mountId!==candidate.id||state.binding!==candidate.binding||state.status==='loading')update('checking');
    if(typeof candidate.handle?.queryPermission!=='function')return update('unsupported');
    if(await candidate.handle.queryPermission(permission)!=='granted'){
     if(!live())return {...state};const result=update('permission-required');
     if(claimPrompt&&await it.claimMountPrompt(candidate.id)&&live())result.prompt=true;
     return result;
    }
    await inspect(candidate,{deep});if(!live())return {...state};
    const current=await it.getMount();if(!live())return {...state};
    if(current?.id!==candidate.id||(current?.binding??null)!==(candidate.binding??null)){record=current;refreshPending=!!current;return update(record?'checking':picker?'unmounted':'unsupported','MOUNT_CHANGED');}
    if(candidate.owner!==undefined&&!candidate.binding){await publish(candidate,{...candidate,binding:crypto.randomUUID()});}
    if(!live())return {...state};await it.clearMountPrompt(candidate.id);return live()?update(candidate.needsCatalog?'catalog-required':'mounted'):{...state};
   }catch(e){if(!live())return {...state};if(candidate&&damaged(e)){await invalidate(candidate,e);return {...state};}return update('unavailable',code(e));}
  })();checking=job;try{return await job;}finally{if(checking===job){checking=null;if(refreshPending&&!busy&&!closed){refreshPending=false;void check().catch(()=>{});}}}
 }
 // Discover only the explicitly selected parent's immediate repositories.
 async function discover(handle){
  const owned=[],foreign=[],invalid=[];
  for await(const child of handle.values()){
   if(child.kind!=='directory'||!dedicated.test(child.name))continue;
   try{
    const value=await marker(child);
    if(value?.schemaVersion!==1||value.id!==dedicated.exec(child.name)[1])throw fail('MOUNT_IDENTITY_MISMATCH');
    if(value.owner!==it.scope){foreign.push(child.name);continue;}
    let hasBackups=false;
    try{await child.getDirectoryHandle('backups');hasBackups=true;}catch(e){if(e.name!=='NotFoundError')throw e;}
    owned.push({id:value.id,directory:child.name,hasBackups});
   }catch(e){if(!damaged(e))throw e;invalid.push(child.name);}
  }
  if(owned.length>1){
   const backed=owned.filter(x=>x.hasBackups);
   if(backed.length===1)return backed[0]; // empty duplicate from an older release
   throw fail('MOUNT_SELECTION_REQUIRED');
  }
  if(owned.length)return owned[0];
  if(invalid.length)throw fail('MOUNT_IDENTITY_MISMATCH');
  if(foreign.length)throw fail('MOUNT_OWNER_MISMATCH');
  return null;
 }
 async function bind(adoptOnly=false){
  assertOpen();if(busy)throw fail('MOUNT_BUSY');if(!picker)throw fail('MOUNT_UNSUPPORTED');
  // Start the picker in the user's gesture. Cancellation does not alter the
  // current binding. Validation precedes the one atomic replacement.
  busy=true;++operation;checking=null;
  try{
   const handle=await picker({mode:'readwrite'});assertOpen();
   const bindSelected=async()=>{const previous=await it.getMount();
   if(handle?.kind!=='directory'||await handle.queryPermission(permission)!=='granted')throw fail('MOUNT_PERMISSION_REQUIRED');
   const existing=dedicated.exec(handle.name);let next;
   if(existing){
    const value=await marker(handle);
    if(value?.schemaVersion!==1||!existing||value.id!==existing[1]||value.owner!==it.scope||!it.scope)throw fail('MOUNT_OWNER_MISMATCH');
    next={id:value.id,directory:handle.name,handle,direct:true,prompted:false,owner:it.scope,needsCatalog:previous?.id===value.id&&previous.needsCatalog||!(await it.mountRefs?.(value.id))?.backups?.length,binding:crypto.randomUUID(),...(previous?.id===value.id?{sources:previous.sources??[]}: {})};
   }else if(previous&&!previous.direct&&(previous.owner===undefined||previous.owner===it.scope)&&await sameFolder(handle,previous.handle)){
    // Selecting the same parent must not silently allocate a different mount
    // identity. Fence existing writers while preserving the verified location.
    next={...previous,handle,prompted:false,binding:crypto.randomUUID()};
   }else{
     const historical=(previous?.sources??[]).filter(x=>!x.direct);let known;
     for(const source of historical)if(await sameFolder(source.handle,handle)){known=source;break;}
     if(known){next={...known,handle,owner:it.scope,prompted:false,binding:crypto.randomUUID()};}
     else{
     const found=it.scope?await discover(handle):null;
     if(found){
      const {hasBackups,...identity}=found;
      next={...identity,handle,prompted:false,owner:it.scope,binding:crypto.randomUUID(),needsCatalog:hasBackups&&!(await it.mountRefs?.(found.id))?.backups?.length};
     }else{
      if(adoptOnly)throw fail('MOUNT_SOURCE_REQUIRED');
      const id=crypto.randomUUID(),directory='ClusterCode-'+id,folder=await handle.getDirectoryHandle(directory,{create:true});
      const file=await folder.getFileHandle(markerName,{create:true}),writer=await file.createWritable();
      try{await writer.write(JSON.stringify({schemaVersion:1,id,owner:it.scope}));await writer.close();}catch(e){await writer.abort().catch(()=>{});throw e;}
      next={id,directory,handle,prompted:false,owner:it.scope,binding:crypto.randomUUID()};
     }
     }
    }
   // A new write destination does not make previously relocated bytes disappear.
   // Keep the prior explicitly selected handles, without retaining nested records.
   if(previous&&it.scope&&previous.owner===it.scope&&next.owner===it.scope&&next.id!==previous.id){
    const sources=[...(previous.sources??[]),{id:previous.id,directory:previous.directory,handle:previous.handle,direct:!!previous.direct}];
    next.sources=[];
    for(const source of sources){
     let duplicate=false;for(const other of [next,...next.sources]){if(await sameFolder(source.handle,other.handle)){duplicate=true;break;}}
     if(!duplicate)next.sources.push(source);
    }
   }
   try{await inspect(next);}catch(e){if(previous?.id===next.id&&damaged(e))await invalidate(previous,e);throw e;}await publish(previous,next);return update(next.needsCatalog?'catalog-required':'mounted');
   };
   return globalThis.navigator?.locks&&it.scope?await navigator.locks.request('cc-mount:'+it.scope,bindSelected):await bindSelected();
  }catch(e){if(e.name==='AbortError')return {...state};if(!record)update(picker?'unmounted':'unsupported',code(e));throw e;}
  finally{release();}
 }
 const mount=()=>bind(),adopt=()=>bind(true);
 async function unmount(){
  assertOpen();if(busy)throw fail('MOUNT_BUSY');busy=true;++operation;checking=null;
  try{const previous=await it.getMount();if(previous)await publish(previous,null);else record=null;return update(picker?'unmounted':'unsupported');}
  finally{release();}
 }
 async function recover(){
  assertOpen();if(busy)throw fail('MOUNT_BUSY');if(!record?.handle?.requestPermission)throw fail('MOUNT_UNSUPPORTED');
  busy=true;++operation;checking=null;const previous=record;
  try{
   if(await previous.handle.requestPermission(permission)!=='granted')return update('permission-required');
   await inspect(previous);const current=await it.getMount();if(current?.id!==previous.id||(current?.binding??null)!==(previous.binding??null))throw fail('MOUNT_CHANGED');
   assertOpen();await it.clearMountPrompt(previous.id);return update(previous.needsCatalog?'catalog-required':'mounted');
  }catch(e){if(damaged(e))await invalidate(previous,e);else update('unavailable',code(e));throw e;}
  finally{release();}
 }
 // Every physical access revalidates the persisted mount ID and permission.
 // No caller may supply arbitrary relative paths; this is the isolated LRF pool.
 async function pool(mountId,create){
  assertOpen();const current=await it.getMount();if(!current)throw fail('MOUNT_REQUIRED');
  if(mountId&&current.id!==mountId)throw fail('MOUNT_REQUIRED');if(create&&current.needsCatalog)throw fail('BACKUP_CATALOG_REQUIRED');
  if(await current.handle.queryPermission(permission)!=='granted')throw fail('MOUNT_PERMISSION_REQUIRED');
  const root=await validated(current),directory=await root.getDirectoryHandle('blocks',{create});return {mountId:current.id,binding:current.binding,current,directory};
 }
 const name=row=>{if(!/^[a-f0-9-]{36}$/.test(row.key)||! /^[a-f0-9]{64}$/.test(row.hash))throw fail('INVALID_BLOCK_KEY');return row.key+'.bin';};
 // Rebinding changes the destination, not the identity of immutable bytes.
 // A source is only a directory the account explicitly selected before or now.
 async function readHistorical(current,row){
  const sourceId=row.location.mountId;
   if(row.location.binding!==undefined)throw fail('MOUNT_CHANGED');
  if(!/^[a-f0-9-]{36}$/.test(sourceId)||!it.scope||current.owner!==it.scope)throw fail('MOUNT_SOURCE_REQUIRED',sourceId);
  if(await current.handle.queryPermission(permission)!=='granted')throw fail('MOUNT_PERMISSION_REQUIRED');
  await validated(current);
  let damagedSource=false;
  for(const source of [current,...current.sources??[]]){
   if(source.direct&&source.id!==sourceId)continue;
   let data;
   try{
    if(await source.handle.queryPermission(permission)!=='granted')continue;
    const root=source.direct?source.handle:await source.handle.getDirectoryHandle('ClusterCode-'+sourceId),value=await marker(root);
    if(value?.schemaVersion!==1||value.id!==sourceId||value.owner!==it.scope)continue;
    data=await (await (await root.getDirectoryHandle('blocks')).getFileHandle(name(row))).getFile();
    if(data.size!==row.size||await sha256(await data.arrayBuffer())!==row.hash){damagedSource=true;continue;}
   }catch(e){if(damaged(e)){if(e.code==='MOUNT_IDENTITY_MISMATCH')damagedSource=true;continue;}if(e.name==='NotAllowedError')continue;throw e;}
   const live=await it.getMount();if(live?.id!==current.id||(live?.binding??null)!==(current.binding??null))throw fail('MOUNT_CHANGED');
   return data;
  }
  throw fail(damagedSource?'MOUNT_SOURCE_DAMAGED':'MOUNT_SOURCE_REQUIRED',sourceId);
 }
 async function readBlock(row){
  const current=await it.getMount();
  if(current&&row.location?.mountId&&row.location.mountId!==current.id)return readHistorical(current,row);
  try{const found=await pool(row.location?.mountId,false);if(row.location?.binding!==undefined&&found.binding!==row.location.binding)throw fail('MOUNT_CHANGED');
   const data=await (await found.directory.getFileHandle(name(row))).getFile();
   if(data.size!==row.size||await sha256(await data.arrayBuffer())!==row.hash)throw fail('HASH_MISMATCH');return data;
  }catch(e){if(current&&(!row.location?.mountId||row.location.mountId===current.id)&&(e.code==='HASH_MISMATCH'||e.name==='NotFoundError'))await invalidate(current,fail('MOUNT_DATA_MISSING'));throw e;}
 }
 async function writeBlock(row,data){
  if(!(data instanceof Blob)||data.size!==row.size||await sha256(await data.arrayBuffer())!==row.hash)throw fail('HASH_MISMATCH');
  const {directory,mountId,binding}=await pool(null,true),handle=await directory.getFileHandle(name(row),{create:true});
  const existing=await handle.getFile();
  if(existing.size!==row.size||await sha256(await existing.arrayBuffer())!==row.hash){
   const writer=await handle.createWritable();try{await writer.write(data);await writer.close();}catch(e){await writer.abort().catch(()=>{});throw e;}
  }
  const location={mountId,binding,pool:'blocks'};await readBlock({...row,location});return location;
 }
 async function listBlocks(){
  let found;try{found=await pool(null,false);}catch(e){if(e.name==='NotFoundError')return [];throw e;}
  const result=[];for await(const [filename,entry] of found.directory.entries())if(entry.kind==='file'&&/^[a-f0-9-]{36}\.bin$/.test(filename))result.push({key:filename.slice(0,-4),mountId:found.mountId});
  return result;
 }
 async function removeBlock({key,mountId}){
  if(!/^[a-f0-9-]{36}$/.test(key)||!mountId)throw fail('INVALID_BLOCK_KEY');
  const {directory}=await pool(mountId,false);
  try{await directory.removeEntry(key+'.bin');}catch(e){if(e.name!=='NotFoundError')throw e;}
 }
 async function resolveSourceRoot(current,mountId){
  if(current.id===mountId)return {root:await validated(current),historical:false};
  if(!/^[a-f0-9-]{36}$/.test(mountId)||!it.scope||current.owner!==it.scope)throw fail('MOUNT_REQUIRED');
  for(const source of [current,...current.sources??[]]){
   if(source.direct&&source.id!==mountId)continue;
   try{
    if(await source.handle.queryPermission(permission)!=='granted')continue;
    const root=source.direct?source.handle:await source.handle.getDirectoryHandle('ClusterCode-'+mountId);
    const value=await marker(root);
    if(value?.schemaVersion===1&&value.id===mountId&&value.owner===it.scope)return {root,historical:true};
   }catch(e){if(damaged(e)||e.name==='NotAllowedError')continue;throw e;}
  }
  throw fail('MOUNT_REQUIRED');
 }
 async function backupDirectory(kind,id,{create=false,mountId}={}){
  if(!['FULL','DIFF'].includes(kind)||! /^[a-f0-9-]{36}$/.test(id))throw fail('INVALID_BACKUP_ID');
  const current=await it.getMount();if(!current)throw fail('MOUNT_REQUIRED');
  const targetMountId=mountId??current.id;
  if(create&&targetMountId!==current.id)throw fail('MOUNT_REQUIRED');
  if(create&&current.needsCatalog)throw fail('BACKUP_CATALOG_REQUIRED');
  if(await current.handle.queryPermission(permission)!=='granted')throw fail('MOUNT_PERMISSION_REQUIRED');
  const {root,historical}=await resolveSourceRoot(current,targetMountId);
  const backups=await root.getDirectoryHandle('backups',{create}),group=await backups.getDirectoryHandle(kind.toLowerCase(),{create}),directory=await group.getDirectoryHandle(id,{create});
  return {mountId:targetMountId,binding:current.binding,directory,historical};
 }
 async function openBackup(kind,id,options={}){
  const initial=await backupDirectory(kind,id,options);
  const {mountId,binding,historical}=initial;
  let cachedDir=initial.directory,cachedBlocks=null,cachedBlocksCreated=false,checkedAt=Date.now();
  async function ensureValid(){
   const current=await it.getMount();
   if(!current||current.binding!==binding)throw fail('MOUNT_CHANGED');
   if(!historical&&current.id!==mountId)throw fail('MOUNT_CHANGED');
   if(await current.handle.queryPermission(permission)!=='granted')throw fail('MOUNT_PERMISSION_REQUIRED');
   if(Date.now()-checkedAt>1000){
    if(!historical)await validated(current);
    checkedAt=Date.now();
   }
  }
  async function file(key,create){
   if(create&&historical)throw fail('MOUNT_CHANGED');
   await ensureValid();
   if(key==='manifest.json')return cachedDir.getFileHandle(key,{create});
   if(!/^[a-f0-9-]{36}$/.test(key))throw fail('INVALID_BLOCK_KEY');
   if(!cachedBlocks||create&&!cachedBlocksCreated){cachedBlocks=await cachedDir.getDirectoryHandle('blocks',{create});cachedBlocksCreated=cachedBlocksCreated||create;}
   return cachedBlocks.getFileHandle(key+'.bin',{create});
  }
  return {mountId,binding,historical,async read(key){try{return await (await file(key,false)).getFile();}catch(e){cachedBlocks=null;cachedBlocksCreated=false;const current=await it.getMount();if(!historical&&current?.id===mountId&&current.binding===binding&&e.name==='NotFoundError')await invalidate(current,fail('MOUNT_DATA_MISSING'));throw e;}},
   async write(key,data){if(historical)throw fail('MOUNT_CHANGED');const handle=await file(key,true),writer=await handle.createWritable();try{await writer.write(data);await writer.close();}catch(e){await writer.abort().catch(()=>{});cachedBlocks=null;cachedBlocksCreated=false;throw e;}}};
 }
 async function finishCatalog(expected){const current=await it.getMount();if(expected&&(current?.id!==expected.mountId||current?.binding!==expected.binding))throw fail('MOUNT_CHANGED');if(!current?.needsCatalog)return;await validated(current);const next={...current,needsCatalog:false};await publish(current,next);return update('mounted');}
 async function listBackups(){
  assertOpen();const current=await it.getMount();if(!current)throw fail('MOUNT_REQUIRED');if(await current.handle.queryPermission(permission)!=='granted')throw fail('MOUNT_PERMISSION_REQUIRED');
  const root=await validated(current),entries=[];let backups;try{backups=await root.getDirectoryHandle('backups');}catch(e){if(e.name==='NotFoundError')return entries;throw e;}
  for(const kind of ['FULL','DIFF']){let group;try{group=await backups.getDirectoryHandle(kind.toLowerCase());}catch(e){if(e.name==='NotFoundError')continue;throw e;}for await(const handle of group.values())if(handle.kind==='directory'&&/^[a-f0-9-]{36}$/.test(handle.name))entries.push({kind,id:handle.name});}
  return entries;
 }
 async function measureBackup(kind,id,mountId){
  if(!['FULL','DIFF'].includes(kind)||!/^[a-f0-9-]{36}$/.test(id))throw fail('INVALID_BACKUP_ID');
  const current=await it.getMount();if(!current||mountId&&mountId!==current.id)return {exists:false,bytes:0};
  if(await current.handle.queryPermission(permission)!=='granted')return {exists:false,bytes:0};
  const root=await validated(current);
  let dir;try{dir=await (await (await root.getDirectoryHandle('backups')).getDirectoryHandle(kind.toLowerCase())).getDirectoryHandle(id);}catch(e){if(e.name==='NotFoundError')return {exists:false,bytes:0};throw e;}
  let bytes=0;
  try{const m=await (await dir.getFileHandle('manifest.json')).getFile();bytes+=m.size;}catch(e){if(e.name!=='NotFoundError')throw e;}
  try{const blocks=await dir.getDirectoryHandle('blocks');for await(const entry of blocks.values())if(entry.kind==='file')try{bytes+=(await entry.getFile()).size;}catch(e){if(e.name!=='NotFoundError')throw e;}}catch(e){if(e.name!=='NotFoundError')throw e;}
  return {exists:true,bytes};
 }
 async function removeBackup(kind,id,mountId){
  if(!['FULL','DIFF'].includes(kind)||! /^[a-f0-9-]{36}$/.test(id))throw fail('INVALID_BACKUP_ID');
  const current=await it.getMount();if(!current||current.id!==mountId)throw fail('MOUNT_IDENTITY_MISMATCH');
  if(await current.handle.queryPermission(permission)!=='granted')throw fail('MOUNT_PERMISSION_REQUIRED');
  const root=await validated(current),backups=await root.getDirectoryHandle('backups'),group=await backups.getDirectoryHandle(kind.toLowerCase());
  try{await group.removeEntry(id,{recursive:true});}catch(e){if(e.name!=='NotFoundError')throw e;}
 }
 return {check,mount,adopt,unmount,recover,listBackups,measureBackup,finishCatalog,readBlock,writeBlock,listBlocks,removeBlock,openBackup,removeBackup,status:()=>({...state}),close:()=>{closed=true;++operation;}};
}
