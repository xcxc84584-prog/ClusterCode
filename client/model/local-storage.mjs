import {createLocalFiles,resumeDocumentSession} from './local-files.mjs';
import {localPath} from '../data/block-tree.mjs';
import {createLocalBackup} from './local-backup.mjs';
import {createLocalFolder} from './local-folder.mjs';
import {openIndexTrans} from '../data/index-trans.mjs';
import {prepareValue,decodeValue,blobRefs,difference,revision,reconstruct,treeHash,verifyRevision,fileChanges,validateValue} from '../data/version.mjs';
import {sha256} from '../data/stream.mjs';
import {localStorageDefaults as defaults} from '../../contracts/public/local-storage-apis.mjs';
const error=code=>Object.assign(Error(code),{code});
const safeBranch=()=> 'branch-'+crypto.randomUUID();
const bytes=v=>new TextEncoder().encode(JSON.stringify(v)).length;
export async function createLocalStorageModel(scope,{policy=()=>defaults,onStatus=()=>{},onEvent=()=>{},openTrans=openIndexTrans,onExternalChange=()=>{},onMountChange=()=>{},fileSession,resumeSession=false,clock}={}){
 const it=await openTrans(scope);
 const folder=createLocalFolder(it,{onChange:state=>{onMountChange(state);if(state.status==='mounted'){void cache.enforce().catch(()=>{});void backup.auto().catch(()=>{});}}});
 it.setBlockSource?.({read:folder.readBlock,write:folder.writeBlock});
 const backup=createLocalBackup(it,folder,{onEvent:(name,details)=>onEvent(name,details),restoreDocument:(path,blob,options)=>documents.create(path,blob,options)});
 const cache={status:()=>it.cacheStatus(),capacity:value=>it.setCapacity(value),evict:bytes=>it.evict(bytes),cleanIdle:(days,options)=>it.cleanIdle(days,options),async enforce(){const state=await it.cacheStatus();if(state.capacity!==null&&state.localBytes>state.capacity)try{await it.evict(state.localBytes-state.capacity);}catch{}return it.cacheStatus();}};
 let initial;try{initial=await it.state({metadataOnly:true});}catch(e){it.close();throw e;}
 let base=initial.meta.head,pending=new Map(),timer,drain,closed=false,state='SAVED',retries=0,writing=0;
 const writerId=crypto.randomUUID(),statusQueries=new Map();
 const channel=typeof BroadcastChannel==='function'?new BroadcastChannel('cc-storage-head:'+scope):null;
 if(channel)channel.onmessage=({data})=>{
  if(data?.kind==='status-query'){channel.postMessage({kind:'status-reply',query:data.query,writerId,state,pending:pending.size,writing});return;}
  if(data?.kind==='status-reply'){statusQueries.get(data.query)?.set(data.writerId,{state:data.state,pending:data.pending,writing:data.writing});return;}
  if(data?.kind==='managed-change'){documents.receive(data.path);return;}
  if(data?.kind==='managed-head'&&base===data.previous&&!drain){base=data.head;return;}
  if(data?.kind==='head'||data?.kind==='managed-head'||data==='changed')try{onExternalChange(data);}catch{}
 };
 const announce=meta=>channel?.postMessage({kind:'head',head:meta.head,generation:meta.generation+1});
 const resumed=resumeSession&&!fileSession?await resumeDocumentSession(scope):null;
 const documents=createLocalFiles(it,{session:fileSession??resumed?.session,clock,onCommitted:()=>{void backup.auto().catch(()=>{});},notify:path=>channel?.postMessage({kind:'managed-change',path}),onHead:(meta,oldHead)=>{if(base===oldHead&&!drain)base=meta.head;channel?.postMessage({kind:'managed-head',previous:oldHead,head:meta.head,generation:meta.generation+1});}});
 function status(next,e){state=next;try{onStatus({state,pending:pending.size+writing,code:e?.code??e?.name});}catch{}}
 const event=(name,start,outcome='ok')=>{try{onEvent(name,{outcome,durationMs:Date.now()-start});}catch{}};
 const load=hash=>it.get('versions',hash);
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
  const keep=new Set(),valueRefs=new Set([...refs.values(),...await it.managedPins()]);
  for(const b of Object.values(meta.branches)){let hash=b.head;while(hash&&!keep.has(hash)){signal?.throwIfAborted();const n=nodes.get(hash)??await load(hash);if(!n||n.hash!==hash||!await verifyRevision(n))throw error('CORRUPT_VERSION');keep.add(hash);for(const c of n.changes){if(c.before)valueRefs.add(c.before);if(c.after)valueRefs.add(c.after);}hash=n.parent;}}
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
  for(let attempt=0;attempt<4;attempt++){
   const checkpointEvery=policy().localSnapshotEvery;let {meta,refs}=await it.state({keys:[...prepared.keys()]});
   if(base!==meta.head||!meta.full||meta.depth+1>=checkpointEvery)({meta,refs}=await it.state());
   if(base&&base!==meta.head&&!await load(base))throw error('STALE_BASE');
   const target=base===meta.head?new Map(refs):await reconstruct(refs,meta.head,base,load),before=new Map(target);
   if(base!==meta.head)for(const key of await it.keys('managedFiles'))if(refs.has(key))target.set(key,refs.get(key));
   for(const [key,value] of prepared)value===null?target.delete(key):target.set(key,value);
   const delta=difference(before,target);if(!delta.length){event('storage.commit',started);return;}
   const next=structuredClone(meta);
   if(base!==meta.head){const old=next.main;next.branches[old].state='ACTIVE';next.main=safeBranch();next.branches[next.main]={head:base,state:'MAIN'};}
   const node=await revision(base,delta,{branch:next.main});next.head=node.hash;next.branches[next.main].head=node.hash;next.depth++;
   let cleanup={};
   if(!meta.full||next.depth>=checkpointEvery){
    cleanup=await planCheckpoint(next,target,[node],values,blobs);
    event('version.snapshot',started);
   }
   try{await it.apply(meta.generation,{meta:next,changes:difference(refs,target).map(c=>[c.key,c.after]),values:[...values],blobs:[...blobs],versions:[node],...cleanup});base=node.hash;announce(next);event('storage.commit',started);return;}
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
  drain=(async()=>{while(pending.size){const batch=pending;pending=new Map();writing=batch.size;status('WRITING');try{await commit(batch);writing=0;retries=0;}catch(e){writing=0;pending=new Map([...batch,...pending]);status('ERROR',e);event('storage.commit',Date.now(),'failed');if(['AbortError','REVISION_CONFLICT'].includes(e.code??e.name)&&retries<3){const delay=Math.min(8000,Math.max(250,policy().localFlushMs)*2**retries++);timer=setTimeout(()=>{timer=null;if(state==='ERROR')void flush().catch(()=>{});},delay);}throw e;}}status('SAVED');})().finally(()=>{drain=null;});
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
  const selected=path==='*'?new Set([...refs.keys(),...target.keys()]):new Set([path]);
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
  signal?.throwIfAborted();await it.apply(meta.generation,{meta:m,changes:edits.map(c=>[c.key,c.after]),versions:[newNode],...cleanup});base=m.head;announce(m);event('version.restore',start);return {hash:m.head,restored:node.hash,committed:true};
 }
 async function branch(action,id,{confirm=false,signal}={}){
  signal?.throwIfAborted();await flush();const {meta,refs}=await it.state({metadataOnly:action!=='select',signal});if(action==='list')return meta.branches;
  if(!confirm)throw error('CONFIRM_REQUIRED');if(!Object.hasOwn(meta.branches,id)||id===meta.main)throw error('INVALID_BRANCH');
  const m=structuredClone(meta),b=m.branches[id];let edits=[];
  if(action==='archive'){if(b.state!=='ACTIVE')throw error('INVALID_BRANCH');b.state='ARCHIVED';}
  else if(action==='recover'){if(b.state!=='ARCHIVED')throw error('INVALID_BRANCH');b.state='ACTIVE';}
  else if(action==='select'){if(b.state!=='ACTIVE')throw error('INVALID_BRANCH');const target=await reconstruct(refs,meta.head,b.head,load,{signal});edits=difference(refs,target);m.branches[m.main].state='ACTIVE';m.main=id;b.state='MAIN';m.head=b.head;}
  else throw error('INVALID_BRANCH');
  signal?.throwIfAborted();await it.apply(meta.generation,{meta:m,changes:edits.map(c=>[c.key,c.after])});base=m.head;announce(m);event('version.branch',Date.now());return {head:m.head,branches:m.branches,committed:true};
 }
 async function verify({signal}={}){signal?.throwIfAborted();const started=Date.now();await flush();const {meta,refs,snapshot}=await it.state({includeSnapshot:true,signal});const seen=new Set([...refs.values(),...await it.managedPins()]);for(const key of await it.keys('versions')){signal?.throwIfAborted();const n=await load(key);if(!n||n.hash!==key||!await verifyRevision(n))throw error('CORRUPT_VERSION');for(const c of n.changes){if(c.before)seen.add(c.before);if(c.after)seen.add(c.after);}}for(const hash of seen){signal?.throwIfAborted();const data=await it.get('values',hash);if(!data||await sha256(JSON.stringify(data))!==hash)throw error('CORRUPT_VALUE');if(data[0]==='tree-blob'){const manifest=await it.blobManifest(data[1]);if(manifest.size!==data[3]||manifest.type!==data[2])throw error('CORRUPT_VALUE');await it.verifyBlob(data[1],{deep:true,signal});}else await readValue(hash,true,signal);}if((await reconstruct(refs,meta.head,null,load,{signal})).size)throw error('CORRUPT_CHAIN');for(const b of Object.values(meta.branches)){const reconstructed=await reconstruct(refs,meta.head,b.head,load,{signal});if(!reconstructed)throw error('CORRUPT_CHAIN');}if(meta.full){const rebuilt=await reconstruct(refs,meta.head,meta.full.hash,load,{signal});if(await treeHash(rebuilt)!==meta.full.treeHash||await treeHash(new Map(snapshot.refs))!==meta.full.treeHash)throw error('CORRUPT_SNAPSHOT');}await documents.verify();event('version.verify',started);return {integrity:'PASS',head:meta.head,treeHash:await treeHash(refs)};}
 async function usage({signal}={}){signal?.throwIfAborted();const account=await it.measure({signal}),estimate=await globalThis.navigator?.storage?.estimate?.();signal?.throwIfAborted();const percent=estimate?.quota?100*estimate.usage/estimate.quota:null;return {usage:estimate?.usage??null,quota:estimate?.quota??null,percent,warning:percent!==null&&percent>=policy().localStorageWarningPercent,source:'browser-origin-estimate',cache:await cache.status(),backup:await backup.status(),account:{...account,source:'logical-payload-bytes-excludes-index-and-engine-overhead'},state};}
 return {folder,cache,backup,documents,stage,stageDeletes,flush,readAll,readIndex,listPaths,inspect,list,files,restore,branch,verify,usage,status:()=>({state,pending:pending.size+writing}),retry:()=>{retries=0;return flush();},close:async()=>{await backup.close();folder.close();await documents.close();await flush();closed=true;resumed?.close();channel?.close();it.close();}};
}
