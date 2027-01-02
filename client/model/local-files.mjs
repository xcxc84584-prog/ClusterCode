import {localPath,verifyBlockPayloads} from '../data/block-tree.mjs';
import {revision,decodeValue} from '../data/version.mjs';
import {sha256} from '../data/stream.mjs';
import {createDocumentTree,documentRef,textRange,windowPatch,patchDocumentTree,MAX_WINDOW_BYTES,WINDOW_BYTES,treeValue} from '../data/document-range.mjs';
import {verifyNewBlocks,partialCommitManifest} from '../data/document-retry.mjs';
import {measureDelta,addCounter,reached,thresholds,backupDue} from '../data/delta-meter.mjs';

const fail=code=>Object.assign(Error(code),{code});
const id=()=>crypto.randomUUID(),WINDOW_MS=10_000,DAY_MS=86_400_000;
const pathKey=path=>{
 const key=localPath(path).slice('cluster/local/'.length);
 // The editor owns standalone documents. Existing chat projection records
 // retain their V1 integration until their member-aware migration is ready.
 if(!key.startsWith('documents/')||key.endsWith('/')||key.length>2048)throw fail('INVALID_DOCUMENT_PATH');
 return key;
};
const newMember=(createdAt,head,source=null,memberId=id())=>({id:memberId,createdAt,head,source,lease:null,request:null,epoch:0});
const byId=(f,member)=>{const m=f.members.find(m=>m.id===(member??f.main));if(!m)throw fail('MEMBER_NOT_FOUND');return m;};
const activeMember=m=>{if(m.deletedAt!=null)throw fail('MEMBER_DELETED');return m;};
const workKey=(path,member,session)=>[path,member,session];
const hasActiveLong=(m,now)=>m.lease?.mode==='long'&&m.lease.until>now;
const versionBody=v=>[v.member,v.previous,v.before,v.value,v.sequence,v.time,v.nonce];
async function newVersion(member,value,prev,time){const v={member,previous:prev?.id??null,before:prev?.value??null,value,sequence:(prev?.sequence??-1)+1,time,nonce:id()};return {...v,id:await sha256(JSON.stringify(versionBody(v)))};}
async function checkedVersion(it,version,member){const v=await it.get('memberVersions',version);if(!v||v.member!==member||v.id!==version||await sha256(JSON.stringify(versionBody(v)))!==version)throw fail('CORRUPT_MEMBER_VERSION');return v;}

// sessionStorage survives reload but may be cloned by window.open. Hold a
// Web Lock for the live context so cloned tabs cannot reuse its authority.
// Without Web Locks, use a fresh token rather than risk duplicate authority.
export async function resumeDocumentSession(scope){
 const key='cc.document-session:'+scope;
 try{
  if(!globalThis.navigator?.locks||!globalThis.sessionStorage)return {session:id(),close(){}};
  let session=sessionStorage.getItem(key)||id();
  for(let i=0;i<3;i++){
   let release,locked;
   const ready=new Promise(resolve=>{locked=resolve;});
   const hold=new Promise(resolve=>{release=resolve;});
   navigator.locks.request(key+':'+session,{ifAvailable:true},async lock=>{locked(!!lock);if(lock)await hold;}).catch(()=>locked(false));
   if(await ready){try{sessionStorage.setItem(key,session);}catch{release();return {session:id(),close(){}};}
    return {session,close:release};
   }
   session=id();
  }
 }catch{}
 return {session:id(),close(){}};
}

/** Same-principal browser editor. Every state transition and projection mutation
 * is revalidated by the IndexedDB generation CAS. Broadcasts are hints only. */
export function createLocalFiles(it,{session=id(),clock=Date.now,notify=()=>{},onHead=()=>{},onCommitted=()=>{}}={}){
 const listeners=new Set();let closed=false,device,autoDrain;
 const getDevice=async()=>device??=await it.localDevice();
 const ensureOpen=()=>{if(closed)throw fail('STORAGE_CLOSED');};
 const emit=path=>{for(const f of listeners)try{f('cluster/local/'+path);}catch{}};
 function changed(path){emit(path);try{notify(path);}catch{}}
 async function loadValue(hash){
  const data=await it.get('values',hash);if(!data||await sha256(JSON.stringify(data))!==hash)throw fail('CORRUPT_VALUE');
  const value=await decodeValue(data,k=>it.get('blobs',k),{verify:true});if(!(value instanceof Blob))throw fail('INVALID_DOCUMENT');return value;
 }
 async function validateRef(value,{deep=false}={}){const ref=await documentRef(it,value);await it.verifyBlob(ref.key,{deep});return ref;}
 async function state(path,{allowDeleted=false}={}){const file=await it.get('managedFiles',path);if(!file||file.deletedAt!=null&&!allowDeleted)throw fail('FILE_NOT_FOUND');return file;}
 async function head(m){return checkedVersion(it,m.head,m.id);}
 async function view(m){const v=await head(m);return {id:m.id,createdAt:m.createdAt,source:m.source,head:v.id,sequence:v.sequence,meter:m.meter??{committed:'0'},snapshots:m.snapshots??[],boundary:m.boundary??null,deletedAt:m.deletedAt??null};}
 function grant(m,deviceId,now){m.epoch++;m.lease={session,device:deviceId,epoch:m.epoch,mode:'normal',until:null,at:now};m.request=null;}
 function writable(m,expected,allowPending=false){if(m.lease?.session!==session||m.lease.epoch!==expected||m.request&&(!allowPending||m.request.phase!=='PENDING'))throw fail('IDENTITY_NOT_HELD');}
 function identity(m,now){
  const r=m.request,own=m.lease?.session===session,requester=r?.session===session;
  const status=r&&(own||requester)?r.phase:own?'EDITING':m.lease||r?'READ_ONLY':'FREE';
  return {status,epoch:own?m.lease.epoch:null,mode:hasActiveLong(m,now)?'long':'normal',lockedUntil:hasActiveLong(m,now)?m.lease.until:null,
    role:r?(requester?'requester':own?'owner':null):null,deadline:r&&(own||requester)?r.deadline:null,requestId:r&&(own||requester)?r.id:null};
 }
 function requireFile(file){if(!file)throw fail('FILE_NOT_FOUND');return file;}
 function requireActive(file){if(requireFile(file).deletedAt!=null)throw fail('FILE_DELETED');return file;}
 async function mutate(path,plan){
  ensureOpen();
  for(let attempt=0;attempt<12;attempt++){
   const {meta,refs}=await it.state({keys:[path]}),file=await it.get('managedFiles',path),expectedFileRevision=file?.revision??0,expectedProjection=refs.get(path),now=clock(),deviceId=await getDevice();
   const ctx={file,now,deviceId,versions:[],removeVersions:[],deleteFile:false,putWork:[],removeWork:[],values:[],blobs:[],trees:[],importTrees:[],restoreTask:null,restoreImport:false,meterDelta:0,projection:expectedProjection,result:null,dirty:true};
   await plan(ctx);ensureOpen();if(!ctx.dirty)return ctx.result;
   if(ctx.file&&!ctx.deleteFile)ctx.file={...ctx.file,revision:expectedFileRevision+1};
   const next=structuredClone(meta),changes=[],versions=[];
   if(ctx.meterDelta){next.deltaMeter={...next.deltaMeter,committed:addCounter(next.deltaMeter?.committed,ctx.meterDelta)};}
   if((ctx.projection??null)!==(expectedProjection??null)){
    const change={key:path,before:expectedProjection??null,after:ctx.projection};const node=await revision(meta.head,[change],{branch:meta.main,time:now});
    next.head=node.hash;next.branches[next.main].head=node.hash;next.depth++;versions.push(node);changes.push([path,ctx.projection]);
   }
   const scopedCAS={path,expectedFileRevision,expectedProjection,meterDelta:ctx.meterDelta};
   try{await it.apply(meta.generation,{meta:next,changes,versions,values:ctx.values,blobs:ctx.blobs,trees:ctx.trees,importTrees:ctx.importTrees,restoreTask:ctx.restoreTask,scopedCAS,managed:{path,file:ctx.file,versions:ctx.versions,removeVersions:ctx.removeVersions,deleteFile:ctx.deleteFile,restoreImport:ctx.restoreImport,putWork:ctx.putWork,removeWork:ctx.removeWork}});}
   catch(e){if(e.code==='REVISION_CONFLICT'&&attempt<11)continue;throw e;}
   if(changes.length)onHead(next,meta.head);changed(path);if(ctx.meterDelta)try{onCommitted();}catch{}return ctx.result;
  }
  throw fail('REVISION_CONFLICT');
 }
 const add=(ctx,p)=>{ctx.values.push([p.hash,p.data]);ctx.trees.push(p.tree);};
 function countCommit(ctx,m,v,delta,ref){
  ctx.meterDelta+=delta.total;
  m.meter={...m.meter,committed:addCounter(m.meter?.committed,delta.total)};
  if(reached(m.meter.committed,m.meter.snapshotBaseline,thresholds.snapshot)){
   (m.snapshots??=[]).push({version:v.id,value:v.value,tree:ref.key??ref.tree?.key,rootHash:(ref.manifest??ref.tree.manifest).root?.hash??null,time:ctx.now,baseline:m.meter.committed});
   m.meter.snapshotBaseline=m.meter.committed;
  }
 }
 async function create(path,text='',{signal,readOnly=false}={}){
  path=pathKey(path);const prepared=await createDocumentTree(text,{signal});
  return mutate(path,async ctx=>{
   signal?.throwIfAborted();if(ctx.file||ctx.projection!==undefined)throw fail('FILE_EXISTS');
   const memberId=id(),v=await newVersion(memberId,prepared.hash,null,ctx.now),m=newMember(ctx.now,v.id,null,memberId);
   if(!readOnly)grant(m,ctx.deviceId,ctx.now);ctx.file={id:id(),main:m.id,members:[m]};ctx.versions.push(v);add(ctx,prepared);
   countCommit(ctx,m,v,measureDelta(undefined,prepared.tree.manifest),prepared);ctx.projection=v.value;ctx.result={member:m.id,head:v.id,epoch:m.lease?.epoch??null,size:prepared.tree.manifest.size};
  });
 }
 async function list(){ensureOpen();return (await it.entries('managedFiles')).filter(([,f])=>f.deletedAt==null).map(([p])=>'cluster/local/'+p).sort();}
 async function info(path){path=pathKey(path);const f=await state(path,{allowDeleted:true}),members=[];for(const m of f.members)members.push({...await view(m),main:m.id===f.main,identity:identity(m,clock())});return {id:f.id,main:f.main,members,deletedAt:f.deletedAt??null};}
 async function read(path,member,version){path=pathKey(path);const f=await state(path),m=activeMember(byId(f,member)),v=version?await retainedVersion(m,version):await head(m);return {member:m.id,head:v.id,blob:await loadValue(v.value)};}
 async function stat(path,member){
  path=pathKey(path);const f=await state(path),m=activeMember(byId(f,member)),v=await head(m);
  const ref=await documentRef(it,v.value,{rangeOnly:true});return {member:m.id,head:v.id,size:ref.manifest.size};
 }
 async function readWindow(path,member,{version,start=0,end,limit=WINDOW_BYTES,working=true,signal}={}){
  path=pathKey(path);const f=await state(path),m=activeMember(byId(f,member)),v=version?await retainedVersion(m,version):await head(m);
  const work=!version&&working?await it.get('memberWork',workKey(path,m.id,session)):null;
  const valid=work?.base===v.id?work:null,ref=await documentRef(it,valid?.value??v.value,{rangeOnly:true});
  const page=await textRange(it,ref,{start,end,limit,signal});
  return {...page,member:m.id,head:v.id,value:ref.value,revision:valid?.revision??null,dirty:!!valid,delta:valid?.delta??null};
 }
 async function copyTo(path,member,version,sink,{working=false,signal}={}){
  path=pathKey(path);const f=await state(path),m=activeMember(byId(f,member)),v=version?await retainedVersion(m,version):await head(m);
  const work=!version&&working?await it.get('memberWork',workKey(path,m.id,session)):null,ref=await documentRef(it,work?.base===v.id?work.value:v.value);
  const bytes=await it.copyBlob(ref.key,sink,{signal});return {bytes,value:ref.value};
 }
 async function request(path,member){
  path=pathKey(path);
  return mutate(path,async ctx=>{
   const m=byId(requireFile(ctx.file),member);
   if(m.request&&ctx.now<m.request.deadline+60_000){ctx.dirty=false;ctx.result=identity(m,ctx.now);return;}
   const expired=!!m.request;if(expired)m.request=null;
   if(m.lease?.session===session){ctx.dirty=expired;ctx.result=identity(m,ctx.now);return;}
   if(hasActiveLong(m,ctx.now)){ctx.dirty=false;ctx.result={...identity(m,ctx.now),status:'LONG_LOCKED'};return;}
   if(!m.lease){await validateRef((await head(m)).value);grant(m,ctx.deviceId,ctx.now);}
   else m.request={id:id(),session,device:ctx.deviceId,deadline:ctx.now+WINDOW_MS,phase:'PENDING',fromEpoch:m.lease.epoch};
   ctx.result=identity(m,ctx.now);
  });
 }
 async function status(path,member){
  path=pathKey(path);const m=byId(await state(path,{allowDeleted:true}),member),now=clock();
  if(!m.request||now<m.request.deadline+60_000)return identity(m,now);
  return mutate(path,async ctx=>{const current=byId(requireFile(ctx.file),member);if(current.request&&ctx.now>=current.request.deadline+60_000)current.request=null;else ctx.dirty=false;ctx.result=identity(current,ctx.now);});
 }
 async function reject(path,member,requestId){
  path=pathKey(path);return mutate(path,async ctx=>{
   const m=byId(requireFile(ctx.file),member),r=m.request;
   if(!r||r.id!==requestId||r.phase!=='PENDING'||ctx.now>=r.deadline||m.lease?.session!==session)throw fail('REQUEST_NOT_REJECTABLE');
   m.request=null;ctx.result=identity(m,ctx.now);
  });
 }
 async function cancel(path,member,requestId){
  path=pathKey(path);return mutate(path,async ctx=>{
   const m=byId(requireFile(ctx.file),member),r=m.request;
   if(!r||r.id!==requestId||r.session!==session||r.phase!=='PENDING')throw fail('REQUEST_NOT_CANCELLABLE');
   m.request=null;ctx.result=identity(m,ctx.now);
  });
 }
 async function advance(path,member,requestId){
  const key=pathKey(path);
  // Persist the TRANSFERRING boundary first, fencing off both editors.
  const first=await mutate(key,async ctx=>{
   const m=byId(requireFile(ctx.file),member),r=m.request;
   if(!r||r.id!==requestId||r.session!==session||ctx.now>=r.deadline+60_000)throw fail('REQUEST_NOT_FOUND');
   if(r.phase==='TRANSFERRING'){ctx.dirty=false;ctx.result=identity(m,ctx.now);return;}
   if(ctx.now<r.deadline){ctx.dirty=false;ctx.result=identity(m,ctx.now);return;}
   r.phase='TRANSFERRING';ctx.result=identity(m,ctx.now);
  });
  if(first.status!=='TRANSFERRING')return first;
  // The candidate editor receives an identity only after validating current
  // effective Data. Any intervening generation change forces revalidation.
  return mutate(key,async ctx=>{
   const m=byId(requireFile(ctx.file),member),r=m.request;
   if(!r||r.id!==requestId||r.session!==session||r.phase!=='TRANSFERRING'||ctx.now>=r.deadline+60_000)throw fail('REQUEST_NOT_FOUND');
   await validateRef((await head(m)).value);grant(m,ctx.deviceId,ctx.now);ctx.result=identity(m,ctx.now);
  });
 }
 async function release(path,member,epoch){
  path=pathKey(path);return mutate(path,async ctx=>{const m=byId(requireFile(ctx.file),member);writable(m,epoch);if(hasActiveLong(m,ctx.now))throw fail('LONG_LOCKED');m.lease=null;ctx.result=identity(m,ctx.now);});
 }
 async function lock(path,member,epoch,hours){
  if(!Number.isFinite(hours)||hours<=0||hours>24)throw fail('INVALID_DURATION');
  path=pathKey(path);return mutate(path,async ctx=>{const m=byId(requireFile(ctx.file),member);writable(m,epoch);if(hasActiveLong(m,ctx.now))throw fail('LONG_LOCKED');m.lease={...m.lease,mode:'long',until:ctx.now+hours*DAY_MS/24};ctx.result=identity(m,ctx.now);});
 }
 async function unlock(path,member){
  path=pathKey(path);return mutate(path,async ctx=>{const m=byId(requireFile(ctx.file),member);if(m.lease?.mode!=='long'||m.lease.device!==ctx.deviceId)throw fail('LONG_LOCK_NOT_HELD');m.lease={...m.lease,mode:'normal',until:null};ctx.result=identity(m,ctx.now);});
 }
 async function draftInfo(path,member){
  path=pathKey(path);const f=await state(path),m=byId(f,member),w=await it.get('memberWork',workKey(path,m.id,session));
  if(!w)return null;const ref=await documentRef(it,w.value);return {base:w.base,revision:w.revision,size:ref.manifest.size,value:w.value,delta:w.delta??null,failedBlocks:w.failedBlocks??[]};
 }
 async function draft(path,member){const w=await draftInfo(path,member);return w?{...w,blob:await loadValue(w.value)}:null;}
 async function stageEdit(path,member,epoch,expected,calculate,{signal,maxWindow}={}){
  path=pathKey(path);
  const written=await mutate(path,async ctx=>{
   signal?.throwIfAborted();const m=activeMember(byId(requireActive(ctx.file),member));writable(m,epoch,true);if(m.request&&ctx.now>=m.request.deadline)throw fail('IDENTITY_NOT_HELD');
   const key=workKey(path,m.id,session),old=await it.get('memberWork',key),v=await head(m);
   if(old&&old.base!==v.id)throw fail('STALE_WORK');
   const current=await documentRef(it,old?.value??v.value);
   if(expected.value!==undefined?expected.value!==current.value:expected.head!==m.head)throw fail('STALE_WINDOW');
   const edit=await calculate(current);if(!edit||!edit.patch){ctx.dirty=false;ctx.result={member:m.id,head:v.id,value:current.value,revision:old?.revision??null,dirty:!!old,size:current.manifest.size,start:edit?.start??0,end:edit?.end??current.manifest.size,delta:old?.delta??null};return;}
   const {patch}=edit;if(maxWindow&&edit.end-edit.start+patch.insert.size-(patch.end-patch.start)>maxWindow)throw fail('WINDOW_TOO_LARGE');const p=await patchDocumentTree(current,edit.start+patch.start,edit.start+patch.end,patch.insert,{signal});
   const baseline=await documentRef(it,v.value),delta=measureDelta(baseline.manifest,p.tree.manifest);
   const revision=id(),row={path,member:m.id,session,device:ctx.deviceId,base:v.id,value:p.hash,revision,time:ctx.now,bytes:delta.total,delta};
   ctx.putWork.push([key,row]);add(ctx,p);ctx.result={member:m.id,head:v.id,value:p.hash,revision,dirty:true,size:p.tree.manifest.size,start:edit.start,end:edit.end+patch.insert.size-(patch.end-patch.start),delta};
  });
  if(written.dirty){await autoCommit();const file=await state(path),m=byId(file,member),w=await it.get('memberWork',workKey(path,m.id,session)),v=await head(m);
   // If this exact candidate was auto-committed, the window contents stay
   // valid, but its base version and working revision must be advanced.
   if(!w&&v.value===written.value)return {...written,head:v.id,revision:null,dirty:false,delta:null};
   if(w?.value===written.value&&w.base===v.id)return {...written,head:v.id,revision:w.revision,delta:w.delta,failedBlocks:w.failedBlocks??[]};
  }
  return written;
 }
 async function stageWindow(path,member,epoch,window,text,{signal}={}){
  if(!window||typeof window.value!=='string'||!Number.isSafeInteger(window.start)||!Number.isSafeInteger(window.end)||window.end-window.start>MAX_WINDOW_BYTES||new Blob([String(text)]).size>MAX_WINDOW_BYTES-8)throw fail('WINDOW_TOO_LARGE');
  return stageEdit(path,member,epoch,window,async ref=>{
   const page=await textRange(it,ref,{start:window.start,end:window.end,signal});
   if(page.start!==window.start||page.end!==window.end)throw fail('INVALID_RANGE');
   const patch=windowPatch(page.text,text);return {start:page.start,end:page.end,patch};
  },{signal,maxWindow:MAX_WINDOW_BYTES});
 }
 // Whole-text compatibility is intentionally bound. Large documents must use
 // a window token/byte range or explicit import; never reconstruct them on input.
 async function stage(path,member,epoch,base,text){
  const next=text instanceof Blob?await text.text():String(text);if(new Blob([next]).size>2_097_152)throw fail('USE_RANGE_WRITE');
  return stageEdit(path,member,epoch,{head:base},async ref=>{
   if(ref.manifest.size>2_097_152)throw fail('USE_RANGE_WRITE');
   const raw=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await (await it.readBlobRange(ref.key)).arrayBuffer());
   return {start:0,end:ref.manifest.size,patch:windowPatch(raw,next)};
  });
 }
 async function subFrom(ctx,source,sourceVersion,value=sourceVersion.value){
  const memberId=id(),initial=await newVersion(memberId,sourceVersion.value,null,ctx.now),m=newMember(ctx.now,initial.id,{member:source.id,version:sourceVersion.id},memberId);
  ctx.file.members.push(m);ctx.versions.push(initial);
  if(value!==initial.value){const v=await newVersion(memberId,value,initial,ctx.now);m.head=v.id;ctx.versions.push(v);}
  return m;
 }
 async function createSub(path,source,version){
  path=pathKey(path);return mutate(path,async ctx=>{
   const m=activeMember(byId(requireActive(ctx.file),source)),v=version?await retainedVersion(m,version):await head(m);if(!await it.has('values',v.value))throw fail('CORRUPT_VALUE');
   const sub=await subFrom(ctx,m,v);grant(sub,ctx.deviceId,ctx.now);ctx.result={member:sub.id,head:sub.head,epoch:sub.lease.epoch};
  });
 }
 async function protectConflicts(ctx,path,m,v,actor=session){
   const recovered=[];
   for(const [otherKey,row] of await it.entries('memberWork')){
    if(row.path!==path||row.member!==m.id||row.session===actor||row.base===v.id)continue;
    const source=await checkedVersion(it,row.base,m.id);const candidate=await validateRef(row.value);
    if(row.value!==v.value){const sub=await subFrom(ctx,m,source,row.value),subVersion=ctx.versions.find(v=>v.id===sub.head),original=await documentRef(it,source.value);countCommit(ctx,sub,subVersion,measureDelta(original.manifest,candidate.manifest),candidate);recovered.push(sub.id);}
    ctx.removeWork.push(otherKey);
   }
  return recovered;
 }
 async function commitWork(path,member,epoch,workRevision,actor=session,automatic=false){
  path=pathKey(path);return mutate(path,async ctx=>{
   const m=activeMember(byId(requireActive(ctx.file),member)),key=workKey(path,m.id,actor),work=await it.get('memberWork',key);
   if(automatic){
    if(!work||m.lease?.session!==actor||m.lease?.device!==ctx.deviceId||m.lease?.epoch!==epoch||m.request||work.device&&work.device!==ctx.deviceId)throw fail('IDENTITY_NOT_HELD');
   }else writable(m,epoch);
   if(!work){ctx.dirty=false;ctx.result={head:m.head,unchanged:true};return;}
   if(work.revision!==workRevision||work.base!==m.head)throw fail('STALE_WORK');
   const prev=await head(m),candidate=await documentRef(it,work.value),original=await documentRef(it,prev.value);
   const failedBlocks=await verifyNewBlocks(original.manifest,candidate.manifest,k=>it.readBlock(k));
   if(failedBlocks.length){
    // Preserve the entire desired candidate as Dirty. Only independent,
    // reference-delimited gaps may form a legal intermediate root; other
    // edits remain staged and retry against the new verified base.
    let mixed;try{mixed=await partialCommitManifest(original.manifest,candidate.manifest,failedBlocks);if(mixed)await verifyBlockPayloads(mixed,k=>it.readBlock(k));}catch{mixed=null;}
    if(!mixed){ctx.putWork.push([key,{...work,failedBlocks}]);ctx.result={head:prev.id,dirty:true,partial:false,revision:work.revision,failedBlocks,status:'PENDING_BLOCKS'};return;}
    // A partial root must still be wholly available. No mixed version is
    // published if an inherited block is also unavailable.
    const prepared=await treeValue({manifest:mixed,blocks:[]}),delta=measureDelta(original.manifest,mixed),v=await newVersion(m.id,prepared.hash,prev,ctx.now);
    const recovered=await protectConflicts(ctx,path,m,v,actor);add(ctx,prepared);
    m.head=v.id;ctx.versions.push(v);countCommit(ctx,m,v,delta,prepared);if(ctx.file.main===m.id)ctx.projection=v.value;
    const remaining=measureDelta(mixed,candidate.manifest);ctx.putWork.push([key,{...work,base:v.id,delta:remaining,bytes:remaining.total,failedBlocks}]);
    ctx.result={head:v.id,recovered,delta,dirty:true,partial:true,revision:work.revision,failedBlocks,status:'PENDING_BLOCKS'};return;
   }
   await it.verifyBlob(candidate.key);
   const delta=measureDelta(original.manifest,candidate.manifest),v=await newVersion(m.id,work.value,prev,ctx.now);
   const recovered=await protectConflicts(ctx,path,m,v,actor);
   m.head=v.id;ctx.versions.push(v);ctx.removeWork.push(key);countCommit(ctx,m,v,delta,candidate);if(ctx.file.main===m.id)ctx.projection=v.value;ctx.result={head:v.id,recovered,delta,dirty:false};
  });
 }
 const commit=(path,member,epoch,revision)=>commitWork(path,member,epoch,revision);
 async function pendingRows(){
  const device=await getDevice(),rows=[];
  for(const [,w] of await it.entries('memberWork')){
   if(w.device&&w.device!==device)continue;
   let delta=w.delta;
   if(!delta){const v=await checkedVersion(it,w.base,w.member);delta=measureDelta((await documentRef(it,v.value)).manifest,(await documentRef(it,w.value)).manifest);}
   rows.push({...w,delta});
  }
  return rows;
 }
 async function meter(){
  const {meta}=await it.state({metadataOnly:true}),rows=await pendingRows(),m={...meta.deltaMeter,...await it.backupMeter((await it.getMount())?.id??null)};
  return {pending:rows.reduce((n,w)=>n+w.delta.total,0),pendingCount:rows.length,committed:m.committed??'0',legacyCommitted:m.legacyCommitted??'0',diffBaseline:m.diffBaseline??'0',fullBaseline:m.fullBaseline??'0',backupDue:backupDue(m),thresholds,scope:'account-local'};
 }
 async function autoCommit(){
  if(autoDrain)return autoDrain;
  autoDrain=(async()=>{
   const rows=await pendingRows(),total=rows.reduce((n,w)=>n+w.delta.total,0);
   if(total<=thresholds.pending)return {triggered:false,pending:total};
   const completed=[],failed=[];
   for(const w of rows.sort((a,b)=>a.time-b.time||a.revision.localeCompare(b.revision))){
    try{const f=await state(w.path),m=byId(f,w.member);const r=await commitWork('cluster/local/'+w.path,w.member,m.lease?.epoch,w.revision,w.session,true);if(r.dirty)failed.push({path:'cluster/local/'+w.path,member:w.member,code:r.status,failedBlocks:r.failedBlocks});if(!r.dirty||r.partial)completed.push({path:'cluster/local/'+w.path,member:w.member,head:r.head,partial:!!r.partial});}
    catch(e){failed.push({path:'cluster/local/'+w.path,member:w.member,code:e.code??e.name??'ERROR'});}
   }
   return {triggered:true,completed,failed};
  })().finally(()=>{autoDrain=null;});return autoDrain;
 }
 async function switchMain(path,member){
  path=pathKey(path);return mutate(path,async ctx=>{
   const file=requireActive(ctx.file),target=activeMember(byId(file,member));
   // A07: exact logical file member set, not neighboring documents.
   for(const m of file.members){writable(m,m.lease?.epoch);await validateRef((await head(m)).value);}
   if(file.main===target.id){ctx.dirty=false;ctx.result={main:target.id};return;}
   file.main=target.id;ctx.projection=(await head(target)).value;ctx.result={main:target.id};
  });
 }
 async function restore(path,member,epoch,version){
  path=pathKey(path);return mutate(path,async ctx=>{
   const m=activeMember(byId(requireActive(ctx.file),member));writable(m,epoch);const target=await retainedVersion(m,version),prev=await head(m);
   if(await it.get('memberWork',workKey(path,m.id,session)))throw fail('PENDING_WORK');
   const candidate=await validateRef(target.value);if(target.value===prev.value){ctx.dirty=false;ctx.result={head:prev.id,unchanged:true};return;}
   const v=await newVersion(m.id,target.value,prev,ctx.now);const recovered=await protectConflicts(ctx,path,m,v);m.head=v.id;ctx.versions.push(v);const original=await documentRef(it,prev.value);countCommit(ctx,m,v,measureDelta(original.manifest,candidate.manifest),candidate);if(ctx.file.main===m.id)ctx.projection=v.value;ctx.result={head:v.id,recovered};
  });
 }
 // Exact-set recovery uses the same generation-CAS transaction and editor
 // identities as ordinary commits. Imported histories never replace a live
 // chain; recovery appends a new tip and archives displaced members.
 async function restoreFile(path,target,{expectedId,prepared,progress,signal,remove=false,expectedHeads,waitingRequest,force=false}={}){
  const key=pathKey(path),leaseIds=[];
  const original=await it.get('managedFiles',key);
  if(original&&original.id!==expectedId)throw fail('RESTORE_PATH_CONFLICT');
  if(!original&&expectedId)throw fail('STALE_RESTORE_PLAN');
  const exactHeads=f=>f?.members?.filter(m=>!m.deletedAt).map(m=>m.head);
  if(expectedHeads&&JSON.stringify(exactHeads(original))!==JSON.stringify(expectedHeads))throw fail('STALE_RESTORE_PLAN');
  try{
   if(original&&!original.deletedAt){
    for(const m of original.members.filter(m=>!m.deletedAt)){
     signal?.throwIfAborted();if(!force&&waitingRequest?.member===m.id){const current=await status(path,m.id);if(current.requestId!==waitingRequest.id&&current.status!=='FREE'&&current.status!=='EDITING')throw Object.assign(fail('RESTORE_REJECTED'),{request:waitingRequest});}
     let x=await request(path,m.id);
     if(['PENDING','TRANSFERRING'].includes(x.status)&&x.role==='requester'&&clock()>=x.deadline)x=await advance(path,m.id,x.requestId);
     if(x.status!=='EDITING'||x.role)throw Object.assign(fail(x.status==='LONG_LOCKED'?'LONG_LOCKED':'RESTORE_IDENTITY_WAIT'),{request:x.role==='requester'?{member:m.id,id:x.requestId}:undefined});
     leaseIds.push([m.id,x.epoch]);
    }
   }
   return await mutate(key,async ctx=>{
    signal?.throwIfAborted();const file=ctx.file;
    if((file?.id??null)!==(expectedId??null))throw fail('RESTORE_PATH_CONFLICT');
    if(expectedHeads&&JSON.stringify(exactHeads(file))!==JSON.stringify(expectedHeads))throw fail('STALE_RESTORE_PLAN');
    if(file&&!file.deletedAt){for(const m of file.members.filter(m=>!m.deletedAt)){const held=leaseIds.find(([id])=>id===m.id);if(!held)throw fail('RESTORE_IDENTITY_WAIT');writable(m,held[1]);}}
    if((await it.entries('memberWork')).some(([,row])=>row.path===key))throw fail('PENDING_WORK');
    ctx.restoreTask=progress;ctx.restoreImport=true;
    if(remove){
     if(!file||file.deletedAt){throw fail('STALE_RESTORE_PLAN');}
     if(expectedHeads&&JSON.stringify(file.members.filter(m=>!m.deletedAt).map(m=>m.head))!==JSON.stringify(expectedHeads))throw fail('STALE_RESTORE_PLAN');
     file.deletedAt=ctx.now;file.deleteMarker=id();for(const m of file.members){m.lease=null;m.request=null;}ctx.projection=null;ctx.result={deleted:true};return;
    }
    if(file&&file.id!==target.id)throw fail('RESTORE_PATH_CONFLICT');
    // Stable logical/member ids cannot be reclaimed at another path.
    const wanted=new Set(target.members.map(m=>m.id));for(const [other,f] of await it.entries('managedFiles'))if(other!==key&&(f.id===target.id||f.members.some(m=>wanted.has(m.id))))throw fail('RESTORE_ID_CONFLICT');
    const result=file??{id:target.id,main:target.main,members:[]};delete result.deletedAt;delete result.deleteMarker;
    const refs=prepared.refs;
    for(const row of refs.values()){if(!await it.has('values',row.value))ctx.values.push([row.value,row.data]);if(row.importNeeded)ctx.importTrees.push({key:row.key,manifest:row.manifest,blocks:row.blocks,lazyBackup:row.lazyBackup});}
    for(const desired of target.members){
     let m=result.members.find(x=>x.id===desired.id),v=desired.version;
     const ref=refs.get(v.value);if(!ref)throw fail('MISSING_BACKUP_DATA');
     if(m){
      if(JSON.stringify(m.source)!==JSON.stringify(desired.source))throw fail('CORRUPT_SOURCE_VERSION');
      if(desired.deletedAt)m.deletedAt=desired.deletedAt;else delete m.deletedAt;const previous=await head(m);
      if(previous.value!==v.value){const prevRef=await documentRef(it,previous.value);v=await newVersion(m.id,v.value,previous,ctx.now);ctx.versions.push(v);m.head=v.id;countCommit(ctx,m,v,measureDelta(prevRef.manifest,ref.manifest),ref);}
     }else{
      // Older checkpoint archives only have one tip. If its parent history
      // is missing, start an honest new chain rather than forging ancestors.
      const history=desired.history??[];
      if(!history.length){v=await newVersion(desired.id,v.value,null,ctx.now);ctx.versions.push(v);}
      else{for(const h of history)ctx.versions.push(h);}
      m=newMember(desired.createdAt,v.id,history.length||desired.sourceVersion?.value===v.value?desired.source:null,desired.id);if(desired.deletedAt)m.deletedAt=desired.deletedAt;if(history.length){m.boundary=desired.boundary??undefined;m.snapshots=desired.snapshots??[];m.meter=desired.meter??undefined;}
      result.members.push(m);if(!progress.task.lazy)countCommit(ctx,m,v,measureDelta(undefined,ref.manifest),ref);
     }
     if(desired.sourceVersion&&!await it.has('memberVersions',desired.sourceVersion.id)&&!ctx.versions.some(x=>x.id===desired.sourceVersion.id))ctx.versions.push(desired.sourceVersion);
     m.lease=null;m.request=null;
    }
    for(const m of result.members)if(!wanted.has(m.id)&&!m.deletedAt){m.deletedAt=ctx.now;m.lease=null;m.request=null;}
    result.main=target.main;ctx.file=result;ctx.projection=target.members.find(m=>m.id===target.main).version.value;
    // Recovered Dirty records remain separately addressed by the restore
    // session and are never silently promoted to current HEAD. Missing legacy
    // Dirty bases are fenced rather than fabricated.
    for(const w of prepared.dirty??[]){const m=result.members.find(x=>x.id===w.member);if(!m)throw fail('DIRTY_BASE_UNAVAILABLE');if(!await it.has('memberVersions',w.base)&&!ctx.versions.some(v=>v.id===w.base)){if(w.baseVersion?.id!==w.base||w.baseVersion.member!==m.id)throw fail('DIRTY_BASE_UNAVAILABLE');ctx.versions.push(w.baseVersion);}const token='recovered:'+progress.id+':'+w.revision;ctx.putWork.push([workKey(key,m.id,token),{...w,path:key,session:token,device:ctx.deviceId}]);}
    ctx.result={main:result.main,members:target.members.length};
   });
  }finally{
   // A completed file releases all restore identities in the same commit.
   // Failed attempts release already-acquired ordinary leases and leave
   // requested identities pending for the normal deadline/retry path.
   for(const [member,epoch] of leaseIds)try{await release(path,member,epoch);}catch{}
  }
 }
 async function verify(){
  const owners=new Map(),known=new Set();
  for(const [path,file] of await it.entries('managedFiles')){
   if(!file.members.length||file.members.filter(m=>m.id===file.main).length!==1)throw fail('INVALID_MAIN_PROJECTION');
   const main=byId(file),version=await head(main);if(file.deletedAt!=null?await it.get('objects',path)!==undefined:await it.get('objects',path)!==version.value)throw fail('INVALID_MAIN_PROJECTION');
   for(const m of file.members){if(owners.has(m.id))throw fail('DUPLICATE_MEMBER');owners.set(m.id,path);let cursor=m.head,child=null;
    while(cursor){if(known.has(cursor))throw fail('CORRUPT_MEMBER_VERSION');known.add(cursor);const v=await checkedVersion(it,cursor,m.id);
     if(child&&(child.sequence!==v.sequence+1||child.before!==v.value))throw fail('CORRUPT_MEMBER_VERSION');child=v;cursor=v.id===m.boundary?.version?null:v.previous;
    }
    if(!child)throw fail('CORRUPT_MEMBER_VERSION');
    if(m.boundary){const ref=await documentRef(it,child.value),b=m.boundary;if(child.id!==b.version||child.value!==b.value||ref.key!==b.tree||(ref.manifest.root?.hash??null)!==b.rootHash)throw fail('CORRUPT_BOUNDARY_SNAPSHOT');}
    else if(child.sequence!==0||child.before!==null)throw fail('CORRUPT_MEMBER_VERSION');
    if(m.source){if(!file.members.some(other=>other.id===m.source.member&&other.id!==m.id))throw fail('CORRUPT_SOURCE_VERSION');const src=await checkedVersion(it,m.source.version,m.source.member);if(!m.boundary&&src.value!==child.value)throw fail('CORRUPT_SOURCE_VERSION');}
   }
  }
  for(const [,row] of await it.entries('memberWork')){if(owners.get(row.member)!==row.path)throw fail('ORPHAN_WORK');await checkedVersion(it,row.base,row.member);}
  return {files:new Set(owners.values()).size,members:owners.size,versions:known.size};
 }
 async function folderAccess(path){
  const canonical=localPath(path);if(!canonical.endsWith('/'))throw fail('INVALID_FOLDER');
  const prefix=canonical.slice('cluster/local/'.length),now=clock(),missing=[],locks=[];
  for(const [key,file] of await it.entries('managedFiles'))if(key.startsWith(prefix)){
   const main=byId(file);if(main.lease?.session!==session||main.request)missing.push('cluster/local/'+key);
   for(const m of file.members)if(hasActiveLong(m,now)&&m.lease.session!==session)locks.push({path:'cluster/local/'+key,member:m.id,until:m.lease.until});
  }
  return {allowed:!missing.length&&!locks.length,missing,locks,scope:'managed-documents'};
 }
 async function chain(m){
  const rows=[],seen=new Set();let cursor=m.head;
  while(cursor){if(seen.has(cursor)||rows.length>=10000)throw fail('CORRUPT_MEMBER_VERSION');seen.add(cursor);const v=await checkedVersion(it,cursor,m.id);if(rows.length&&(rows.at(-1).before!==v.value||rows.at(-1).sequence!==v.sequence+1))throw fail('CORRUPT_MEMBER_VERSION');rows.push(v);if(v.id===m.boundary?.version)break;cursor=v.previous;}
  const first=rows.at(-1);if(!first||m.boundary&&first.id!==m.boundary.version||!m.boundary&&(first.previous!==null||first.sequence!==0))throw fail('CORRUPT_MEMBER_VERSION');return rows;
 }
 async function retainedVersion(m,version){if(version===m.head)return head(m);const found=(await chain(m)).find(v=>v.id===version);if(!found)throw fail('VERSION_NOT_RETAINED');return found;}
 async function versions(path,member){path=pathKey(path);return chain(activeMember(byId(await state(path),member)));}
 async function pruneHistory(path,member,boundary,{confirm=false}={}){
  path=pathKey(path);return mutate(path,async ctx=>{
   const f=requireActive(ctx.file),m=activeMember(byId(f,member));writable(m,m.lease?.epoch);
   const rows=await chain(m),position=rows.findIndex(v=>v.id===boundary);if(position===-1)throw fail('VERSION_NOT_RETAINED');
   const oldest=rows[position],expired=rows.slice(position+1);
   const ref=await validateRef(oldest.value,{deep:true});
   const work=await it.entries('memberWork'),fixed=new Set(f.members.flatMap(other=>other.source?.member===m.id?[other.source.version]:[]));
   for(const [,w] of work)if(w.member===m.id)fixed.add(w.base);
   const removals=expired.filter(v=>!fixed.has(v.id));
   ctx.result={boundary:oldest.id,pruned:expired.length,pinned:expired.length-removals.length,confirmed:confirm};
   if(!confirm||!expired.length){ctx.dirty=false;return;}
   const snapshot={version:oldest.id,value:oldest.value,tree:ref.key,rootHash:ref.manifest.root?.hash??null,time:ctx.now,kind:'boundary'};
   m.boundary=snapshot;m.snapshots=[...(m.snapshots??[]).filter(s=>rows.slice(0,position+1).some(v=>v.id===s.version)&&s.version!==oldest.id),snapshot];ctx.removeVersions.push(...removals.map(v=>v.id));
  });
 }
 function allIdentities(f){for(const m of f.members)writable(m,m.lease?.epoch);}
 async function markDeleted(path,{confirm=false}={}){
  if(!confirm)throw fail('CONFIRM_REQUIRED');path=pathKey(path);return mutate(path,async ctx=>{
   const f=requireFile(ctx.file);allIdentities(f);if(f.deletedAt!=null){ctx.dirty=false;ctx.result={deletedAt:f.deletedAt};return;}
   f.deletedAt=ctx.now;f.deleteMarker=id();ctx.projection=null;ctx.result={deletedAt:f.deletedAt,marker:f.deleteMarker};
  });
 }
 async function trash(){return (await it.entries('managedFiles')).filter(([,f])=>f.deletedAt!=null).map(([path,f])=>({path:'cluster/local/'+path,deletedAt:f.deletedAt,marker:f.deleteMarker,members:f.members.length}));}
 async function restoreDeleted(path,{confirm=false}={}){
  if(!confirm)throw fail('CONFIRM_REQUIRED');path=pathKey(path);return mutate(path,async ctx=>{
   const f=requireFile(ctx.file);allIdentities(f);if(f.deletedAt==null)throw fail('NOT_DELETED');
   for(const m of f.members)await validateRef((await head(m)).value,{deep:true});
   delete f.deletedAt;delete f.deleteMarker;ctx.projection=(await head(byId(f))).value;ctx.result={restored:'cluster/local/'+path,main:f.main};
  });
 }
 async function purge(path,{member,confirm=false,marker}={}){
  if(!confirm)throw fail('CONFIRM_REQUIRED');path=pathKey(path);return mutate(path,async ctx=>{
   const f=requireFile(ctx.file);allIdentities(f);if(marker!==undefined&&marker!==f.deleteMarker)throw fail('STALE_DELETE_MARKER');
   if(member&&(member===f.main||!f.members.some(m=>m.id===member)))throw fail('INVALID_SUB_MEMBER');
   if(member&&f.members.some(m=>m.source?.member===member))throw fail('FIXED_SOURCE_REFERENCE');
   const ids=new Set(member?[member]:f.members.map(m=>m.id)),rows=await it.entries('memberWork');
   if(rows.some(([,w])=>ids.has(w.member)))throw fail('PENDING_WORK');
   for(const [key,v] of await it.entries('memberVersions'))if(ids.has(v.member))ctx.removeVersions.push(key);
   if(member)f.members=f.members.filter(m=>m.id!==member);else{ctx.deleteFile=true;ctx.projection=null;}
   ctx.result={path:'cluster/local/'+path,members:ids.size,versions:ctx.removeVersions.length,permanent:true};
  });
 }
 async function purgeFolder(path,{confirm=false}={}){
  if(!confirm)throw fail('CONFIRM_REQUIRED');const canonical=localPath(path),prefix=canonical.slice('cluster/local/'.length);
  if(!prefix.startsWith('documents/')||!canonical.endsWith('/'))throw fail('INVALID_FOLDER');
  ensureOpen();const {meta,refs}=await it.state({prefix}),files=(await it.entries('managedFiles')).filter(([p])=>p.startsWith(prefix)),managedBatch=[],changes=[];
  if(!files.length)throw fail('FILE_NOT_FOUND');
  const affected=new Set(files.map(([p])=>p));if([...refs.keys()].some(p=>!affected.has(p)))throw fail('UNMANAGED_FOLDER_CONTENT');
  const work=await it.entries('memberWork'),versions=await it.entries('memberVersions');
  for(const [key,file] of files){
   allIdentities(file);const ids=new Set(file.members.map(m=>m.id));if(work.some(([,w])=>ids.has(w.member)))throw fail('PENDING_WORK');
   managedBatch.push({path:key,file,deleteFile:true,removeVersions:versions.filter(([,v])=>ids.has(v.member)).map(([id])=>id)});
   if(refs.has(key))changes.push({key,before:refs.get(key),after:null});
  }
  const next=structuredClone(meta),nodes=[];
  if(changes.length){const node=await revision(meta.head,changes,{branch:meta.main,time:clock()});next.head=node.hash;next.branches[next.main].head=node.hash;next.depth++;nodes.push(node);}
  await it.apply(meta.generation,{meta:next,managedBatch,changes:changes.map(c=>[c.key,c.after]),versions:nodes});
  if(changes.length)onHead(next,meta.head);for(const [key] of files)changed(key);
  return {path:canonical,files:files.length,versions:managedBatch.reduce((n,m)=>n+m.removeVersions.length,0),permanent:true};
 }
 async function cleanTrash({confirm=false,hours=24}={}){
  if(!Number.isFinite(hours)||hours<0)throw fail('INVALID_DURATION');const eligible=(await trash()).filter(f=>clock()-f.deletedAt>hours*3_600_000);
  if(!confirm)return {eligible};const done=[],blocked=[];
  for(const f of eligible){const acquired=[];
   try{
    for(const m of (await info(f.path)).members){
     if(m.identity.status==='EDITING')continue;
     if(m.identity.status!=='FREE')throw fail('IDENTITY_NOT_HELD');
     const result=await request(f.path,m.id);if(result.status!=='EDITING')throw fail('IDENTITY_NOT_HELD');acquired.push({id:m.id,epoch:result.epoch});
    }
    done.push(await purge(f.path,{confirm:true,marker:f.marker}));
   }catch(e){blocked.push({path:f.path,code:e.code??e.message});for(const m of acquired)await release(f.path,m.id,m.epoch).catch(()=>{});}
  }
  return {done,blocked};
 }
 return {session,device:getDevice,create,list,info,read,stat,readWindow,copyTo,request,status,reject,cancel,advance,release,lock,unlock,draft,draftInfo,stage,stageWindow,commit,meter,autoCommit,createSub,switchMain,versions,restore,restoreFile,pruneHistory,markDeleted,trash,restoreDeleted,purge,purgeFolder,cleanTrash,folderAccess,verify,subscribe(fn){listeners.add(fn);return ()=>listeners.delete(fn);},receive:emit,async close(){closed=true;listeners.clear();await autoDrain?.catch(()=>{});}};
}
