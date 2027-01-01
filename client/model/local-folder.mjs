// Browser-authorized Folder is a physical destination, never a second HEAD.
// Only its dedicated, randomly named application directory is accessed.
const fail=code=>Object.assign(Error(code),{code});
const permission={mode:'readwrite'};
const markerName='mount.json';
async function verify(record){
 const folder=await record.handle.getDirectoryHandle(record.directory);
 const file=await (await folder.getFileHandle(markerName)).getFile();
 if(file.size>1024)throw fail('MOUNT_IDENTITY_MISMATCH');
 let marker;try{marker=JSON.parse(await file.text());}catch{throw fail('MOUNT_IDENTITY_MISMATCH');}
 if(marker?.schemaVersion!==1||marker.id!==record.id)throw fail('MOUNT_IDENTITY_MISMATCH');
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
   await verify(record);await it.clearMountPrompt(record.id);return update('mounted');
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
   try{await writer.write(JSON.stringify({schemaVersion:1,id}));await writer.close();}catch(e){await writer.abort().catch(()=>{});throw e;}
   const next={id,directory,handle,prompted:false};await verify(next);assertOpen();await it.setMount(null,next);record=next;return update('mounted');
  }catch(e){if(e.name==='AbortError')return {...state};update('unavailable',e.code??e.name);throw e;}
  finally{busy=false;}
 }
 async function recover(){
  assertOpen();if(busy)throw fail('MOUNT_BUSY');if(!record?.handle?.requestPermission)throw fail('MOUNT_UNSUPPORTED');
  busy=true;
  try{
   // requestPermission must begin before any awaited IndexedDB operation.
   // Setting a flag or a synthetic click cannot grant the capability.
   if(await record.handle.requestPermission(permission)!=='granted')return update('permission-required');
   await verify(record);assertOpen();await it.clearMountPrompt(record.id);return update('mounted');
  }catch(e){update('unavailable',e.code??e.name);throw e;}
  finally{busy=false;}
 }
 return {check,mount,recover,status:()=>({...state}),close:()=>{closed=true;}};
}
