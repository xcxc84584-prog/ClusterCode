import {sha256} from '../data/stream.mjs';
// Browser-authorized Folder is a physical destination, never a second HEAD.
// Only its dedicated, randomly named application directory is accessed.
const fail=code=>Object.assign(Error(code),{code});
const permission={mode:'readwrite'};
const markerName='mount.json';
async function verify(record){
 const folder=record.direct?record.handle:await record.handle.getDirectoryHandle(record.directory);
 const file=await (await folder.getFileHandle(markerName)).getFile();
 if(file.size>2048)throw fail('MOUNT_IDENTITY_MISMATCH');
 let marker;try{marker=JSON.parse(await file.text());}catch{throw fail('MOUNT_IDENTITY_MISMATCH');}
 if(marker?.schemaVersion!==1||marker.id!==record.id||record.owner!==undefined&&marker.owner!==record.owner)throw fail('MOUNT_IDENTITY_MISMATCH');
 return folder;
}
export function createLocalFolder(it,{picker=globalThis.showDirectoryPicker?.bind(globalThis),onChange=()=>{}}={}){
 let record,state={status:'loading'},busy=false,closed=false;
 const update=(status,code)=>{state={status,name:record?.handle?.name??null,mountId:record?.id??null,code};if(!closed)try{onChange({...state});}catch{}return {...state};};
 function assertOpen(){if(closed)throw fail('STORAGE_CLOSED');}
 async function check({claimPrompt=false}={}){
  assertOpen();if(busy)return {...state};
  try{
   record=await it.getMount();assertOpen();
   if(!record)return update(picker?'unmounted':'unsupported');
   if(typeof record.handle?.queryPermission!=='function')return update('unsupported');
   if(await record.handle.queryPermission(permission)!=='granted'){
    const result=update('permission-required');
    if(claimPrompt&&await it.claimMountPrompt(record.id))result.prompt=true;
    return result;
   }
   await verify(record);await it.clearMountPrompt(record.id);return update(record.needsCatalog?'catalog-required':'mounted');
  }catch(e){return update('unavailable',e.code??e.name);}
 }
 async function mount(){
  assertOpen();if(busy)throw fail('MOUNT_BUSY');if(record)throw fail('MOUNT_ALREADY_EXISTS');if(!picker)throw fail('MOUNT_UNSUPPORTED');
  busy=true;
  try{
   // Initiate browser picker directly from caller's user gesture.
   const handle=await picker({mode:'readwrite'});assertOpen();
   if(handle?.kind!=='directory'||await handle.queryPermission(permission)!=='granted')throw fail('MOUNT_PERMISSION_REQUIRED');
   const id=crypto.randomUUID(),directory='ClusterCode-'+id,folder=await handle.getDirectoryHandle(directory,{create:true});
   const file=await folder.getFileHandle(markerName,{create:true}),writer=await file.createWritable();
   try{await writer.write(JSON.stringify({schemaVersion:1,id,owner:it.scope}));await writer.close();}catch(e){await writer.abort().catch(()=>{});throw e;}
   const next={id,directory,handle,prompted:false,owner:it.scope};await verify(next);assertOpen();await it.setMount(null,next);record=next;return update('mounted');
  }catch(e){if(e.name==='AbortError')return {...state};update('unavailable',e.code??e.name);throw e;}
  finally{busy=false;}
 }
 async function adopt(){
  assertOpen();if(busy)throw fail('MOUNT_BUSY');if(record)throw fail('MOUNT_ALREADY_EXISTS');if(!picker)throw fail('MOUNT_UNSUPPORTED');
  busy=true;try{
   const handle=await picker({mode:'readwrite'});assertOpen();if(handle?.kind!=='directory'||await handle.queryPermission(permission)!=='granted')throw fail('MOUNT_PERMISSION_REQUIRED');
   const file=await (await handle.getFileHandle(markerName)).getFile();if(file.size>2048)throw fail('MOUNT_IDENTITY_MISMATCH');const marker=JSON.parse(await file.text());
   if(marker.schemaVersion!==1||! /^[a-f0-9-]{36}$/.test(marker.id)||marker.owner!==it.scope||!it.scope||handle.name!=='ClusterCode-'+marker.id)throw fail('MOUNT_OWNER_MISMATCH');
   const next={id:marker.id,directory:handle.name,handle,direct:true,prompted:false,owner:it.scope,needsCatalog:true};await verify(next);assertOpen();await it.setMount(null,next);record=next;return update('catalog-required');
  }catch(e){if(e.name==='AbortError')return {...state};update('unavailable',e.code??e.name);throw e;}finally{busy=false;}
 }
 async function recover(){
  assertOpen();if(busy)throw fail('MOUNT_BUSY');if(!record?.handle?.requestPermission)throw fail('MOUNT_UNSUPPORTED');
  busy=true;
  try{
   // requestPermission must begin before any awaited IndexedDB operation.
   // Setting a flag or a synthetic click cannot grant the capability.
   if(await record.handle.requestPermission(permission)!=='granted')return update('permission-required');
   await verify(record);assertOpen();await it.clearMountPrompt(record.id);return update(record.needsCatalog?'catalog-required':'mounted');
  }catch(e){update('unavailable',e.code??e.name);throw e;}
  finally{busy=false;}
 }
 // Every physical access revalidates the persisted mount ID and permission.
 // No caller may supply arbitrary relative paths; this is the isolated LRF pool.
 async function pool(mountId,create){
  assertOpen();const current=await it.getMount();if(!current)throw fail('MOUNT_REQUIRED');
  if(mountId&&current.id!==mountId)throw fail('MOUNT_IDENTITY_MISMATCH');if(create&&current.needsCatalog)throw fail('BACKUP_CATALOG_REQUIRED');
  if(await current.handle.queryPermission(permission)!=='granted')throw fail('MOUNT_PERMISSION_REQUIRED');
  const root=await verify(current),directory=await root.getDirectoryHandle('blocks',{create});return {mountId:current.id,directory};
 }
 const name=row=>{if(!/^[a-f0-9-]{36}$/.test(row.key)||! /^[a-f0-9]{64}$/.test(row.hash))throw fail('INVALID_BLOCK_KEY');return row.key+'.bin';};
 async function readBlock(row){
  const {directory}=await pool(row.location?.mountId,false),data=await (await directory.getFileHandle(name(row))).getFile();
  if(data.size!==row.size||await sha256(await data.arrayBuffer())!==row.hash)throw fail('HASH_MISMATCH');return data;
 }
 async function writeBlock(row,data){
  if(!(data instanceof Blob)||data.size!==row.size||await sha256(await data.arrayBuffer())!==row.hash)throw fail('HASH_MISMATCH');
  const {directory,mountId}=await pool(null,true),handle=await directory.getFileHandle(name(row),{create:true});
  const existing=await handle.getFile();
  if(existing.size!==row.size||await sha256(await existing.arrayBuffer())!==row.hash){
   const writer=await handle.createWritable();try{await writer.write(data);await writer.close();}catch(e){await writer.abort().catch(()=>{});throw e;}
  }
  const location={mountId,pool:'blocks'};await readBlock({...row,location});return location;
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
 async function backupDirectory(kind,id,{create=false,mountId}={}){
  if(!['FULL','DIFF'].includes(kind)||! /^[a-f0-9-]{36}$/.test(id))throw fail('INVALID_BACKUP_ID');
  const current=await it.getMount();if(!current)throw fail('MOUNT_REQUIRED');if(mountId&&mountId!==current.id)throw fail('MOUNT_IDENTITY_MISMATCH');if(create&&current.needsCatalog)throw fail('BACKUP_CATALOG_REQUIRED');
  if(await current.handle.queryPermission(permission)!=='granted')throw fail('MOUNT_PERMISSION_REQUIRED');
  const root=await verify(current),backups=await root.getDirectoryHandle('backups',{create}),group=await backups.getDirectoryHandle(kind.toLowerCase(),{create}),directory=await group.getDirectoryHandle(id,{create});
  return {mountId:current.id,directory};
 }
 async function openBackup(kind,id,options={}){
  const {mountId}=await backupDirectory(kind,id,options);
  async function file(key,create){
   // Recheck permission and marker before every read/write, including recovery.
   const {directory}=await backupDirectory(kind,id,{create:false,mountId});
   if(key==='manifest.json')return directory.getFileHandle(key,{create});
   if(!/^[a-f0-9-]{36}$/.test(key))throw fail('INVALID_BLOCK_KEY');
   return (await directory.getDirectoryHandle('blocks',{create})).getFileHandle(key+'.bin',{create});
  }
  return {mountId,async read(key){return (await (await file(key,false)).getFile());},
   async write(key,data){const handle=await file(key,true),writer=await handle.createWritable();try{await writer.write(data);await writer.close();}catch(e){await writer.abort().catch(()=>{});throw e;}}};
 }
 async function finishCatalog(){const current=await it.getMount();if(!current?.needsCatalog)return;await verify(current);const next={...current,needsCatalog:false};await it.setMount(current.id,next);record=next;return update('mounted');}
 async function listBackups(){
  assertOpen();const current=await it.getMount();if(!current)throw fail('MOUNT_REQUIRED');if(await current.handle.queryPermission(permission)!=='granted')throw fail('MOUNT_PERMISSION_REQUIRED');
  const root=await verify(current),entries=[];let backups;try{backups=await root.getDirectoryHandle('backups');}catch(e){if(e.name==='NotFoundError')return entries;throw e;}
  for(const kind of ['FULL','DIFF']){let group;try{group=await backups.getDirectoryHandle(kind.toLowerCase());}catch(e){if(e.name==='NotFoundError')continue;throw e;}for await(const handle of group.values())if(handle.kind==='directory'&&/^[a-f0-9-]{36}$/.test(handle.name))entries.push({kind,id:handle.name});}
  return entries;
 }
 async function removeBackup(kind,id,mountId){
  if(!['FULL','DIFF'].includes(kind)||! /^[a-f0-9-]{36}$/.test(id))throw fail('INVALID_BACKUP_ID');
  const current=await it.getMount();if(!current||current.id!==mountId)throw fail('MOUNT_IDENTITY_MISMATCH');
  if(await current.handle.queryPermission(permission)!=='granted')throw fail('MOUNT_PERMISSION_REQUIRED');
  const root=await verify(current),backups=await root.getDirectoryHandle('backups'),group=await backups.getDirectoryHandle(kind.toLowerCase());
  try{await group.removeEntry(id,{recursive:true});}catch(e){if(e.name!=='NotFoundError')throw e;}
 }
 return {check,mount,adopt,recover,listBackups,finishCatalog,readBlock,writeBlock,listBlocks,removeBlock,openBackup,removeBackup,status:()=>({...state}),close:()=>{closed=true;}};
}
