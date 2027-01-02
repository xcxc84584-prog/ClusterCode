import {createLocalRecovery} from './local-recovery.mjs';
import {createLocalFiles,resumeDocumentSession} from './local-files.mjs';
import {localPath} from '../data/block-tree.mjs';
import {restoreLegacyBackup} from '../data/legacy-capture.mjs';
import {createLocalBackup} from './local-backup.mjs';
import {createLocalFolder} from './local-folder.mjs';
import {openIndexTrans} from '../data/index-trans.mjs';
import {prepareValue,decodeValue,blobRefs,difference,revision,reconstruct,treeHash,verifyRevision,fileChanges,validateValue} from '../data/version.mjs';
import {sha256} from '../data/stream.mjs';
import {localStorageDefaults as defaults} from '../../contracts/public/local-storage-apis.mjs';
const error=code=>Object.assign(Error(code),{code});
const safeBranch=()=> 'branch-'+crypto.randomUUID();
const bytes=v=>new TextEncoder().encode(JSON.stringify(v)).length;
const chatRoomScope=key=>{
 if(typeof key!=='string')return null;
 if(key.startsWith('agents/'))return 'room:'+key.slice(7);
 if(key.startsWith('chat/')){const room=key.split('/')[1];return room?'room:'+room:null;}
 return null;
};
async function concurrentChangedKeys(headHash,baseHash,load){
 const headNodes=new Map(),baseNodes=new Map();
 let h=headHash,b=baseHash,lca=null;
 while(h||b){
  if(h){
   if(h===baseHash||baseNodes.has(h)){lca=h;break;}
   const node=await load(h);if(!node)throw error('STALE_BASE');
   headNodes.set(h,node);h=node.parent??null;
  }
  if(b){
   if(b===headHash||headNodes.has(b)){lca=b;break;}
   const node=await load(b);if(!node)throw error('STALE_BASE');
   baseNodes.set(b,node);b=node.parent??null;
  }
 }
 const changed=new Set();
 for(let cur=headHash;cur&&cur!==lca;){const node=headNodes.get(cur)??await load(cur);if(!node)throw error('STALE_BASE');for(const c of node.changes??[])changed.add(c.key);cur=node.parent??null;}
 for(let cur=baseHash;cur&&cur!==lca;){const node=baseNodes.get(cur)??await load(cur);if(!node)throw error('STALE_BASE');for(const c of node.changes??[])changed.add(c.key);cur=node.parent??null;}
 return changed;
}
export async function createLocalStorageModel(scope,{policy=()=>defaults,onStatus=()=>{},onEvent=()=>{},openTrans=openIndexTrans,onExternalChange=()=>{},onMountChange=()=>{},onSyncChange=()=>{},fileSession,resumeSession=false,clock}={}){
 const it=await openTrans(scope);
 let recoveryJob,syncJob,syncState={status:'idle'},syncBinding,syncClosing=false;
 const folder=createLocalFolder(it,{onBindingChange:()=>channel?.postMessage({kind:'mount-change'}),onChange:state=>{if(!syncJob&&syncState.status!=='running'&&syncBinding!==undefined&&(state.binding??null)!==syncBinding){syncState={status:'idle'};syncBinding=undefined;}onMountChange(state);if(state.status==='mounted'&&syncState.status!=='running'&&!recoveryJob){void cache.enforce().catch(()=>{});void backup.auto().catch(()=>{});void backup.resume().catch(()=>{});}}});
 it.setBlockSource?.({read:row=>row.location?.pool==='backup'?backup.readReferencedBlock(row):folder.readBlock(row),write:folder.writeBlock,recover:row=>backup.recoverBlock(row)});
 const backup=createLocalBackup(it,folder,{policy,onEvent:(name,details)=>onEvent(name,details),restoreDocument:(path,blob,options)=>documents.create(path,blob,options),restoreFiles:session=>createLocalFiles(it,{session,clock,onCommitted:()=>{if(syncState.status!=='running')void backup.auto().catch(()=>{});},notify:path=>{channel?.postMessage({kind:'managed-change',path});if(resumeSession&&!recoveryJob)void backup.resume().catch(()=>{});},onHead:(meta,oldHead)=>{if(base===oldHead&&!drain)base=meta.head;channel?.postMessage({kind:'managed-head',previous:oldHead,head:meta.head,generation:meta.generation+1});}}),restoreLegacy:async(legacy,options)=>{const old=(await it.state({metadataOnly:true})).meta.head,result=await restoreLegacyBackup(it,legacy,options),{meta}=await it.state({metadataOnly:true});if(base===old&&!pending.size&&!drain)base=meta.head;if(meta.head!==old){const change={kind:'head',previous:old,head:meta.head,generation:meta.generation};channel?.postMessage(change);try{onExternalChange(change);}catch{}}return result;}});
 const cache={status:()=>it.cacheStatus(),capacity:value=>it.setCapacity(value),evict:bytes=>it.evict(bytes),cleanIdle:(days,options)=>it.cleanIdle(days,options),async enforce(){const state=await it.cacheStatus();if(state.capacity!==null&&state.localBytes>state.capacity)try{await it.evict(state.localBytes-state.capacity);}catch{}return it.cacheStatus();}};
 let initial;try{initial=await it.state({metadataOnly:true});}catch(e){it.close();throw e;}
 let base=initial.meta.head,pending=new Map(),timer,drain,closed=false,state='SAVED',retries=0,writing=0;
 const writerId=crypto.randomUUID(),statusQueries=new Map();
 const channel=typeof BroadcastChannel==='function'?new BroadcastChannel('cc-storage-head:'+scope):null;
 if(channel)channel.onmessage=({data})=>{
  if(data?.kind==='status-query'){channel.postMessage({kind:'status-reply',query:data.query,writerId,state,pending:pending.size,writing});return;}
  if(data?.kind==='status-reply'){statusQueries.get(data.query)?.set(data.writerId,{state:data.state,pending:data.pending,writing:data.writing});return;}
  if(data?.kind==='mount-change'){void folder.check().catch(()=>{});return;}
  if(data?.kind==='managed-change'){documents.receive(data.path);return;}
  if(data?.kind==='managed-head'&&base===data.previous&&!drain){base=data.head;return;}
  if(data?.kind==='head'&&data.previous!==undefined&&base===data.previous&&!drain&&Array.isArray(data.scopes)&&![...pending.keys()].some(k=>data.scopes.includes(chatRoomScope(k)))){base=data.head;}
  if(data?.kind==='head'||data?.kind==='managed-head'||data==='changed')try{onExternalChange(data);}catch{}
 };
 const announce=(meta,previous,scopes)=>channel?.postMessage({kind:'head',...(previous!==undefined?{previous}:{}),head:meta.head,generation:meta.generation+1,...(scopes?.length?{scopes}:{})});
 const resumed=resumeSession&&!fileSession?await resumeDocumentSession(scope):null;
 const documents=createLocalFiles(it,{session:fileSession??resumed?.session,clock,onCommitted:()=>{if(syncState.status!=='running')void backup.auto().catch(()=>{});},notify:path=>{channel?.postMessage({kind:'managed-change',path});if(resumeSession&&!recoveryJob)void backup.resume().catch(()=>{});},onHead:(meta,oldHead)=>{if(base===oldHead&&!drain)base=meta.head;channel?.postMessage({kind:'managed-head',previous:oldHead,head:meta.head,generation:meta.generation+1});}});
 const recovery=createLocalRecovery(it,folder,backup,documents,{onEvent});
 function status(next,e){state=next;try{onStatus({state,pending:pending.size+writing,code:e?.code??e?.name,...(e?.branch?{branch:e.branch,rooms:e.rooms}:{})});}catch{}}
 const event=(name,start,outcome='ok')=>{try{onEvent(name,{outcome,durationMs:Date.now()-start});}catch{}};
 const load=hash=>it.get('versions',hash);
 const managedPaths=async meta=>new Set([...(meta.managedPaths??[]),...await it.keys('managedFiles')]);
 async function readValue(hash,verify=false,signal){
  signal?.throwIfAborted();
  const data=await it.get('values',hash);if(!data||verify&&await sha256(JSON.stringify(data))!==hash)throw error('CORRUPT_VALUE');
  return decodeValue(data,k=>it.get('blobs',k),{verify,signal});
 }
 async function readAll({prefix,keys,signal,requireBase=false}={}){const started=Date.now(),{refs,meta}=await it.state({prefix,keys,signal}),result=[];if(requireBase&&meta.head!==base)throw error('ROOM_VERSION_CHANGED');const entries=[...refs];for(let i=0;i<entries.length;i+=64){signal?.throwIfAborted();const page=entries.slice(i,i+64),rows=await it.getMany('values',page.map(([,hash])=>hash));for(let j=0;j<page.length;j++){if(!rows[j])throw error('CORRUPT_VALUE');result.push([page[j][0],await decodeValue(rows[j],k=>it.get('blobs',k),{signal})]);}}if(!pending.size&&!drain&&prefix===undefined&&keys===undefined)base=meta.head;event('storage.read',started);return result;}
 async function readIndex({prefix,signal,requireBase=false}={}){const {meta,refs}=await it.state({prefix,signal});if(requireBase&&meta.head!==base)throw error('ROOM_VERSION_CHANGED');return refs;}
 async function listPaths(path='cluster/local/',{signal}={}){
  const canonical=localPath(path),relative=canonical.slice('cluster/local/'.length),prefix=relative||undefined;
  const refs=await readIndex({prefix,signal});
  return [...refs.keys()].filter(key=>!relative||relative.endsWith('/')||key===relative||key.startsWith(relative+'/')).map(key=>'cluster/local/'+key).sort();
 }
 async function inspect({signal}={}){
  signal?.throwIfAborted();const {meta}=await it.state({metadataOnly:true,signal}),counts=await it.counts(),writers=new Map();
  if(channel){const query=crypto.randomUUID();statusQueries.set(query,writers);try{channel.postMessage({kind:'status-query',query});await new Promise((resolve,reject)=>{const timer=setTimeout(done,150);function done(){signal?.removeEventListener('abort',cancel);resolve();}function cancel(){clearTimeout(timer);signal?.removeEventListener('abort',cancel);reject(signal.reason);}signal?.addEventListener('abort',cancel,{once:true});if(signal?.aborted)cancel();});}finally{statusQueries.delete(query);}}
  return {head:meta.head,generation:meta.generation,counts,deltaMeter:await documents.meter(),state,pending:pending.size,writing,otherWriters:[...writers.values()],pendingCoverage:channel?'responding-tabs-only':'current-connection-only',otherPending:writers.size?[...writers.values()].reduce((n,w)=>n+w.pending+w.writing,0):null};
 }
 async function planCheckpoint(meta,refs,newNodes=[],newValues=new Map(),newBlobs=new Map(),signal){
  const snapshot={hash:meta.head,refs:[...refs],treeHash:await treeHash(refs)};
  meta.full={hash:snapshot.hash,treeHash:snapshot.treeHash,files:snapshot.refs.length,size:bytes(snapshot)};meta.depth=0;
  const archived=Object.entries(meta.branches).filter(([,b])=>b.state==='ARCHIVED');
  // With no removed roots, every committed record remains reachable. Sweep only
  // when roots are retired; ordinary checkpoints need only the current manifest.
  if(!archived.length)return {snapshot};
  for(const [id] of archived)delete meta.branches[id];
  // Mark reachable history from every retained HEAD and its payload dependencies.
  const nodeKeys=await it.keys('versions'),nodes=new Map(newNodes.map(n=>[n.hash,n]));
  const keep=new Set(),valueRefs=new Set([...refs.values(),...await it.managedPins()]),owned=await managedPaths(meta);
  for(const b of Object.values(meta.branches)){let hash=b.head;while(hash&&!keep.has(hash)){signal?.throwIfAborted();const n=nodes.get(hash)??await load(hash);if(!n||n.hash!==hash||!await verifyRevision(n))throw error('CORRUPT_VERSION');keep.add(hash);for(const c of n.changes){if(owned.has(c.key))continue;if(c.before)valueRefs.add(c.before);if(c.after)valueRefs.add(c.after);}hash=n.parent;}}
  const removeVersions=nodeKeys.filter(k=>!keep.has(k));
  const valueKeys=await it.keys('values'),removeValues=[],usedBlobs=new Set();
  for(const hash of valueRefs){signal?.throwIfAborted();const data=newValues.get(hash)??await it.get('values',hash);if(!data||await sha256(JSON.stringify(data))!==hash)throw error('CORRUPT_VALUE');blobRefs(data,usedBlobs);}
  for(const hash of valueKeys)if(!valueRefs.has(hash))removeValues.push(hash);
  const existing=new Set(await it.keys('blobs'));for(const hash of usedBlobs)if(!existing.has(hash)&&!newBlobs.has(hash))throw error('CORRUPT_BLOB');
  return {snapshot,removeVersions,removeValues,removeBlobs:[...existing].filter(k=>!usedBlobs.has(k))};
 }
 async function commit(batch){
  const started=Date.now(),prepared=new Map(),values=new Map(),blobs=new Map();
  for(const [key,value] of batch){if(value===null){prepared.set(key,null);continue;}const p=await prepareValue(value);prepared.set(key,p.hash);values.set(p.hash,p.data);for(const [k,b] of p.blobs)blobs.set(k,b);}
  const batchKeys=[...prepared.keys()];
  const allChat=batchKeys.length>0&&batchKeys.every(k=>chatRoomScope(k)!==null);
  const batchRooms=allChat?new Set(batchKeys.map(chatRoomScope)):null;
  for(let attempt=0;attempt<4;attempt++){
   const checkpointEvery=policy().localSnapshotEvery;let {meta,refs}=await it.state({keys:batchKeys});
   if(base!==meta.head||!meta.full||meta.depth+1>=checkpointEvery)({meta,refs}=await it.state());
   if(base&&base!==meta.head&&!await load(base))throw error('STALE_BASE');
   let target,before,delta,parentHead=base,rebasedChat=false;
   if(base!==meta.head&&allChat){
    const changedKeys=await concurrentChangedKeys(meta.head,base,load);
    const changedRooms=new Set([...changedKeys].map(chatRoomScope).filter(Boolean));
    const overlapping=[...batchRooms].filter(r=>changedRooms.has(r));
    if(overlapping.length){
     before=await reconstruct(refs,meta.head,base,load);
     const conflictTarget=new Map(before);
     for(const [key,value] of prepared)value===null?conflictTarget.delete(key):conflictTarget.set(key,value);
     const conflictDelta=difference(before,conflictTarget);
     if(!conflictDelta.length){event('storage.commit',started);return;}
     const sideId='conflict-'+crypto.randomUUID();
     const node=await revision(base,conflictDelta,{branch:sideId});
     const next=structuredClone(meta);
     next.branches[sideId]={head:node.hash,state:'ACTIVE',conflictRooms:overlapping};
     try{
      await it.apply(meta.generation,{meta:next,changes:[],values:[...values],blobs:[...blobs],versions:[node]});
      try{onEvent('storage.room.conflict',{outcome:'rejected',durationMs:Date.now()-started});}catch{}
      throw Object.assign(Error('ROOM_CONFLICT'),{code:'ROOM_CONFLICT',branch:sideId,rooms:overlapping});
     }catch(e){if(e.code==='REVISION_CONFLICT'&&attempt<3)continue;throw e;}
    }
    target=new Map(refs);before=new Map(refs);
    for(const [key,value] of prepared)value===null?target.delete(key):target.set(key,value);
    delta=difference(refs,target);parentHead=meta.head;rebasedChat=true;
   }else{
    target=base===meta.head?new Map(refs):await reconstruct(refs,meta.head,base,load);before=new Map(target);
    if(base!==meta.head)for(const key of await managedPaths(meta))if(refs.has(key))target.set(key,refs.get(key));else target.delete(key);
    for(const [key,value] of prepared)value===null?target.delete(key):target.set(key,value);
    delta=difference(before,target);
   }
   if(!delta.length){event('storage.commit',started);return;}
   const next=structuredClone(meta);
   if(base!==meta.head&&!rebasedChat){const old=next.main;next.branches[old].state='ACTIVE';next.main=safeBranch();next.branches[next.main]={head:base,state:'MAIN'};}
   const node=await revision(parentHead,delta,{branch:next.main});next.head=node.hash;next.branches[next.main].head=node.hash;next.depth++;
   let cleanup={};
   if(!meta.full||next.depth>=checkpointEvery){
    cleanup=await planCheckpoint(next,target,[node],values,blobs);
    event('version.snapshot',started);
   }
   try{await it.apply(meta.generation,{meta:next,changes:difference(refs,target).map(c=>[c.key,c.after]),values:[...values],blobs:[...blobs],versions:[node],legacyDelta:delta,...cleanup});base=node.hash;announce(next,meta.head,allChat?[...batchRooms]:undefined);event('storage.commit',started);if(syncState.status!=='running')void backup.auto().catch(()=>{});return;}
   catch(e){if(e.code!=='REVISION_CONFLICT'||attempt===3)throw e;}
  }
 }
 function schedule(delay=policy().localFlushMs){if(timer||drain||closed)return;timer=setTimeout(()=>{timer=null;void flush().catch(()=>{});},delay);}
 function assertPath(key){if(closed)throw error('STORAGE_CLOSED');if(typeof key!=='string'||!key||key.length>2048)throw error('INVALID_PATH');}
 function dirty(){if(state!=='ERROR'){status('DIRTY');schedule();}}
 function stage(key,value){assertPath(key);validateValue(value);pending.set(key,value===null?null:structuredClone(value));dirty();}
 function stageDeletes(keys){for(const key of keys)assertPath(key);for(const key of keys)pending.set(key,null);if(keys.length)dirty();}
 async function flush(){
  if(timer){clearTimeout(timer);timer=null;}if(drain)return drain;
  if(!pending.size)return;
  drain=(async()=>{while(pending.size){const batch=pending;pending=new Map();writing=batch.size;status('WRITING');try{await commit(batch);writing=0;retries=0;}catch(e){writing=0;if(e.code==='ROOM_CONFLICT'){status('ERROR',e);event('storage.commit',Date.now(),'rejected');throw e;}pending=new Map([...batch,...pending]);status('ERROR',e);event('storage.commit',Date.now(),'failed');if(['AbortError','REVISION_CONFLICT'].includes(e.code??e.name)&&retries<3){const delay=Math.min(8000,Math.max(250,policy().localFlushMs)*2**retries++);timer=setTimeout(()=>{timer=null;if(state==='ERROR')void flush().catch(()=>{});},delay);}throw e;}}status('SAVED');})().finally(()=>{drain=null;});
  return drain;
 }
 async function resolveVersion(mode,value,meta,signal){
  signal?.throwIfAborted();
  meta??=(await it.state({metadataOnly:true,signal})).meta;
  if(mode==='TIME'){const time=Date.parse(value);if(!Number.isFinite(time))throw error('INVALID_TIME');if(!meta.full)throw error('VERSION_NOT_FOUND');return load(meta.full.hash);}
  if(mode!=='HASH'||! /^[0-9a-f]{4,64}$/i.test(value))throw error('INVALID_HASH');
  if(value.length===64){const node=await load(value.toLowerCase());if(!node)throw error('VERSION_NOT_FOUND');return node;}
  const candidates=await it.versionPrefix(value.toLowerCase());if(candidates.length!==1)throw error(candidates.length?'AMBIGUOUS_HASH':'VERSION_NOT_FOUND');return candidates[0];
 }
 async function list(options={}){options.signal?.throwIfAborted();await flush();const {meta}=await it.state({metadataOnly:true,signal:options.signal}),cursor=typeof options.before==='string'?await resolveVersion('HASH',options.before,meta,options.signal):null,nodes=await it.versions({...options,before:cursor?{time:cursor.time,hash:cursor.hash}:options.before}),members=new Map();
  for(const [id,b] of Object.entries(meta.branches)){if(b.head)members.set(b.head,id);}
  return nodes.map(n=>({TIME:new Date(n.time).toISOString(),HASH:n.hash,TYPE:n.hash===meta.full?.hash?'FULL':'DELTA',BRANCH:(members.get(n.hash)??n.branch)===meta.main?'MAIN':members.get(n.hash)??n.branch,SIZE:bytes(n)+(n.hash===meta.full?.hash?meta.full.size:0),FILES:n.hash===meta.full?.hash?meta.full.files:n.changes.length}));}
 async function files(mode,value,{signal}={}){signal?.throwIfAborted();await flush();const node=await resolveVersion(mode,value,undefined,signal);if(!await verifyRevision(node))throw error('CORRUPT_VERSION');const {meta,snapshot}=await it.state({metadataOnly:true,includeSnapshot:true,signal}),changes=fileChanges(node);if(meta.full?.hash===node.hash){const changed=new Set(changes.map(c=>c.path));for(const [path,hash] of snapshot.refs)if(!changed.has(path))changes.push({path,kind:'U',before:hash,after:hash});}return {hash:node.hash,time:node.time,files:changes};}
 async function restore(mode,value,path,{confirm=false,expectedHash,expectedGeneration,signal}={}){
  signal?.throwIfAborted();await flush();const start=Date.now(),{meta,refs}=await it.state(),node=await resolveVersion(mode,value,meta,signal);
  if(confirm&&(expectedHash!==node.hash||expectedGeneration!==meta.generation))throw error('STALE_RESTORE_PLAN');
  if(!await verifyRevision(node))throw error('CORRUPT_VERSION');
  const target=await reconstruct(refs,meta.head,node.hash,load,{signal});
  const owned=await managedPaths(meta);if(path!=='*'&&owned.has(path))throw error('MANAGED_FILE_IDENTITY_REQUIRED');
  const selected=path==='*'?new Set([...refs.keys(),...target.keys()].filter(k=>!owned.has(k))):new Set([path]);
  if(path!=='*'&&!refs.has(path)&&!target.has(path))throw error('FILE_NOT_FOUND');
  if(path!=='*'&&path.startsWith('agents/')&&refs.has(path)!==target.has(path))throw error('RESTORE_WORKSPACE_REQUIRED');
  if(path!=='*'&&path.endsWith('/draft')&&target.has(path)&&path!=='chat/~draft/draft'&&!refs.has('agents/'+path.split('/')[1]))throw error('RESTORE_WORKSPACE_REQUIRED');
  if(path!=='*'&&path.includes('/messages/')){
   const room=path.slice(0,path.indexOf('/messages/')),old=refs.has(path)?await readValue(refs.get(path)):null,historical=target.has(path)?await readValue(target.get(path)):null;
   for(const id of historical?.files??[])if(!target.has(room+'/files/'+encodeURIComponent(id)))throw error('CORRUPT_ATTACHMENT');
   for(const id of [...(old?.files??[]),...(historical?.files??[])])selected.add(room+'/files/'+encodeURIComponent(id));
   const owner='agents/'+room.slice(5);if(!refs.has(owner)&&target.has(path))throw error('RESTORE_WORKSPACE_REQUIRED');
  }
  // An individual attachment must already have a live owner; otherwise restoring
  // its historical owning message also restores the associated file references.
  if(path!=='*'&&path.includes('/files/')&&!refs.has(path)&&target.has(path)){
   const room=path.slice(0,path.indexOf('/files/')),id=decodeURIComponent(path.slice(path.lastIndexOf('/')+1));
   for(const [key,hash] of target)if(key.startsWith(room+'/messages/')){
    const historical=await readValue(hash);if(!historical.files?.includes(id))continue;
    selected.add(key);const old=refs.has(key)?await readValue(refs.get(key)):null;
    for(const file of [...(old?.files??[]),...historical.files])selected.add(room+'/files/'+encodeURIComponent(file));const owner='agents/'+room.slice(5);if(!refs.has(owner))throw error('RESTORE_WORKSPACE_REQUIRED');break;
   }
  }
  if(path!=='*'&&path.includes('/files/')&&!refs.has(path)&&target.has(path)&&selected.size===1)throw error('RESTORE_OWNING_MESSAGE_REQUIRED');
  if(!confirm)return {confirmRequired:true,hash:node.hash,time:new Date(node.time).toISOString(),...(mode==='TIME'?{requestedTime:new Date(Date.parse(value)).toISOString(),differenceMs:node.time-Date.parse(value)}:{}),files:selected.size,generation:meta.generation};
  if(path!=='*'&&path.includes('/files/')&&!target.has(path)&&refs.has(path))throw error('RESTORE_OWNING_MESSAGE_REQUIRED');
  const next=new Map(refs);for(const key of selected){signal?.throwIfAborted();const hash=target.get(key);if(hash){await readValue(hash,true,signal);next.set(key,hash);}else next.delete(key);}
  const edits=difference(refs,next);if(!edits.length)return {hash:meta.head,unchanged:true};
  const newNode=await revision(meta.head,edits,{branch:meta.main}),m=structuredClone(meta);m.head=newNode.hash;m.branches[m.main].head=newNode.hash;m.depth++;
  let cleanup={};if(m.depth>=policy().localSnapshotEvery){cleanup=await planCheckpoint(m,next,[newNode],new Map(),new Map(),signal);}
  signal?.throwIfAborted();await it.apply(meta.generation,{meta:m,changes:edits.map(c=>[c.key,c.after]),versions:[newNode],legacyDelta:edits,...cleanup});base=m.head;announce(m);event('version.restore',start);return {hash:m.head,restored:node.hash,committed:true};
 }
 async function branch(action,id,{confirm=false,signal}={}){
  signal?.throwIfAborted();await flush();const {meta,refs}=await it.state({metadataOnly:action!=='select',signal});if(action==='list')return meta.branches;
  if(!confirm)throw error('CONFIRM_REQUIRED');if(!Object.hasOwn(meta.branches,id)||id===meta.main)throw error('INVALID_BRANCH');
  const m=structuredClone(meta),b=m.branches[id];let edits=[];
  if(action==='archive'){if(b.state!=='ACTIVE')throw error('INVALID_BRANCH');b.state='ARCHIVED';}
  else if(action==='recover'){if(b.state!=='ARCHIVED')throw error('INVALID_BRANCH');b.state='ACTIVE';}
  else if(action==='select'){if(b.state!=='ACTIVE')throw error('INVALID_BRANCH');const target=await reconstruct(refs,meta.head,b.head,load,{signal});edits=difference(refs,target);m.branches[m.main].state='ACTIVE';m.main=id;b.state='MAIN';m.head=b.head;}
  else throw error('INVALID_BRANCH');
  signal?.throwIfAborted();await it.apply(meta.generation,{meta:m,changes:edits.map(c=>[c.key,c.after]),legacyDelta:edits});base=m.head;announce(m);event('version.branch',Date.now());return {head:m.head,branches:m.branches,committed:true};
 }
 async function verify({signal}={}){signal?.throwIfAborted();const started=Date.now();await flush();const {meta,refs,snapshot}=await it.state({includeSnapshot:true,signal});const seen=new Set([...refs.values(),...await it.managedPins()]),owned=await managedPaths(meta),projectionHashes=new Set();for(const key of await it.keys('versions')){signal?.throwIfAborted();const n=await load(key);if(!n||n.hash!==key||!await verifyRevision(n))throw error('CORRUPT_VERSION');for(const c of n.changes){const target=owned.has(c.key)?projectionHashes:seen;if(c.before)target.add(c.before);if(c.after)target.add(c.after);}}for(const hash of seen){signal?.throwIfAborted();const data=await it.get('values',hash);if(!data||await sha256(JSON.stringify(data))!==hash)throw error('CORRUPT_VALUE');if(data[0]==='tree-blob'){const manifest=await it.blobManifest(data[1]);if(manifest.size!==data[3]||manifest.type!==data[2])throw error('CORRUPT_VALUE');await it.verifyBlob(data[1],{deep:true,signal});}else await readValue(hash,true,signal);}if((await reconstruct(refs,meta.head,null,load,{signal})).size)throw error('CORRUPT_CHAIN');for(const b of Object.values(meta.branches)){const reconstructed=await reconstruct(refs,meta.head,b.head,load,{signal});if(!reconstructed)throw error('CORRUPT_CHAIN');}if(meta.full){const rebuilt=await reconstruct(refs,meta.head,meta.full.hash,load,{signal});if(await treeHash(rebuilt)!==meta.full.treeHash||await treeHash(new Map(snapshot.refs))!==meta.full.treeHash)throw error('CORRUPT_SNAPSHOT');}await documents.verify();event('version.verify',started);let prunedProjectionValues=0;for(const hash of projectionHashes)if(!await it.has('values',hash))prunedProjectionValues++;return {integrity:'PASS',head:meta.head,treeHash:await treeHash(refs),managedHistory:'validated member chains, retained snapshots and fixed references; global managed projection hashes are structural only',prunedProjectionValues};}
 // Conservative mark/sweep over every retained legacy revision, live/trashed
 // managed history, fixed source and work pins, and active backup captures.
 async function cleanupOrphans({confirm=false,allowAdopted=false,signal}={}){
  await flush();signal?.throwIfAborted();if((await it.getMount())?.needsCatalog)throw error('CATALOG_RECOVERY_REQUIRED');await documents.verify();
  const {meta,refs}=await it.state(),owned=await managedPaths(meta),roots=new Set(refs.values()),keep=new Set(),byVersion=new Map(await it.entries('memberVersions'));
  function pin(version,member){const v=byVersion.get(version);if(!v||v.member!==member)throw error('CORRUPT_MEMBER_VERSION');keep.add(version);if(!v.metadataOnly)roots.add(v.value);return v;}
  for(const [,f] of await it.entries('managedFiles'))for(const m of f.members){
   let cursor=m.head;const walked=new Set();while(cursor){signal?.throwIfAborted();if(walked.has(cursor))throw error('CORRUPT_MEMBER_VERSION');walked.add(cursor);const v=pin(cursor,m.id);if(cursor===m.boundary?.version)break;cursor=v.previous;}
   if(m.source)pin(m.source.version,m.source.member);
   for(const snapshot of m.snapshots??[]){const v=pin(snapshot.version,m.id);if(v.value!==snapshot.value)throw error('CORRUPT_SNAPSHOT');}
  }
  for(const [,w] of await it.entries('memberWork')){pin(w.base,w.member);roots.add(w.value);}
  for(const b of await it.listBackups())if(b.status==='WRITING')for(const v of b.pins??[])roots.add(v);
  for(const k of await it.keys('versions')){signal?.throwIfAborted();const v=await load(k);if(!v||v.hash!==k||!await verifyRevision(v))throw error('CORRUPT_VERSION');for(const c of v.changes){if(owned.has(c.key))continue;if(c.before)roots.add(c.before);if(c.after)roots.add(c.after);}}
  const usedBlobs=new Set();
  for(const k of roots){signal?.throwIfAborted();const data=await it.get('values',k);if(!data||await sha256(JSON.stringify(data))!==k)throw error('CORRUPT_VALUE');blobRefs(data,usedBlobs);}
  for(const k of usedBlobs)if(!await it.has('blobs',k))throw error('CORRUPT_BLOB');
  const removeValues=(await it.keys('values')).filter(k=>!roots.has(k)),removeBlobs=(await it.keys('blobs')).filter(k=>!usedBlobs.has(k)),removeOrphanMemberVersions=[...byVersion.keys()].filter(k=>!keep.has(k)),orphan=await it.orphanCandidates();
  if(orphan.generation!==meta.generation)throw error('REVISION_CONFLICT');
  const result={confirmed:confirm,values:removeValues.length,blobs:removeBlobs.length,memberVersions:removeOrphanMemberVersions.length,unlinkedBlocks:orphan.keys.length};
  if(!confirm)return result;
  await it.apply(meta.generation,{meta,removeValues,removeBlobs,removeOrphanMemberVersions,orphanBlocks:orphan.keys});
  const removed=[],failed=[];
  // File pool deletion is separately recoverable. A durable reservation fences
  // reuse of an immutable key until the external delete finishes.
  async function sweepExternal(){
   try{
    const mount=await it.getMount();if(!mount)return;
    if(mount.needsCatalog){failed.push({code:'CATALOG_RECOVERY_REQUIRED'});return;}
    if(mount.direct&&!allowAdopted){failed.push({code:'ADOPTED_FOLDER_REVIEW_REQUIRED'});return;}
    const rows=new Map((await folder.listBlocks()).map(r=>[r.key,r]));for(const key of await it.reservedOrphans())if(!rows.has(key))rows.set(key,{key,mountId:mount.id});
    for(const row of rows.values()){signal?.throwIfAborted();if(!await it.reserveOrphanBlock(row.key))continue;
     try{await folder.removeBlock(row);removed.push(row.key);await it.finishOrphanBlock(row.key);}
     catch(e){failed.push({key:row.key,code:e.code??e.message});}
    }
   }catch(e){failed.push({code:e.code??e.message});}
  }
  // The external filesystem is not part of IDB's atomic transaction. A Web
  // Lock excludes two live sweepers while durable reservations fence restore.
  // Without that primitive, leave physical copies untouched rather than risk
  // deleting a reused key. IDB GC remains available.
  if(await it.getMount()){
   if(globalThis.navigator?.locks)await navigator.locks.request('cc-storage-orphan:'+scope,{ifAvailable:true},async lock=>{if(lock)await sweepExternal();else failed.push({code:'GC_BUSY'});});
   else failed.push({code:'EXTERNAL_GC_REQUIRES_WEB_LOCKS'});
  }
  return {...result,externalRemoved:removed,externalPending:failed};
 }
 // UI startup/focus calls this singleflight maintenance pass. No busy-loop,
 // no permission popup or identity theft: other active/long-lock editors
 // defer expiry. The next normal event can retry a newly available file.
 let maintenance,lastMaintenance=0;
 async function maintain({force=false,signal}={}){
  if(closed)return {closed:true};if(maintenance)return maintenance;
  const now=Date.now();if(!force&&now-lastMaintenance<60_000)return {deferred:true};
  maintenance=(async()=>{lastMaintenance=now;signal?.throwIfAborted();
   if((await it.getMount())?.needsCatalog)return {deferred:true,code:'CATALOG_RECOVERY_REQUIRED'};
   const evidence=await it.cleanRecoveryEvidence?.({maxAgeDays:policy().localRecoveryEvidenceRetentionDays??30,confirm:true});
   const preview=await documents.cleanTrash();if(!preview.eligible.length)return {done:[],blocked:[],...(evidence?{recoveryEvidence:evidence}:{})};
   const result=await documents.cleanTrash({confirm:true});if(result.done.length)result.cleanup=await cleanupOrphans({confirm:true,signal});return {...result,...(evidence?{recoveryEvidence:evidence}:{})};
  })().finally(()=>{maintenance=null;});return maintenance;
 }
 async function usage({signal}={}){signal?.throwIfAborted();const account=await it.measure({signal}),estimate=await globalThis.navigator?.storage?.estimate?.();signal?.throwIfAborted();const percent=estimate?.quota?100*estimate.usage/estimate.quota:null;const recoveryEvidence=await it.recoveryEvidenceStatus?.();return {usage:estimate?.usage??null,quota:estimate?.quota??null,percent,warning:percent!==null&&percent>=policy().localStorageWarningPercent,source:'browser-origin-estimate',cache:await cache.status(),backup:await backup.status(),...(recoveryEvidence?{recoveryEvidence}:{}),account:{...account,source:'logical-payload-bytes-excludes-index-and-engine-overhead'},state};}
 // User-triggered local storage operations share the existing model and stay
 // alive when the account page is hidden. No cloud request or UI-owned timer.
 const progressMark=s=>s.total>0?Math.floor(100*s.done/s.total):null;
 const updateSync=next=>{const prior=syncState;syncState=next;if(prior.status===next.status&&prior.phase===next.phase&&progressMark(prior)===progressMark(next))return;try{onSyncChange({...next});}catch{}};
 const storageSync={status:()=>({...syncState}),run(op,{confirm=false}={}){
  if(syncClosing||closed)throw error('STORAGE_CLOSED');
  if(syncJob)throw error('STORAGE_BUSY');
  if(!['verify','sync','move'].includes(op))throw error('INVALID_OPERATION');
  if(op!=='verify'&&!confirm)throw error('CONFIRM_REQUIRED');
  const phase=(name,progress={})=>updateSync({status:'running',op,phase:name,...progress});
  phase('prepare');
  syncJob=(async()=>{
   try{
    const mount=await folder.check();if(mount.status!=='mounted')throw error(mount.code??({checking:'MOUNT_BUSY','permission-required':'MOUNT_PERMISSION_REQUIRED','catalog-required':'BACKUP_CATALOG_REQUIRED',unavailable:'MOUNT_UNAVAILABLE',unsupported:'MOUNT_UNSUPPORTED'}[mount.status]??'MOUNT_REQUIRED'));
    const expectedMount={id:mount.mountId,binding:mount.binding??null};syncBinding=expectedMount.binding;
    const assertMount=async()=>{const current=await it.getMount();if(current?.id!==expectedMount.id||(current?.binding??null)!==expectedMount.binding)throw error('MOUNT_CHANGED');};
    await assertMount();let flushCode;if(op!=='verify')try{await flush();}catch(e){flushCode=typeof e.code==='string'?e.code:e.message??e.name;}await assertMount();
    if(op==='verify'){
     phase('verify');const records=(await backup.list()).filter(b=>['VALID','PARTIAL'].includes(b.status)&&b.mountId===mount.mountId);
     for(let i=0;i<records.length;i++){await assertMount();await backup.verify(records[i].id);phase('verify',{done:i+1,total:records.length});}
     await assertMount();const partial=records.filter(b=>b.status==='PARTIAL');const integrity=!records.length?'UNBACKED':partial.length?'PARTIAL':'PASS';updateSync({status:integrity==='PASS'?'complete':integrity==='PARTIAL'?'partial':'unbacked',op,missing:partial.reduce((n,b)=>n+(b.missing?.length??0),0)});return {integrity,scope:'fold-local',backups:records.length};
    }
    const hasFull=(await backup.list()).some(b=>b.status==='VALID'&&b.kind==='FULL'&&b.mountId===mount.mountId);
    const kind=op==='move'||!hasFull?'FULL':'DIFF';
    const result=await backup.create(kind,{includeDirty:true,expectedMount,onProgress:p=>phase(p.phase,p)});
    await assertMount();
    let relocated=null,rebound=null;
    if(op==='move'&&result.status==='VALID'&&!flushCode){const keys=new Set(result.availableBlocks),plan=await it.planTransfer(keys),external=await it.planExternalTransfer(expectedMount.id,keys);
      phase('write');rebound=await it.transferExternal(expectedMount,external,p=>phase('write',p));await assertMount();phase('evict');relocated=await it.transferResident(expectedMount,plan,p=>phase('evict',p));await assertMount();}
    updateSync({status:result.status==='PARTIAL'||flushCode?'partial':'complete',op,missing:result.missing?.length??0,liveCode:flushCode,pendingWork:pending.size,freed:relocated?.freed,backupId:result.id});return {backup:result,relocated,rebound,pendingWork:pending.size,flushCode};
   }catch(e){updateSync({status:'failed',op,code:typeof e.code==='string'?e.code:e.name??'ERROR',sourceId:e.sourceId});throw e;}
  })().finally(()=>{syncJob=null;});return syncJob;
 }};
 // Catalog reconstruction is separate from user data publication; the existing
 // restore job's CAS prevents replacing any data written since its preview.
 async function recoverMounted({onProgress=()=>{}}={}){
  if(recoveryJob)return recoveryJob;
  recoveryJob=(async()=>{
   const mount=await folder.check();
   if(mount.status!=='catalog-required')return {status:'NOT_REQUIRED'};
   const expected={mountId:mount.mountId,binding:mount.binding};
   const progress=(phase,p={})=>onProgress({phase,...p});
   progress('catalog');
   const local=await it.state({metadataOnly:true}),pristine=local.meta.generation===0&&!pending.size&&!drain&&!(await it.keys('managedFiles')).length;
   const catalog=await backup.rebuildCatalog({finish:false,metadataOnly:true,onProgress:p=>progress('catalog',p)});
   if(catalog.failed.length)throw error('BACKUP_CATALOG_INVALID');
   const records=(await backup.list()).filter(b=>b.mountId===mount.mountId&&['VALID','PARTIAL'].includes(b.status)).sort((a,b)=>b.time-a.time||b.id.localeCompare(a.id));
   const existing=(await backup.tasks()).find(t=>t.lazy&&records.some(b=>b.id===t.backupId)&&t.status!=='CANCELLED');
   if(existing){
    if(existing.manualRetryRequired)throw error('BACKUP_RESTORE_PENDING');
    progress('restore',{done:existing.items.filter(i=>i.status==='COMPLETE').length,total:existing.items.length});
    const task=existing.status==='COMPLETE'?existing:await backup.retry(existing.id,{onProgress:p=>progress('restore',p)});
    if(task.status!=='COMPLETE')throw error('BACKUP_RESTORE_PENDING');
    await folder.finishCatalog(expected);return {status:'RESTORED',backupId:task.backupId,catalog};
   }
   if(!pristine){await folder.finishCatalog(expected);return {status:'LOCAL_PRESERVED',catalog};}
   if(!records.length){await folder.finishCatalog(expected);return {status:'UNBACKED',catalog};}
   if(records[0].status!=='VALID')throw error('BACKUP_INCOMPLETE');
   // Recheck the local authority before requesting a restore, including writes
   // staged in this tab while the background catalog was being rebuilt.
   if((await it.state({metadataOnly:true})).meta.generation!==0||pending.size||drain)throw error('STALE_RESTORE_PLAN');
   const plan=await backup.previewRestore(records[0].id,{metadataOnly:true});
   if(plan.expected.length||plan.legacyChanges?.removed.length||plan.legacyChanges?.changed.length||plan.legacyChanges?.unchanged?.length||(await it.state({metadataOnly:true})).meta.generation!==0||pending.size||drain)throw error('STALE_RESTORE_PLAN');
   progress('restore');
   const task=await backup.restore(records[0].id,{plan,lazy:true,onProgress:p=>progress('restore',p)});
   if(task.status!=='COMPLETE')throw error('BACKUP_RESTORE_PENDING');
   await folder.finishCatalog(expected);return {status:'RESTORED',backupId:task.backupId,catalog};
  })().finally(()=>{recoveryJob=null;});
  return recoveryJob;
 }
 if(resumeSession)queueMicrotask(async()=>{try{if((await it.getMount())?.needsCatalog)return;await backup.resume();}catch{}});

 return {folder,cache,backup,recoverMounted,storageSync,documents,migrateRecords:options=>it.migrateRecords?.(options),recovery,recoveryEvidence:{status:()=>it.recoveryEvidenceStatus?.(),clean:opts=>it.cleanRecoveryEvidence?.(opts)},cleanupOrphans,maintain,stage,stageDeletes,flush,readAll,readIndex,readKeysPage:opts=>it.readKeysPage(opts),readRawValues:(keys,opts)=>it.readRawValues(keys,opts),readBlob:key=>it.get('blobs',key),listPaths,inspect,list,files,restore,branch,verify,usage,status:()=>({state,pending:pending.size+writing}),retry:()=>{retries=0;return flush();},close:async()=>{syncClosing=true;await recoveryJob?.catch(()=>{});await syncJob?.catch(()=>{});await maintenance?.catch(()=>{});await backup.close();folder.close();await documents.close();await flush();closed=true;resumed?.close();channel?.close();it.close();}};
}
