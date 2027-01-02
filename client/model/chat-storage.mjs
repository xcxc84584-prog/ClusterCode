import {createAttachmentDocuments} from './attachment-documents.mjs';
import {createLocalStorageModel} from './local-storage.mjs';
const part=v=>encodeURIComponent(v===null?'~draft':v);
const roomPath=id=>'chat/'+part(id);
export async function createChatStorage(scope,options){
 const local=await createLocalStorageModel(scope,options);
 const stage=local.stage;
 const attachmentDocuments=createAttachmentDocuments(local.documents,{onEvent:options?.onEvent});
 const storedFile=f=>{
  if(f.documentPath){const {file,documentUnavailable,...metadata}=f;return metadata;}
  if(!f.file&&f.lazyBlobKey)throw Object.assign(Error('LAZY_BLOB_UNLOADED'),{code:'LAZY_BLOB_UNLOADED'});
  const {lazyBlobKey,lazyBlobName,lazyBlobModified,documentUnavailable,...rest}=f;
  return {...rest,size:f.size??f.file?.size,type:f.type??f.file?.type};
 };
 function decodeLazyValue(data){
  if(!Array.isArray(data))return data;
  const [tag,v,type,name,modified]=data;
  if(tag==='undefined')return undefined;
  if(tag==='negative-zero')return -0;
  if(tag==='scalar')return v;
  if(tag==='array')return v.map(decodeLazyValue);
  if(tag==='object')return Object.fromEntries(v.map(([k,x])=>[k,decodeLazyValue(x)]));
  if(tag==='blob')return {__lazyBlob:true,key:v,type:type??'',name:name??null,lastModified:modified??null};
  if(tag==='tree-blob')return {__lazyBlob:true,key:v,type:type??'',size:name??0};
  throw Object.assign(Error('CORRUPT_VALUE'),{code:'CORRUPT_VALUE'});
 }
 function toLazyFile(obj){
  if(obj?.file?.__lazyBlob){
   const ref=obj.file;
   return {...obj,file:null,lazyBlobKey:ref.key,lazyBlobName:ref.name??obj.name??null,lazyBlobModified:ref.lastModified??null,type:obj.type||ref.type||'',size:obj.size??ref.size??0};
  }
  return obj;
 }
 function agent(id,value){
  if(value===null){stage('agents/'+part(id),null);return;}
  const {status,busy,completed,reviewedCompletion,...saved}=value;
  stage('agents/'+part(id),saved);
 }
 function room(id,message,value,previous){
  const path=roomPath(id);
  if(message===null){stage(path+'/draft',value?.draft||value?.attachments?.length?{...value,attachments:value.attachments?.map(storedFile)}:null);return;}
  const key=path+'/messages/'+part(message);
  const oldFiles=previous?.files??[],newFiles=value?.files??[],nextIds=new Set(newFiles.map(f=>f.id));
  for(const old of oldFiles)if(!nextIds.has(old.id))stage(path+'/files/'+part(old.id),null);
  const oldById=new Map(oldFiles.map(f=>[f.id,f]));
  for(const f of newFiles)if(oldById.get(f.id)!==f)stage(path+'/files/'+part(f.id),storedFile(f));
  stage(key,value?{...value,files:newFiles.map(f=>f.id)}:null);
 }
 function decode(objects,owners){
  const agents=[],messages=new Map(),drafts=[];
  for(const [path,value] of objects){
   const [kind,room,type,id]=path.split('/');
   if(kind==='agents'){agents.push({...value,status:'idle',busy:false});continue;}
   if(kind!=='chat')continue;
   const roomId=decodeURIComponent(room)==='~draft'?null:decodeURIComponent(room);
   if(roomId!==null&&!owners.has('agents/'+room))throw Object.assign(Error('CORRUPT_ROOM_OWNER'),{code:'CORRUPT_ROOM_OWNER'});
   if(type==='draft'){drafts.push([roomId,value]);continue;}
   if(type==='messages'){
    if(!messages.has(roomId))messages.set(roomId,[]);
    const files=(value.files??[]).map(f=>objects.get('chat/'+room+'/files/'+part(f)));
    if(files.some(f=>!f))throw Object.assign(Error('CORRUPT_ATTACHMENT'),{code:'CORRUPT_ATTACHMENT'});
    messages.get(roomId).push({...value,files});
   }
  }
  for(const items of messages.values())items.sort((a,b)=>a.persistOrder-b.persistOrder);
  return {agents,messages,drafts};
 }
 async function resolveDocuments(result){
  async function describe(f){
   if(!f?.documentPath&&f?.lazyBlobKey)return f;
   try{return await attachmentDocuments.materialize(f);}
   catch(e){options?.onEvent?.('viewer.document.unavailable',{outcome:'failed',code:e.code??e.name});return {...f,documentUnavailable:true};}
  }
  for(const items of result.messages.values())for(const message of items){const files=[];for(const f of message.files??[])files.push(await describe(f));message.files=files;}
  for(const [,draft] of result.drafts)if(draft.attachments){const files=[];for(const f of draft.attachments)files.push(await describe(f));draft.attachments=files;}
  return result;
 }
 async function hydrate(){const objects=new Map(await local.readAll());const result=decode(objects,objects);scheduleMigration();return resolveDocuments(result);}
 async function hydrateIndex({signal}={}){
  const objects=new Map(await local.readAll({prefix:'agents/',requireBase:true,signal}));
  const index=await local.readIndex({prefix:'chat/',requireBase:true,signal}),roomIndex=new Map();
  for(const path of index.keys()){const [,room,type]=path.split('/'),id=decodeURIComponent(room)==='~draft'?null:decodeURIComponent(room);if(id!==null&&!objects.has('agents/'+room))throw Object.assign(Error('CORRUPT_ROOM_OWNER'),{code:'CORRUPT_ROOM_OWNER'});const row=roomIndex.get(id)??{messages:0,draft:false};if(type==='messages')row.messages++;if(type==='draft')row.draft=true;roomIndex.set(id,row);}
  return {agents:decode(objects,objects).agents,roomIndex};
 }
 async function hydrateRoom(id,{signal}={}){
  const objects=new Map(await local.readAll({prefix:roomPath(id)+'/',requireBase:true,signal}));
  const result=decode(objects,new Set(id===null?[]:['agents/'+part(id)]));scheduleMigration();return resolveDocuments(result);
 }
 async function hydrateRoomWindow(id,{limit=50,before=null,lazyBlobs=true,signal}={}){
  signal?.throwIfAborted();
  const basePath=roomPath(id),msgPrefix=basePath+'/messages/';
  const ownerKey=id===null?null:'agents/'+part(id);
  const ownerIndex=ownerKey?await local.readIndex({prefix:ownerKey,requireBase:true,signal}):null;
  const msgEntries=[];let after=null;
  for(;;){
   const page=await local.readKeysPage({prefix:msgPrefix,after,limit:500,signal});
   for(const entry of page.entries)msgEntries.push(entry);
   if(!page.hasMore)break;
   after=page.nextCursor;
  }
  const draftIndex=before===null?await local.readIndex({prefix:basePath+'/draft',requireBase:true,signal}):new Map();
  const hasDraft=draftIndex.has(basePath+'/draft');
  if(ownerKey&&!ownerIndex.has(ownerKey)&&(msgEntries.length||hasDraft))throw Object.assign(Error('CORRUPT_ROOM_OWNER'),{code:'CORRUPT_ROOM_OWNER'});
  const allMessages=[];
  for(let i=0;i<msgEntries.length;i+=128){
   const slice=msgEntries.slice(i,i+128);
   const rawRows=await local.readRawValues(slice.map(([,h])=>h),{signal});
   for(const raw of rawRows){if(!raw)throw Object.assign(Error('CORRUPT_VALUE'),{code:'CORRUPT_VALUE'});allMessages.push(decodeLazyValue(raw));}
  }
  allMessages.sort((a,b)=>a.persistOrder-b.persistOrder);
  const totalMessages=allMessages.length;
  const eligible=before===null?allMessages:allMessages.filter(m=>m.persistOrder<before);
  const pageSize=Math.max(1,Math.min(500,Math.floor(limit)||50));
  const windowMessages=eligible.slice(-pageSize);
  const hasMore=eligible.length>windowMessages.length;
  const oldestCursor=windowMessages[0]?.persistOrder??null;
  const fileKeySet=new Set();
  for(const m of windowMessages)for(const fid of m.files??[])fileKeySet.add(basePath+'/files/'+part(fid));
  const fileKeys=[...fileKeySet];
  const fileMap=new Map();
  if(fileKeys.length){
   if(lazyBlobs){
    const fileIndex=await local.readIndex({prefix:basePath+'/files/',requireBase:true,signal});
    const missing=fileKeys.find(k=>!fileIndex.has(k));
    if(missing)throw Object.assign(Error('CORRUPT_ATTACHMENT'),{code:'CORRUPT_ATTACHMENT'});
    const rawFiles=await local.readRawValues(fileKeys.map(k=>fileIndex.get(k)),{signal});
    for(let i=0;i<fileKeys.length;i++){
     if(!rawFiles[i])throw Object.assign(Error('CORRUPT_ATTACHMENT'),{code:'CORRUPT_ATTACHMENT'});
     fileMap.set(fileKeys[i],toLazyFile(decodeLazyValue(rawFiles[i])));
    }
   }else{
    for(const [k,v] of await local.readAll({keys:fileKeys,signal}))fileMap.set(k,v);
   }
  }
  const hydratedMessages=windowMessages.map(m=>{
   const files=(m.files??[]).map(fid=>fileMap.get(basePath+'/files/'+part(fid)));
   if(files.some(f=>!f))throw Object.assign(Error('CORRUPT_ATTACHMENT'),{code:'CORRUPT_ATTACHMENT'});
   return {...m,files};
  });
  const drafts=[];
  if(hasDraft){
   if(lazyBlobs){
    const [rawDraft]=await local.readRawValues([draftIndex.get(basePath+'/draft')],{signal});
    if(!rawDraft)throw Object.assign(Error('CORRUPT_VALUE'),{code:'CORRUPT_VALUE'});
    const draft=decodeLazyValue(rawDraft);
    if(Array.isArray(draft?.attachments))draft.attachments=draft.attachments.map(toLazyFile);
    drafts.push([id,draft]);
   }else{
    const rows=await local.readAll({keys:[basePath+'/draft'],signal});
    if(rows.length)drafts.push([id,rows[0][1]]);
   }
  }
  scheduleMigration();
  const resolved=await resolveDocuments({messages:new Map(hydratedMessages.length?[[id,hydratedMessages]]:[]),drafts});
  return {...resolved,hasMore,oldestCursor,totalMessages};
 }
 async function loadAttachmentBlob(fileRef,{signal}={}){
  signal?.throwIfAborted();
  if(!fileRef)throw Object.assign(Error('FILE_NOT_FOUND'),{code:'FILE_NOT_FOUND'});
  if(fileRef.documentPath)return attachmentDocuments.blob(fileRef);
  if(fileRef.file instanceof Blob)return fileRef.file;
  if(fileRef.lazyBlobKey){
   const blob=await local.readBlob(fileRef.lazyBlobKey);
   if(!(blob instanceof Blob))throw Object.assign(Error('CORRUPT_BLOB'),{code:'CORRUPT_BLOB'});
   return fileRef.lazyBlobName?new File([blob],fileRef.lazyBlobName,{type:fileRef.type||blob.type,lastModified:fileRef.lazyBlobModified??Date.now()}):blob;
  }
  throw Object.assign(Error('CORRUPT_BLOB'),{code:'CORRUPT_BLOB'});
 }
 // Plan against the model's current base, but do not stage until the UI has
 // rechecked its identity generation. No historical payloads are decoded.
 async function planRoomDeletion(ids,{signal}={}){
  await local.flush();const keys=[];
  for(const id of new Set(ids)){signal?.throwIfAborted();const refs=await local.readIndex({prefix:roomPath(id)+'/',requireBase:true,signal});for(const key of refs.keys())keys.push(key);}
  return keys;
 }
 // Conversion is background and cancelable; the legacy read contract remains
 // available throughout. No app startup waits for all old attachments.
 const migrationController=new AbortController();let migration,migrationTimer;
 function scheduleMigration(){if(migration||migrationTimer||migrationController.signal.aborted)return;migrationTimer=setTimeout(()=>{migrationTimer=null;void migrate()?.catch(()=>{});},500);}
 function migrate(){if(!migration)migration=local.migrateRecords({signal:migrationController.signal})?.catch(e=>{migration=null;try{if(!migrationController.signal.aborted)options?.onEvent?.('storage.migration',{outcome:'failed',code:e.code??e.name});}catch{}throw e;});return migration;}
 const close=async()=>{clearTimeout(migrationTimer);migrationController.abort();await migration?.catch(()=>{});return local.close();};
 return {...local,attachmentDocuments,close,migrate,agent,room,hydrate,hydrateIndex,hydrateRoom,hydrateRoomWindow,loadAttachmentBlob,planRoomDeletion};
}
