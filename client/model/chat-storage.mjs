import {createLocalStorageModel} from './local-storage.mjs';
const part=v=>encodeURIComponent(v===null?'~draft':v);
const roomPath=id=>'chat/'+part(id);
export async function createChatStorage(scope,options){
 const local=await createLocalStorageModel(scope,options);
 const stage=local.stage;
 function agent(id,value){
  if(value===null){stage('agents/'+part(id),null);return;}
  const {status,busy,completed,reviewedCompletion,...saved}=value;
  stage('agents/'+part(id),saved);
 }
 function room(id,message,value,previous){
  const path=roomPath(id);
  if(message===null){stage(path+'/draft',value?.draft||value?.attachments?.length?value:null);return;}
  const key=path+'/messages/'+part(message);
  const oldFiles=previous?.files??[],newFiles=value?.files??[],nextIds=new Set(newFiles.map(f=>f.id));
  for(const old of oldFiles)if(!nextIds.has(old.id))stage(path+'/files/'+part(old.id),null);
  for(const f of newFiles)if(oldFiles.find(x=>x.id===f.id)!==f)stage(path+'/files/'+part(f.id),f);
  stage(key,value?{...value,files:newFiles.map(f=>f.id)}:null);
 }
 async function hydrate(){
  const objects=new Map(await local.readAll()),agents=[],messages=new Map(),drafts=[];
  for(const [path,value] of objects){
   const [kind,room,type,id]=path.split('/');
   if(kind==='agents'){agents.push({...value,status:'idle',busy:false});continue;}
   if(kind!=='chat')continue;
   const roomId=decodeURIComponent(room)==='~draft'?null:decodeURIComponent(room);
   if(roomId!==null&&!objects.has('agents/'+room))throw Object.assign(Error('CORRUPT_ROOM_OWNER'),{code:'CORRUPT_ROOM_OWNER'});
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
 return {...local,agent,room,hydrate};
}
