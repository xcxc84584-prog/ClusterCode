import {createAttachmentDocuments} from './attachment-documents.mjs';
import {createLocalStorageModel} from './local-storage.mjs';
const part=v=>encodeURIComponent(v===null?'~draft':v);
const roomPath=id=>'chat/'+part(id);
export async function createChatStorage(scope,options){
 const local=await createLocalStorageModel(scope,options);
 const stage=local.stage;
 const attachmentDocuments=createAttachmentDocuments(local.documents,{onEvent:options?.onEvent});
 const storedFile=f=>{if(!f.documentPath)return f;const {file,documentUnavailable,...metadata}=f;return metadata;};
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
 return {...local,attachmentDocuments,close,migrate,agent,room,hydrate,hydrateIndex,hydrateRoom,planRoomDeletion};
}
