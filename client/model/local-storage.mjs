import {backupSelection,planBackupSelection,selectBackupPath,createBackup,readBackup} from '../data/backup.mjs';
import {openIndexTrans} from '../data/index-trans.mjs';
import {prepareValue,decodeValue,blobRefs,difference,revision,reconstruct,applyChanges,treeHash,verifyRevision,fileChanges,validateValue} from '../data/version.mjs';
import {sha256} from '../data/stream.mjs';
import {localStorageDefaults as defaults} from '../../contracts/public/local-storage-apis.mjs';
import {storagePath} from '../../contracts/public/storage-apis.mjs';
import {runtimePolicyDefaults} from '../../contracts/public/iam-policy.mjs';
const error=code=>Object.assign(Error(code),{code});
const safeBranch=()=> 'branch-'+crypto.randomUUID();
const bytes=v=>new TextEncoder().encode(JSON.stringify(v)).length;
export async function createLocalStorageModel(scope,{policy=()=>defaults,onStatus=()=>{},onEvent=()=>{},openTrans=openIndexTrans,onExternalChange=()=>{},cloudEnabled=false,onCloudDirty=()=>{}}={}){
 const it=await openTrans(scope);
 let initial;try{initial=await it.state({metadataOnly:true});}catch(e){it.close();throw e;}
 let base=initial.meta.head,pending=new Map(),remoteKeys=new Set(),pendingImportPointers=new Map(),timer,drain,closed=false,state='SAVED',retries=0,writing=0;
 const writerId=crypto.randomUUID(),statusQueries=new Map();
 const channel=typeof BroadcastChannel==='function'?new BroadcastChannel('cc-storage-head:'+scope):null;
 if(channel)channel.onmessage=({data})=>{
  if(data?.kind==='status-query'){channel.postMessage({kind:'status-reply',query:data.query,writerId,state,pending:pending.size,writing});return;}
  if(data?.kind==='status-reply'){statusQueries.get(data.query)?.set(data.writerId,{state:data.state,pending:data.pending,writing:data.writing});return;}
  if(data?.kind==='head'||data?.kind==='erase'||data==='changed')try{onExternalChange(data);}catch{}
 };
 const announce=meta=>channel?.postMessage({kind:'head',head:meta.head,generation:meta.generation+1});
 function status(next,e){state=next;try{onStatus({state,pending:pending.size+writing,code:e?.code??e?.name});}catch{}}
 const event=(name,start,outcome='ok')=>{try{onEvent(name,{outcome,durationMs:Date.now()-start});}catch{}};
 const load=hash=>it.get('versions',hash);
 async function readValue(hash,verify=false,signal){
  signal?.throwIfAborted();
  const data=await it.get('values',hash);if(!data||verify&&await sha256(JSON.stringify(data))!==hash)throw error('CORRUPT_VALUE');
  return decodeValue(data,k=>it.get('blobs',k),{verify,signal});
 }
 async function readAll({prefix,keys,signal,requireBase=false}={}){const started=Date.now(),{refs,meta}=await it.state({prefix,keys,signal}),result=[];if(requireBase&&meta.head!==base)throw error('ROOM_VERSION_CHANGED');const entries=[...refs];for(let i=0;i<entries.length;i+=64){signal?.throwIfAborted();const page=entries.slice(i,i+64),rows=await it.getMany('values',page.map(([,hash])=>hash));for(let j=0;j<page.length;j++){if(!rows[j])throw error('CORRUPT_VALUE');result.push([page[j][0],await decodeValue(rows[j],k=>it.get('blobs',k),{signal})]);}}if(!pending.size&&!drain&&prefix===undefined&&keys===undefined)base=meta.head;event('storage.read',started);return result;}
 async function readIndex({prefix,keys,signal,requireBase=false}={}){const {meta,refs}=await it.state({prefix,keys,signal});if(requireBase&&meta.head!==base)throw error('ROOM_VERSION_CHANGED');return refs;}
 async function readPage(options={}){
  const {signal}=options;const page=await it.page(options);if(options.metadataOnly)return page;
  const rows=await Promise.all(page.rows.map(async row=>({path:row.path,hash:row.hash,value:await decodeValue(row.value,k=>it.get('blobs',k),{signal})})));
  const {meta}=await it.state({metadataOnly:true,signal});if(meta.generation!==page.generation)throw error('REVISION_CONFLICT');
  return {...page,rows};
 }
 async function inspect({signal}={}){
  signal?.throwIfAborted();const {meta}=await it.state({metadataOnly:true,signal}),counts=await it.counts(),writers=new Map();
  if(channel){const query=crypto.randomUUID();statusQueries.set(query,writers);try{channel.postMessage({kind:'status-query',query});await new Promise((resolve,reject)=>{const timer=setTimeout(done,150);function done(){signal?.removeEventListener('abort',cancel);resolve();}function cancel(){clearTimeout(timer);signal?.removeEventListener('abort',cancel);reject(signal.reason);}signal?.addEventListener('abort',cancel,{once:true});if(signal?.aborted)cancel();});}finally{statusQueries.delete(query);}}
  return {head:meta.head,generation:meta.generation,counts,state,pending:pending.size,writing,otherWriters:[...writers.values()],pendingCoverage:channel?'responding-tabs-only':'current-connection-only',otherPending:writers.size?[...writers.values()].reduce((n,w)=>n+w.pending+w.writing,0):null};
 }
 const normVP=input=>{const s=String(input??'');return s.startsWith('vp/')||s.startsWith('virtual path/')?storagePath(s,{allowTimestamp:true}):s;};
 const makeFileRev=async(path,parent,valueHash,tombstone,deps)=>sha256(JSON.stringify([path,parent??null,valueHash??null,Boolean(tombstone),deps??[]]));
 async function listAllFileDags(signal){
  if(!it.fileDagList)return [];
  const all=[];let after=null;
  for(;;){
   signal?.throwIfAborted();
   const page=await it.fileDagList({after,limit:200,signal});
   if(!page.length)break;
   for(const item of page)all.push(item);
   const last=page.at(-1)?.path;
   if(page.length<200||!last||last===after)break;
   after=last;
  }
  return all;
 }
 async function listAllDevicePointers(signal){
  if(!it.devicePointerList)return [];
  const all=[];let after=null;
  for(;;){
   signal?.throwIfAborted();
   const page=await it.devicePointerList({after,limit:200,signal});
   if(!page.length)break;
   for(const item of page)all.push(item);
   const last=page.at(-1)?.path;
   if(page.length<200||!last||last===after)break;
   after=last;
  }
  return all;
 }
 async function appendGlobalChange(meta,refs,key,afterHash,signal){
  const nextMeta=structuredClone(meta);
  const fullRefs=new Map(refs);
  const beforeHash=fullRefs.get(key)??null;
  if(beforeHash===afterHash)return {meta:nextMeta,changes:[],versions:[],headChanged:false};
  if(afterHash===null)fullRefs.delete(key);else fullRefs.set(key,afterHash);
  const delta=[{key,before:beforeHash,after:afterHash}];
  const vNode=await revision(meta.head,delta,{branch:nextMeta.main});
  nextMeta.head=vNode.hash;
  nextMeta.branches[nextMeta.main].head=vNode.hash;
  nextMeta.depth=(nextMeta.depth??0)+1;
  let cleanup={};
  if(!nextMeta.full||nextMeta.depth>=policy().localSnapshotEvery){
   cleanup=await planCheckpoint(nextMeta,fullRefs,[vNode],new Map(),new Map(),signal);
  }
  return {meta:nextMeta,changes:[[key,afterHash]],versions:[vNode],...cleanup,headChanged:true};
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
  const keep=new Set(),valueRefs=new Set(refs.values());
  for(const b of Object.values(meta.branches)){let hash=b.head;while(hash&&!keep.has(hash)){signal?.throwIfAborted();const n=nodes.get(hash)??await load(hash);if(!n||n.hash!==hash||!await verifyRevision(n))throw error('CORRUPT_VERSION');keep.add(hash);for(const c of n.changes){if(c.before)valueRefs.add(c.before);if(c.after)valueRefs.add(c.after);}hash=n.parent;}}
  // Protect ALL active file-level branches and explicit Device Pointers via full pagination (PRD-36 / P0-06).
  const fileDags=await listAllFileDags(signal);
  const devPtrs=new Map((await listAllDevicePointers(signal)).map(x=>[x.path,x.pointer]));
  for(const {path,dag} of fileDags){
   const ptr=devPtrs.get(path);
   for(const [bId,b] of Object.entries(dag?.branches??{})){
    if(b.state!=='active')continue;
    if(bId==='main'&&!refs.has(path)&&(!ptr||ptr.branchId==='main'&&!ptr.pinned))continue;
    let at=b.head;const seen=new Set();
    while(at&&!seen.has(at)){
     seen.add(at);const node=dag.nodes?.[at];if(!node)break;
     if(node.valueHash)valueRefs.add(node.valueHash);
     at=node.parentRevisionId;
    }
   }
   if(ptr){
    for(const rev of [ptr.headRevision,ptr.baselineRevision]){
     const node=rev?dag.nodes?.[rev]:null;
     if(node?.valueHash&&(refs.has(path)||ptr.branchId!=='main'||ptr.pinned))valueRefs.add(node.valueHash);
    }
   }
  }
  const removeVersions=nodeKeys.filter(k=>!keep.has(k));
  const valueKeys=await it.keys('values'),removeValues=[],usedBlobs=new Set();
  for(const hash of valueRefs){signal?.throwIfAborted();const data=newValues.get(hash)??await it.get('values',hash);if(!data||await sha256(JSON.stringify(data))!==hash)throw error('CORRUPT_VALUE');blobRefs(data,usedBlobs);}
  for(const hash of valueKeys)if(!valueRefs.has(hash))removeValues.push(hash);
  const existing=new Set(await it.keys('blobs'));for(const hash of usedBlobs)if(!existing.has(hash)&&!newBlobs.has(hash))throw error('CORRUPT_BLOB');
  return {snapshot,removeVersions,removeValues,removeBlobs:[...existing].filter(k=>!usedBlobs.has(k))};
 }
 async function commit(batch,imports=new Set(),importPointers=new Map()){
  const started=Date.now(),prepared=new Map(),values=new Map(),blobs=new Map();
  for(const [key,value] of batch){if(value===null){prepared.set(key,null);continue;}const p=await prepareValue(value);prepared.set(key,p.hash);values.set(p.hash,p.data);for(const [k,b] of p.blobs)blobs.set(k,b);}
  for(let attempt=0;attempt<4;attempt++){
   const checkpointEvery=policy().localSnapshotEvery;let {meta,refs}=await it.state({keys:[...prepared.keys()]});
   if(base!==meta.head||!meta.full||meta.depth+1>=checkpointEvery)({meta,refs}=await it.state());
   if(base&&base!==meta.head&&!await load(base))throw error('STALE_BASE');
   const target=base===meta.head?new Map(refs):await reconstruct(refs,meta.head,base,load),before=new Map(target);
   for(const [key,value] of prepared)value===null?target.delete(key):target.set(key,value);
   const delta=difference(before,target);if(!delta.length){event('storage.commit',started);return;}
   const next=structuredClone(meta);
   if(base!==meta.head){const old=next.main;next.branches[old].state='ACTIVE';next.main=safeBranch();next.branches[next.main]={head:base,state:'MAIN'};}
   const node=await revision(base,delta,{branch:next.main});next.head=node.hash;next.branches[next.main].head=node.hash;next.depth++;
   const fileUpdates=[];
   if(it.fileDagGet&&it.devicePointerGet){
    const now=Date.now();
    for(const c of delta){
     const existingDag=await it.fileDagGet(c.key);
     const existingPtr=await it.devicePointerGet(c.key);
     const metaPtr=importPointers.get(c.key)??null;
     const branchId=metaPtr?.branchId??existingPtr?.branchId??'main';
     const dag=existingDag?structuredClone(existingDag):{path:c.key,branches:{},nodes:{}};
     const parentRev=existingPtr?.headRevision??dag.branches[branchId]?.head??null;
     const valHash=c.after??null;
     const revId=await makeFileRev(c.key,parentRev,valHash,valHash===null,[]);
     const cloudRev=metaPtr?.cloudRevision!==undefined?metaPtr.cloudRevision:(existingPtr?.cloudRevision??null);
     const cloudGen=metaPtr?.cloudGeneration??existingPtr?.cloudGeneration??existingPtr?.generation??0;
     dag.nodes[revId]={revisionId:revId,parentRevisionId:parentRev,contentHash:valHash,committedAt:now,tombstone:valHash===null,dependencyRefs:[],branchId,valueHash:valHash,...(metaPtr?.cloudRevision?{cloudRevision:metaPtr.cloudRevision}:{})};
     dag.branches[branchId]={head:revId,base:dag.branches[branchId]?.base??parentRev,state:'active',updatedAt:now};
     const ptr={
      deviceId:metaPtr?.deviceId??existingPtr?.deviceId??null,
      path:c.key,
      branchId,
      headRevision:revId,
      baselineRevision:imports.has(c.key)?revId:(existingPtr?.baselineRevision??null),
      cloudRevision:imports.has(c.key)?cloudRev:(existingPtr?.cloudRevision??null),
      cloudGeneration:cloudGen,
      generation:cloudGen,
      localSeq:(existingPtr?.localSeq??0)+1,
      accountIntentGeneration:metaPtr?.accountIntentGeneration??existingPtr?.accountIntentGeneration??0,
      pinned:Boolean(metaPtr?.pinned??existingPtr?.pinned),
      updatedAt:now
     };
     fileUpdates.push([c.key,{dag,pointer:ptr}]);
    }
   }
   let cleanup={};
   if(!meta.full||next.depth>=checkpointEvery){
    cleanup=await planCheckpoint(next,target,[node],values,blobs);
    event('version.snapshot',started);
   }
   try{await it.apply(meta.generation,{meta:next,changes:difference(refs,target).map(c=>[c.key,c.after]),values:[...values],blobs:[...blobs],versions:[node],recordChanges:cloudEnabled?delta.filter(c=>!imports.has(c.key)).map(c=>[c.key,c.after]):[],fileUpdates,...cleanup});base=node.hash;announce(next);event('storage.commit',started);if(cloudEnabled)onCloudDirty();return;}
   catch(e){if(e.code!=='REVISION_CONFLICT'||attempt===3)throw e;}
  }
 }
 function schedule(delay=policy().localFlushMs){if(timer||drain||closed)return;timer=setTimeout(()=>{timer=null;void flush().catch(()=>{});},delay);}
 function assertPath(key){if(closed)throw error('STORAGE_CLOSED');if(typeof key!=='string'||!key||key.length>2048)throw error('INVALID_PATH');}
 function dirty(){if(state!=='ERROR'){status('DIRTY');schedule();}}
 function stage(key,value){assertPath(key);validateValue(value);remoteKeys.delete(key);pendingImportPointers.delete(key);pending.set(key,value===null?null:structuredClone(value));dirty();}
 function stageDeletes(keys){for(const key of keys)assertPath(key);for(const key of keys){remoteKeys.delete(key);pendingImportPointers.delete(key);pending.set(key,null);}if(keys.length)dirty();}
 async function flush(){
  if(timer){clearTimeout(timer);timer=null;}if(drain)return drain;
  if(!pending.size)return;
  drain=(async()=>{while(pending.size){const batch=pending,imports=remoteKeys,importPtrs=pendingImportPointers;pending=new Map();remoteKeys=new Set();pendingImportPointers=new Map();writing=batch.size;status('WRITING');try{await commit(batch,imports,importPtrs);writing=0;retries=0;}catch(e){writing=0;for(const key of imports)if(!pending.has(key))remoteKeys.add(key);for(const [k,v] of importPtrs)if(!pendingImportPointers.has(k))pendingImportPointers.set(k,v);pending=new Map([...batch,...pending]);status('ERROR',e);event('storage.commit',Date.now(),'failed');if(['AbortError','REVISION_CONFLICT'].includes(e.code??e.name)&&retries<3){const delay=Math.min(8000,Math.max(250,policy().localFlushMs)*2**retries++);timer=setTimeout(()=>{timer=null;if(state==='ERROR')void flush().catch(()=>{});},delay);}throw e;}}status('SAVED');})().finally(()=>{drain=null;});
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
  signal?.throwIfAborted();await it.apply(meta.generation,{meta:m,changes:edits.map(c=>[c.key,c.after]),versions:[newNode],recordChanges:cloudEnabled?edits.map(c=>[c.key,c.after]):[],...cleanup});base=m.head;announce(m);event('version.restore',start);return {hash:m.head,restored:node.hash,committed:true};
 }
 async function branch(action,id,{confirm=false,signal}={}){
  signal?.throwIfAborted();await flush();const {meta}=await it.state({metadataOnly:true,signal});if(action==='list')return meta.branches;
  if(action==='select')throw error('FILE_SCOPE_REQUIRED');
  if(!confirm)throw error('CONFIRM_REQUIRED');if(!Object.hasOwn(meta.branches,id)||id===meta.main)throw error('INVALID_BRANCH');
  const m=structuredClone(meta),b=m.branches[id];
  if(action==='archive'){if(b.state!=='ACTIVE')throw error('INVALID_BRANCH');b.state='ARCHIVED';}
  else if(action==='recover'){if(b.state!=='ARCHIVED')throw error('INVALID_BRANCH');b.state='ACTIVE';}
  else throw error('INVALID_BRANCH');
  signal?.throwIfAborted();await it.apply(meta.generation,{meta:m});base=m.head;announce(m);event('version.branch',Date.now());return {head:m.head,branches:m.branches,committed:true};
 }
 async function verify({signal}={}){signal?.throwIfAborted();const started=Date.now();await flush();const {meta,refs,snapshot}=await it.state({includeSnapshot:true,signal});const seen=new Set(refs.values());for(const key of await it.keys('versions')){signal?.throwIfAborted();const n=await load(key);if(!n||n.hash!==key||!await verifyRevision(n))throw error('CORRUPT_VERSION');for(const c of n.changes){if(c.before)seen.add(c.before);if(c.after)seen.add(c.after);}}for(const hash of seen)await readValue(hash,true,signal);if((await reconstruct(refs,meta.head,null,load,{signal})).size)throw error('CORRUPT_CHAIN');for(const b of Object.values(meta.branches)){const reconstructed=await reconstruct(refs,meta.head,b.head,load,{signal});if(!reconstructed)throw error('CORRUPT_CHAIN');}if(meta.full){const rebuilt=await reconstruct(refs,meta.head,meta.full.hash,load,{signal});if(await treeHash(rebuilt)!==meta.full.treeHash||await treeHash(new Map(snapshot.refs))!==meta.full.treeHash)throw error('CORRUPT_SNAPSHOT');}event('version.verify',started);return {integrity:'PASS',head:meta.head,treeHash:await treeHash(refs)};}
 async function download(paths,{signal,onProgress,exact=true,resolver=null}={}){
  const start=Date.now();await flush();const {meta,refs}=await it.state({signal});
  const plan=await planBackupSelection(paths,{refs,readValue,resolver,exact,signal});
  const result=await createBackup({meta,load,get:it.get,selectors:plan.selectors,signal,onProgress});
  if((await it.state({metadataOnly:true,signal})).meta.generation!==meta.generation)throw error('REVISION_CONFLICT');
  event('storage.backup.download',start);return {...result,expansions:plan.expansions,scope:plan.scope};
 }
 async function uploadrecover(file,{signal,onProgress,confirm=false,expectedHash,expectedGeneration,authorize}={}){
  const start=Date.now(),archive=await readBackup(file,{signal,onProgress});await flush();
  const {meta,refs}=await it.state({signal}),m=archive.manifest;
  const summary={hash:archive.hash,generation:meta.generation,paths:m.selectors.map(p=>'virtual path/'+p),versions:m.nodes.length,branches:m.branches.length,bytes:file.size};
  if(!confirm)return {...summary,confirmRequired:true};
  if(expectedHash!==archive.hash||expectedGeneration!==meta.generation)throw error('STALE_RESTORE_PLAN');
  const next=structuredClone(meta),target=new Map(refs),clean=new Map(refs);
  for(const key of clean.keys())if(selectBackupPath(m.selectors,key))clean.delete(key);
  const branchIds=new Map(m.branches.map(b=>[b.id,safeBranch()])),main=branchIds.get(m.main);
  // Preserve destination's previous workspace and every imported branch. Projected
  // history is re-anchored onto the destination so unrelated data stays present.
  const anchor=await revision(meta.head,difference(refs,clean),{branch:main}),nodes=[anchor],mapped=new Map([[null,anchor.hash]]);
  for(const n of m.nodes){signal?.throwIfAborted();const node=await revision(mapped.get(n.parent),n.changes,{time:n.time,branch:branchIds.get(n.branch)??main});nodes.push(node);mapped.set(n.hash,node.hash);}
  const byHash=new Map(m.nodes.map(n=>[n.hash,n])),lineage=[];
  for(let at=m.branches.find(b=>b.id===m.main).head;at!==null;at=byHash.get(at).parent)lineage.push(byHash.get(at));
  target.clear();for(const [k,v] of clean)target.set(k,v);
  while(lineage.length)applyChanges(target,lineage.pop().changes);
  // Validate the restored current chat closure, including each attachment owner.
  for(const [key,hash] of target){if(!selectBackupPath(m.selectors,key))continue;
   const [kind,room,type,id]=key.split('/');if(kind!=='chat')continue;
   if(room!=='~draft'&&!target.has('agents/'+room))throw error('CORRUPT_ROOM_OWNER');
   if(type==='messages'){const value=await decodeValue(archive.values.get(hash),k=>archive.blobs.get(k),{signal});
    if(value?.id!==decodeURIComponent(id)||!Array.isArray(value.files??[])||!Number.isSafeInteger(value.persistOrder)||value.persistOrder<0)throw error('CORRUPT_MESSAGE');
    for(const f of value.files??[])if(typeof f!=='string'||!target.has('chat/'+room+'/files/'+encodeURIComponent(f)))throw error('CORRUPT_ATTACHMENT');}
  }
  next.branches[next.main].state='ACTIVE';next.main=main;
  for(const b of m.branches)next.branches[branchIds.get(b.id)]={head:mapped.get(b.head),state:b.id===m.main?'MAIN':'ACTIVE'};
  next.head=next.branches[main].head;
  // New materialized snapshot, without pruning old destination branches on import.
  const snapshot={hash:next.head,refs:[...target],treeHash:await treeHash(target)};next.depth=0;
  await authorize?.();signal?.throwIfAborted();if(pending.size||drain)throw error('LOCAL_WRITES_PENDING');
  await it.apply(meta.generation,{meta:next,snapshot,changes:difference(refs,target).map(c=>[c.key,c.after]),values:[...archive.values],blobs:[...archive.blobs],versions:nodes,recordChanges:cloudEnabled?difference(refs,target).map(c=>[c.key,c.after]):[]});
  base=next.head;announce(next);event('storage.backup.recover',start);return {...summary,head:next.head,committed:true};
 }
 // Permanently removes selected paths and all reachable local historical nodes
 // referencing them, then garbage-collects unreferenced values and shared blobs
 // (blobs still referenced by unrelated records are strictly preserved).
 async function permanentErase(selectors,{signal,authorize}={}){
  const start=Date.now();await flush();signal?.throwIfAborted();
  const normalized=selectors.map(p=>{const full=p.startsWith('virtual path/')?p:'virtual path/'+p;return storagePath(full)+(full.endsWith('/')?'/':'');});
  const erasedRooms=normalized.map(p=>/^chat\/([^/]+)\/$/.exec(p)?.[1]).filter(id=>id&&id!=='~draft');
  // Even legacy cloud tombstones that erased only chat/<id>/ authorize
  // removal of the matching local directory identity, not its siblings.
  for(const id of erasedRooms){normalized.push('agents/'+id,'agents/'+id+'/.parts/');}
  const matches=key=>selectBackupPath(normalized,key);
  const {meta,refs}=await it.state({signal});
  const nextRefs=new Map();
  for(const [k,v] of refs)if(!matches(k))nextRefs.set(k,v);
  const allVersionKeys=await it.keys('versions');
  const keepVersions=[];
  const removeVersions=[];
  const valueRefs=new Set(nextRefs.values());
  const mapped=new Map([[null,null]]);
  const nextMeta=structuredClone(meta);
  for(const [id,branchMeta] of Object.entries(nextMeta.branches)){
   const chain=[];
   let at=branchMeta.head;
   const seen=new Set();
   while(at&&!mapped.has(at)){
    signal?.throwIfAborted();
    if(seen.has(at))throw error('CORRUPT_CHAIN');
    seen.add(at);
    const n=await load(at);
    if(!n)throw error('CORRUPT_VERSION');
    chain.push({...n,changes:n.changes.filter(c=>!matches(c.key))});
    at=n.parent;
   }
   while(chain.length){
    signal?.throwIfAborted();
    const n=chain.pop();
    const parent=mapped.get(n.parent);
    if(!n.changes.length){mapped.set(n.hash,parent);continue;}
    const rebuilt=await revision(parent,n.changes,{time:n.time,nonce:n.nonce,branch:n.branch});
    keepVersions.push(rebuilt);
    mapped.set(n.hash,rebuilt.hash);
    for(const c of rebuilt.changes){if(c.before)valueRefs.add(c.before);if(c.after)valueRefs.add(c.after);}
   }
   branchMeta.head=mapped.get(branchMeta.head);
  }
  const keepHashes=new Set(keepVersions.map(v=>v.hash));
  for(const k of allVersionKeys)if(!keepHashes.has(k))removeVersions.push(k);
  nextMeta.head=nextMeta.branches[nextMeta.main].head;
  nextMeta.depth=0;
  const snapshot=nextMeta.head?{hash:nextMeta.head,refs:[...nextRefs],treeHash:await treeHash(nextRefs)}:null;
  nextMeta.full=snapshot;
  const eraseSelectors=[...new Set(normalized)];
   const remainingDags=await listAllFileDags(signal);
   const remainingPtrs=new Map((await listAllDevicePointers(signal)).map(x=>[x.path,x.pointer]));
   for(const {path,dag} of remainingDags){
    if(selectBackupPath(eraseSelectors,path))continue;
    for(const b of Object.values(dag?.branches??{})){
     if(b.state!=='active')continue;
     let at=b.head;const seen=new Set();
     while(at&&!seen.has(at)){
      seen.add(at);const n=dag.nodes?.[at];if(!n)break;
      if(n.valueHash)valueRefs.add(n.valueHash);
      at=n.parentRevisionId;
     }
    }
    const ptr=remainingPtrs.get(path);
    if(ptr){
     for(const rev of [ptr.headRevision,ptr.baselineRevision]){
      const n=rev?dag?.nodes?.[rev]:null;
      if(n?.valueHash)valueRefs.add(n.valueHash);
     }
    }
   }
  const allValues=await it.keys('values');
  const removeValues=allValues.filter(h=>!valueRefs.has(h));
  const usedBlobs=new Set();
  for(const h of valueRefs){
   const data=await it.get('values',h);
   if(data)blobRefs(data,usedBlobs);
  }
  const allBlobs=await it.keys('blobs');
  const removeBlobs=allBlobs.filter(h=>!usedBlobs.has(h));
  await authorize?.();signal?.throwIfAborted();
  await it.apply(meta.generation,{
   meta:nextMeta,
   snapshot:snapshot??undefined,
   clearFull:snapshot===null,
   changes:difference(refs,nextRefs).map(c=>[c.key,c.after]),
   versions:keepVersions,
   removeVersions,
   removeValues,
   removeBlobs,eraseRecordSelectors:eraseSelectors,erasedRooms:[...new Set(erasedRooms)],eraseFileMeta:eraseSelectors
  });
  base=nextMeta.head;
  if(erasedRooms.length){
    const notice={kind:'erase',rooms:[...new Set(erasedRooms)],head:nextMeta.head,generation:meta.generation+1};
    channel?.postMessage(notice);try{onExternalChange(notice);}catch{}
  }else announce(nextMeta);
  event('storage.delete.committed',start);
  return {
   erasedPaths:refs.size-nextRefs.size,
   removedVersions:removeVersions.length,
   removedValues:removeValues.length,
   removedBlobs:removeBlobs.length,
   head:nextMeta.head
  };
 }
 // Local cache eviction ONLY touches confirmed synced (001) cache copies in the
 // block sync ledger; it never deletes unsynced edits or claims cloud quota freed.
 async function trimLocalCache({syncedPaths=[],targetFreeBytes=0,signal}={}){
  const start=Date.now();signal?.throwIfAborted();
  if(!it.syncList||!it.syncDelete)return {evictedCount:0,evictedBytes:0,cloudQuotaReleased:false};
  const allow=new Set(syncedPaths);
  const rows=await it.syncList({limit:200,signal});
  let evictedCount=0,evictedBytes=0;
  for(const {path,record} of rows){
   signal?.throwIfAborted();
   if(targetFreeBytes>0&&evictedBytes>=targetFreeBytes)break;
   if(!allow.has(path))continue;
   if(record.pending||!record.baseline||record.local?.hash!==record.baseline.local)continue;
   const size=record.local?.bytes?.length??0;
   await it.syncCAS(path,record.generation,{...record,local:null});
   evictedCount++;evictedBytes+=size;
  }
  event('storage.cache.trimmed',start);
  return {evictedCount,evictedBytes,cloudQuotaReleased:false};
 }
 async function usage({signal}={}){
  signal?.throwIfAborted();
  const account=await it.measure({signal});
  const estimate=await globalThis.navigator?.storage?.estimate?.();
  signal?.throwIfAborted();
  const percent=estimate?.quota?100*estimate.usage/estimate.quota:null;
  const totalLocal=(account.blobBytes??0)+(account.encodedValueBytes??0)+(account.syncBlockBytes??0)+(account.outboxBytes??0);
  const cacheCapMB=policy().localCacheWarningMB??runtimePolicyDefaults.localCacheWarningMB;
  const cacheWarning=totalLocal>=cacheCapMB*1024*1024;
  return {
   usage:estimate?.usage??null,
   quota:estimate?.quota??null,
   percent,
   warning:(percent!==null&&percent>=policy().localStorageWarningPercent)||cacheWarning,
   cacheWarning,
   source:'browser-origin-estimate',
   account:{...account,totalLocalBytes:totalLocal,source:'logical-payload-bytes-excludes-index-and-engine-overhead'},
   state
  };
 }
 return {
  stage,stageDeletes,flush,readAll,readIndex,readPage,
  storagePreferencesGet:()=>it.storagePreferencesGet?.(),
  storagePreferencesPatch:patch=>it.storagePreferencesPatch?.(patch),
  async folderIndex({signal}={}){
   await flush();
   const refs=await readIndex({signal});
   for(const {path,dag} of await listAllFileDags(signal)){
    if(!refs.has(path)){
     const ptr=await it.devicePointerGet?.(path);
     const node=dag.nodes?.[ptr?.headRevision??dag.branches?.main?.head];
     if(node?.tombstone)refs.set(path,null);
    }
   }
   return refs;
  },
  async folderVersions(path,{signal}={}){
   const dag=await it.fileDagGet?.(path);
   const ptr=await it.devicePointerGet?.(path);
   const nodes=[],seen=new Set();
   for(let at of [ptr?.headRevision,...Object.values(dag?.branches??{}).filter(b=>b.state==='active').map(b=>b.head)]){
    while(at&&!seen.has(at)){
     seen.add(at);const node=dag?.nodes?.[at];if(!node)break;
     nodes.push(node);at=node.parentRevisionId;
    }
   }
   return {head:ptr?.headRevision??null,nodes,branches:dag?.branches??{}};
  },
  async folderValue(hash,signal){return readValue(hash,true,signal);},
  async folderPathErased(path){
   const parts=path.split('/'),[kind,id]=parts;
   if((kind==='agents'||kind==='chat')&&await it.get('metadata','erased-room:'+id))return true;
   if(await it.get('metadata','erased-path:'+path))return true;
   for(let i=1;i<parts.length;i++)if(await it.get('metadata','erased-path:'+parts.slice(0,i).join('/')+'/'))return true;
   return false;
  },
  roomRetired:async id=>Boolean(await it.get('metadata','erased-room:'+encodeURIComponent(id))),
  roomLogicallyDeleted:async id=>Boolean(await it.get('metadata','deleted-room:'+encodeURIComponent(id))),
  async acceptRoomErasure(encodedIds){
    // A confirmed permanent erase rewrites retained history. A different
    // open tab must not fork from the retired HEAD or re-stage the room.
    const ids=new Set();
    for(const id of encodedIds)if(await it.get('metadata','erased-room:'+id))ids.add(id);
    if(!ids.size)return false;
    const erased=key=>{const [kind,id]=key.split('/');return (kind==='chat'||kind==='agents')&&ids.has(id);};
    for(const key of pending.keys())if(erased(key)){pending.delete(key);remoteKeys.delete(key);}
    await drain?.catch(()=>{});
    for(const key of pending.keys())if(erased(key)){pending.delete(key);remoteKeys.delete(key);}
    const {meta}=await it.state({metadataOnly:true});base=meta.head;
    if(pending.size){status('DIRTY');schedule();}else status('SAVED');
    return true;
  },
  recordOutbox:async()=>((await it.outboxList?.())??[]).filter(e=>e.kind==='record'),
  acknowledgeRecord:entry=>it.recordAcknowledge?.(entry),
  deferRecord:(entry,patch)=>it.recordDefer?.(entry,patch),
  retireErasedRecord:entry=>it.recordRetireErased?.(entry),
  readRecord:async key=>{const {refs}=await it.state({keys:[key]});const hash=refs.get(key);return hash?{hash,value:await readValue(hash)}:{hash:null,value:null};},
  async importRecord(key,value,{expectedHash=null,pointer=null}={}){
    // Materialization only updates the exact local revision observed before
    // downloading; concurrent edits remain journaled and are not overwritten.
    await flush();
    const [kind,id]=key.split('/');if((kind==='agents'||kind==='chat')&&(await it.get('metadata','erased-room:'+id)||await it.get('metadata','deleted-room:'+id)))return false;
    const current=(await it.state({keys:[key]})).refs.get(key)??null;
    if(pending.has(key)||current!==expectedHash||current===null&&value===null||await it.get('metadata','outbox:record:'+key))return false;
    if(kind==='agents'&&value===null){
      // Hide the complete local room when its remote directory descriptor is deleted.
      // Do not publish deletions back to cloud or discard version history.
      const refs=await readIndex({prefix:'chat/'+id+'/'});
      for(const k of refs.keys()){
        if(pending.has(k)||await it.get('metadata','outbox:record:'+k))return false;
      }
      for(const k of refs.keys()){remoteKeys.add(k);pending.set(k,null);}
    }
    remoteKeys.add(key);if(pointer)pendingImportPointers.set(key,pointer);pending.set(key,value);dirty();await flush();return true;
  },
  async hasRemoteBranch(revisionId){return Boolean((await it.state({metadataOnly:true})).meta.branches['cloud-'+revisionId]);},
  async preserveRemoteBranch(revisionId,records,{signal}={}){
    if(!/^[a-f0-9]{64}$/.test(revisionId))throw error('INVALID_BRANCH');
    const id='cloud-'+revisionId;
    await flush();
    for(let attempt=0;attempt<4;attempt++){
      signal?.throwIfAborted();
      const {meta,refs}=await it.state({keys:[...records.keys()]});
      if(meta.branches[id])return false;
      const values=new Map(),blobs=new Map(),target=new Map(refs);
      for(const [key,value] of records){
        const [kind,room]=key.split('/');
        if((kind==='chat'||kind==='agents')&&(await it.get('metadata','erased-room:'+room)||await it.get('metadata','deleted-room:'+room)))return false;
        if(value===null){target.delete(key);continue;}
        const prepared=await prepareValue(value,{signal});target.set(key,prepared.hash);values.set(prepared.hash,prepared.data);
        for(const [hash,blob] of prepared.blobs)blobs.set(hash,blob);
      }
      const changes=difference(refs,target);if(!changes.length)return false;
      const node=await revision(meta.head,changes,{branch:id});
      const next=structuredClone(meta);next.branches[id]={head:node.hash,state:'ACTIVE'};
      try{await it.apply(meta.generation,{meta:next,versions:[node],values:[...values],blobs:[...blobs]});event('storage.conflict.preserved',Date.now());return true;}
      catch(e){if(e.code!=='REVISION_CONFLICT'||attempt===3)throw e;}
    }
  },
  indexPage:options=>it.indexPage?it.indexPage(options):Promise.resolve({generation:0,head:null,rows:[],hasMore:false,nextCursor:null}),
  rebuildRoomIndex:(prefix,options)=>it.rebuildRoomIndex?it.rebuildRoomIndex(prefix,options):Promise.resolve(0),
  getValuesMany:keys=>it.getMany('values',keys),
  decodeStoredValue:(data,options)=>decodeValue(data,k=>it.get('blobs',k),options),
  async fileBranches(vp,{includeArchived=false,signal}={}){
    signal?.throwIfAborted();await flush();
    const key=normVP(vp);
    const dag=it.fileDagGet?await it.fileDagGet(key):null;
    const ptr=(it.devicePointerGet?await it.devicePointerGet(key):null)??null;
    const branches=Object.entries(dag?.branches??{})
      .filter(([,b])=>includeArchived||b.state==='active')
      .map(([branchId,b])=>({branchId,headRevision:b.head,baseRevision:b.base??null,state:b.state,updatedAt:b.updatedAt,selected:ptr?.branchId===branchId}));
    return {path:key,pointer:ptr,branches};
  },
  async filePointer(vp,{signal}={}){
    signal?.throwIfAborted();await flush();
    const key=normVP(vp);
    return (it.devicePointerGet?await it.devicePointerGet(key):null)??null;
  },
  async setFilePointer(vp,patch){
    const key=normVP(vp);
    if(!it.devicePointerPut)return null;
    const old=await it.devicePointerGet(key);
    const cloudGen=patch.cloudGeneration??patch.generation??old?.cloudGeneration??old?.generation??0;
    const next={
      deviceId:old?.deviceId??null,path:key,branchId:old?.branchId??'main',
      headRevision:old?.headRevision??null,baselineRevision:old?.baselineRevision??null,
      cloudRevision:old?.cloudRevision??null,
      localSeq:old?.localSeq??0,
      accountIntentGeneration:old?.accountIntentGeneration??0,
      pinned:Boolean(old?.pinned),...patch,
      cloudGeneration:cloudGen,generation:cloudGen,
      updatedAt:Date.now()
    };
    await it.devicePointerPut(key,next);
    return next;
  },
  // Atomic single-transaction settlement of file DAG, Device Pointer, and conditional outbox ACK (P0-03).
  async settleSyncedRecord(vp,entry,{deviceId=null,branchId='main',cloudRevision=null,cloudGeneration=null,accountIntentGeneration=null,createLocalBranch=false,expectedHash=undefined,signal}={}){
    signal?.throwIfAborted();
    const key=normVP(vp);
    for(let attempt=0;attempt<4;attempt++){
      const {meta,refs}=await it.state({metadataOnly:expectedHash===undefined,keys:[key],signal});
      if(expectedHash!==undefined&&(refs.get(key)??null)!==expectedHash)throw error('STALE_FORCE_PLAN');
      const existingDag=it.fileDagGet?await it.fileDagGet(key):null;
      const existingPtr=it.devicePointerGet?await it.devicePointerGet(key):null;
      const dag=existingDag?structuredClone(existingDag):{path:key,branches:{},nodes:{}};
      const now=Date.now();
      const targetBranch=branchId??existingPtr?.branchId??'main';
      let headRev=existingPtr?.headRevision??dag.branches[targetBranch]?.head??null;
      if(headRev&&dag.nodes[headRev]){
        if(cloudRevision)dag.nodes[headRev].cloudRevision=cloudRevision;
        if(createLocalBranch||!dag.branches[targetBranch]||dag.branches[targetBranch].head!==headRev){
          dag.branches[targetBranch]={head:headRev,base:dag.branches[targetBranch]?.base??dag.nodes[headRev].parentRevisionId??null,state:'active',updatedAt:now};
        }
      }
      const nextCloudGen=cloudGeneration!==null?Math.max(existingPtr?.cloudGeneration??existingPtr?.generation??0,cloudGeneration):(existingPtr?.cloudGeneration??existingPtr?.generation??0);
      const nextPtr={
        deviceId:deviceId??existingPtr?.deviceId??null,
        path:key,
        branchId:targetBranch,
        headRevision:headRev,
        baselineRevision:headRev,
        cloudRevision:cloudRevision??existingPtr?.cloudRevision??null,
        cloudGeneration:nextCloudGen,
        generation:nextCloudGen,
        localSeq:existingPtr?.localSeq??0,
        accountIntentGeneration:accountIntentGeneration??existingPtr?.accountIntentGeneration??0,
        pinned:Boolean(existingPtr?.pinned),
        updatedAt:now
      };
      try{
        await it.apply(meta.generation,{meta,fileUpdates:[[key,{dag,pointer:nextPtr}]],ackRecord:entry??null});
        return nextPtr;
      }catch(e){if(e.code!=='REVISION_CONFLICT'||attempt===3)throw e;}
    }
  },
  // File-level conflict preservation (PRD-15/17): deduplicates strictly by full
  // 64-hex revisionId; 100 replays create zero duplicate branches. Local Main stays intact.
  async preserveFileConflict(vp,{revisionId,branchId:preferredBranch=null,parentRevisionId=null,contentHash=null,committedAt=Date.now(),tombstone=false,value=null,attachments=[],source='cloud'}={},opts={}){
    if(!/^[a-f0-9]{64}$/.test(revisionId))throw error('INVALID_BRANCH');
    const key=normVP(vp),signal=opts.signal;
    await flush();
    for(let attempt=0;attempt<4;attempt++){
      signal?.throwIfAborted();
      const [kind,room]=key.split('/');
      if((kind==='chat'||kind==='agents')&&(await it.get('metadata','erased-room:'+room)||await it.get('metadata','deleted-room:'+room)))return false;
      const {meta}=await it.state({metadataOnly:true,signal});
      const existingDag=it.fileDagGet?await it.fileDagGet(key):null;
      const branchId=preferredBranch&&!(preferredBranch==='main'&&existingDag?.branches?.main&&existingDag.branches.main.head!==revisionId)
        ?preferredBranch:'cloud-'+revisionId;
      if(existingDag?.nodes?.[revisionId]&&existingDag?.branches?.[branchId]?.head===revisionId)return false;
      if(!preferredBranch&&(existingDag?.nodes?.[revisionId]||existingDag?.branches?.['cloud-'+revisionId]))return false;
      const values=new Map(),blobs=new Map();
      let valHash=null;
      if(!tombstone&&value!==null){
        const prepared=await prepareValue(value,{signal});
        valHash=prepared.hash;values.set(prepared.hash,prepared.data);
        for(const [h,b] of prepared.blobs)blobs.set(h,b);
      }
      const fileUpdates=[];
      const dag=existingDag?structuredClone(existingDag):{path:key,branches:{},nodes:{}};
      if(!dag.nodes[revisionId]){
        dag.nodes[revisionId]={revisionId,...(source==='cloud'?{cloudRevision:revisionId}:{source}),parentRevisionId,contentHash:contentHash??valHash,committedAt,tombstone:Boolean(tombstone),dependencyRefs:[],branchId,valueHash:valHash};
      }
      dag.branches[branchId]={head:revisionId,base:parentRevisionId,state:'active',updatedAt:Date.now()};
      fileUpdates.push([key,{dag}]);
      for(const att of attachments??[]){
        const attKey=normVP(att.path);
        const attPrepared=await prepareValue(att.value,{signal});
        values.set(attPrepared.hash,attPrepared.data);
        for(const [h,b] of attPrepared.blobs)blobs.set(h,b);
        const attDag=(it.fileDagGet?await it.fileDagGet(attKey):null)??{path:attKey,branches:{},nodes:{}};
        const attClone=structuredClone(attDag);
        attClone.nodes[att.revisionId??revisionId]={revisionId:att.revisionId??revisionId,cloudRevision:att.revisionId??revisionId,parentRevisionId:null,contentHash:attPrepared.hash,committedAt,tombstone:false,dependencyRefs:[],branchId,valueHash:attPrepared.hash};
        attClone.branches[branchId]={head:att.revisionId??revisionId,base:null,state:'active',updatedAt:Date.now()};
        fileUpdates.push([attKey,{dag:attClone}]);
      }
      try{
        await it.apply(meta.generation,{meta,values:[...values],blobs:[...blobs],fileUpdates});
        event('storage.conflict.preserved',Date.now());
        return true;
      }catch(e){if(e.code!=='REVISION_CONFLICT'||attempt===3)throw e;}
    }
  },
  // File-scoped branch select (PRD-04/16/30 & P0-02/P0-03): appends a proper global
  // version node for integrity verification while preserving sibling VPs untouched.
  async selectFileBranch(vp,branchId,{confirm=false,deviceId=null,generation=null,cloudGeneration=generation,cloudRevision=null,targetRevision=null,syncBranchHead=false,accountIntentGeneration=null,preserveUncommitted=true,pinned=true,clearOutbox=true,signal}={}){
    signal?.throwIfAborted();await flush();
    if(!confirm)throw error('CONFIRM_REQUIRED');
    const key=normVP(vp);
    for(let attempt=0;attempt<4;attempt++){
      const {meta,refs}=await it.state({signal});
      const existingDag=it.fileDagGet?await it.fileDagGet(key):null;
      const targetBranch=existingDag?.branches?.[branchId];
      const canSyncHead=Boolean(syncBranchHead&&targetRevision&&existingDag?.nodes?.[targetRevision]&&targetBranch?.state!=='archived');
      if((!targetBranch||targetBranch.state!=='active')&&!canSyncHead)throw error('INVALID_BRANCH');
      const existingPtr=it.devicePointerGet?await it.devicePointerGet(key):null;
      const curCloudGen=existingPtr?.cloudGeneration??existingPtr?.generation??0;
      if(cloudGeneration!==null&&curCloudGen>cloudGeneration)throw error('REVISION_CONFLICT');
      const resolvedHead=targetRevision&&existingDag?.nodes?.[targetRevision]?targetRevision:targetBranch.head;
      const dag=structuredClone(existingDag);
      let preservedBranch=null;
      const dirtyLocal=existingPtr?.headRevision&&existingPtr.headRevision!==existingPtr.baselineRevision;
      const hasOutbox=Boolean(await it.get('metadata','outbox:record:'+key));
      if(preserveUncommitted&&(dirtyLocal||hasOutbox)){
        const currentBranchId=existingPtr?.branchId??'main';
        if(currentBranchId!==branchId||existingPtr?.headRevision!==resolvedHead){
          preservedBranch='local-'+(existingPtr?.headRevision??'edit').slice(0,12);
          if(!dag.branches[preservedBranch]){
            dag.branches[preservedBranch]={head:existingPtr?.headRevision??dag.branches[currentBranchId]?.head??null,base:existingPtr?.baselineRevision??null,state:'active',updatedAt:Date.now()};
          }
        }
      }
      if(canSyncHead){
        dag.branches[branchId]={head:targetRevision,base:dag.branches[branchId]?.base??dag.nodes[targetRevision].parentRevisionId??null,state:'active',updatedAt:Date.now()};
      }
      const targetNode=dag.nodes?.[resolvedHead];
      if(!targetNode)throw error('VERSION_NOT_FOUND');
      const afterHash=targetNode.tombstone||!targetNode.valueHash?null:targetNode.valueHash;
      const gUpdate=await appendGlobalChange(meta,refs,key,afterHash,signal);
      const nextCloudGen=cloudGeneration!==null?cloudGeneration:curCloudGen;
      const nextPtr={
        deviceId:deviceId??existingPtr?.deviceId??null,
        path:key,branchId,headRevision:resolvedHead,baselineRevision:resolvedHead,
        cloudRevision:cloudRevision??targetNode.cloudRevision??resolvedHead,
        cloudGeneration:nextCloudGen,
        generation:nextCloudGen,
        localSeq:(existingPtr?.localSeq??0)+1,
        accountIntentGeneration:accountIntentGeneration??existingPtr?.accountIntentGeneration??0,
        pinned:Boolean(pinned),updatedAt:Date.now()
      };
      const eraseRecords=clearOutbox&&(preservedBranch!==null||dirtyLocal||hasOutbox)?[key]:[];
      try{
        await it.apply(meta.generation,{...gUpdate,fileUpdates:[[key,{dag,pointer:nextPtr}]],eraseRecords});
        if(gUpdate.headChanged){base=gUpdate.meta.head;announce(gUpdate.meta);}
        event('storage.pointer.select',Date.now());
        return {path:key,branchId,revision:resolvedHead,preservedBranch,pointer:nextPtr,committed:true};
      }catch(e){if(e.code!=='REVISION_CONFLICT'||attempt===3)throw e;}
    }
  },
  async archiveFileBranch(vp,branchId,{confirm=false,signal}={}){
    signal?.throwIfAborted();await flush();
    if(!confirm)throw error('CONFIRM_REQUIRED');
    const key=normVP(vp);
    if(branchId==='main')throw error('INVALID_BRANCH');
    const {meta}=await it.state({metadataOnly:true,signal});
    const dag=it.fileDagGet?structuredClone(await it.fileDagGet(key)):null;
    if(!dag?.branches?.[branchId]||dag.branches[branchId].state!=='active')throw error('INVALID_BRANCH');
    dag.branches[branchId].state='archived';dag.branches[branchId].updatedAt=Date.now();
    await it.apply(meta.generation,{meta,fileUpdates:[[key,{dag}]]});
    event('storage.branch.archived',Date.now());
    return {path:key,branchId,state:'archived',committed:true};
  },
  async recoverFileBranch(vp,branchId,{confirm=false,signal}={}){
    signal?.throwIfAborted();await flush();
    if(!confirm)throw error('CONFIRM_REQUIRED');
    const key=normVP(vp);
    const {meta}=await it.state({metadataOnly:true,signal});
    const dag=it.fileDagGet?structuredClone(await it.fileDagGet(key)):null;
    if(!dag?.branches?.[branchId]||dag.branches[branchId].state!=='archived')throw error('INVALID_BRANCH');
    dag.branches[branchId].state='active';dag.branches[branchId].updatedAt=Date.now();
    await it.apply(meta.generation,{meta,fileUpdates:[[key,{dag}]]});
    return {path:key,branchId,state:'active',committed:true};
  },
  async mergeFileBranch(vp,sourceBranchId,{confirm=false,signal}={}){
    signal?.throwIfAborted();await flush();
    if(!confirm)throw error('CONFIRM_REQUIRED');
    const key=normVP(vp);
    const {meta,refs}=await it.state({signal});
    const dag=it.fileDagGet?structuredClone(await it.fileDagGet(key)):null;
    const src=dag?.branches?.[sourceBranchId];
    if(!src||src.state!=='active')throw error('INVALID_BRANCH');
    const ptr=it.devicePointerGet?await it.devicePointerGet(key):null;
    const targetBranch=ptr?.branchId??'main';
    const srcNode=dag.nodes?.[src.head];
    if(!srcNode)throw error('VERSION_NOT_FOUND');
    const revId=await makeFileRev(key,ptr?.headRevision??null,srcNode.valueHash,srcNode.tombstone,[]);
    dag.nodes[revId]={revisionId:revId,parentRevisionId:ptr?.headRevision??null,contentHash:srcNode.contentHash,committedAt:Date.now(),tombstone:srcNode.tombstone,dependencyRefs:[],branchId:targetBranch,valueHash:srcNode.valueHash};
    dag.branches[targetBranch]={head:revId,base:dag.branches[targetBranch]?.base??null,state:'active',updatedAt:Date.now()};
    const afterHash=srcNode.tombstone||!srcNode.valueHash?null:srcNode.valueHash;
    const gUpdate=await appendGlobalChange(meta,refs,key,afterHash,signal);
    const cloudGen=ptr?.cloudGeneration??ptr?.generation??0;
    const nextPtr={...(ptr??{deviceId:null,path:key,accountIntentGeneration:0,pinned:false,cloudRevision:null}),branchId:targetBranch,headRevision:revId,cloudGeneration:cloudGen,generation:cloudGen,localSeq:(ptr?.localSeq??0)+1,updatedAt:Date.now()};
    await it.apply(meta.generation,{...gUpdate,recordChanges:cloudEnabled?[[key,srcNode.tombstone?null:srcNode.valueHash]]:[],fileUpdates:[[key,{dag,pointer:nextPtr}]]});
    if(gUpdate.headChanged){base=gUpdate.meta.head;announce(gUpdate.meta);}
    return {path:key,branchId:targetBranch,mergedFrom:sourceBranchId,revision:revId,committed:true};
  },
  async restoreFileRevision(vp,revisionId,{confirm=false,signal}={}){
    signal?.throwIfAborted();await flush();
    if(!confirm)throw error('CONFIRM_REQUIRED');
    const key=normVP(vp);
    const {meta,refs}=await it.state({signal});
    const dag=it.fileDagGet?structuredClone(await it.fileDagGet(key)):null;
    const node=dag?.nodes?.[revisionId];
    if(!node)throw error('VERSION_NOT_FOUND');
    const ptr=it.devicePointerGet?await it.devicePointerGet(key):null;
    const branchId=ptr?.branchId??'main';
    const nextRev=await makeFileRev(key,ptr?.headRevision??null,node.valueHash,node.tombstone,[]);
    dag.nodes[nextRev]={revisionId:nextRev,parentRevisionId:ptr?.headRevision??null,contentHash:node.contentHash,committedAt:Date.now(),tombstone:node.tombstone,dependencyRefs:[],branchId,valueHash:node.valueHash};
    dag.branches[branchId]={head:nextRev,base:dag.branches[branchId]?.base??null,state:'active',updatedAt:Date.now()};
    const afterHash=node.tombstone||!node.valueHash?null:node.valueHash;
    const gUpdate=await appendGlobalChange(meta,refs,key,afterHash,signal);
    const cloudGen=ptr?.cloudGeneration??ptr?.generation??0;
    const nextPtr={...(ptr??{deviceId:null,path:key,accountIntentGeneration:0,pinned:false,cloudRevision:null}),branchId,headRevision:nextRev,cloudGeneration:cloudGen,generation:cloudGen,localSeq:(ptr?.localSeq??0)+1,updatedAt:Date.now()};
    await it.apply(meta.generation,{...gUpdate,recordChanges:cloudEnabled?[[key,node.tombstone?null:node.valueHash]]:[],fileUpdates:[[key,{dag,pointer:nextPtr}]]});
    if(gUpdate.headChanged){base=gUpdate.meta.head;announce(gUpdate.meta);}
    return {path:key,branchId,restoredFrom:revisionId,revision:nextRev,committed:true};
  },
  deviceIdentityGet:async()=>(it.deviceIdentityGet?await it.deviceIdentityGet():null)??null,
  deviceIdentityPut:info=>it.deviceIdentityPut?it.deviceIdentityPut(info):Promise.resolve(),
  inspect,list,files,restore,branch,verify,download,uploadrecover,permanentErase,trimLocalCache,usage,
  status:()=>({state,pending:pending.size+writing}),
  retry:()=>{retries=0;return flush();},
  close:async()=>{await flush();closed=true;channel?.close();it.close();}
 };
}
