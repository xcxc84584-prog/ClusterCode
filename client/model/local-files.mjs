import {localPath} from '../data/block-tree.mjs';
import {revision,decodeValue} from '../data/version.mjs';
import {sha256} from '../data/stream.mjs';
import {createDocumentTree,documentRef,textRange,windowPatch,patchDocumentTree,MAX_WINDOW_BYTES,WINDOW_BYTES} from '../data/document-range.mjs';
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
 async function state(path){const file=await it.get('managedFiles',path);if(!file)throw fail('FILE_NOT_FOUND');return file;}
 async function head(m){return checkedVersion(it,m.head,m.id);}
 async function view(m){const v=await head(m);return {id:m.id,createdAt:m.createdAt,source:m.source,head:v.id,sequence:v.sequence,meter:m.meter??{committed:'0'},snapshots:m.snapshots??[]};}
 function grant(m,deviceId,now){m.epoch++;m.lease={session,device:deviceId,epoch:m.epoch,mode:'normal',until:null,at:now};m.request=null;}
 function writable(m,expected,allowPending=false){if(m.lease?.session!==session||m.lease.epoch!==expected||m.request&&(!allowPending||m.request.phase!=='PENDING'))throw fail('IDENTITY_NOT_HELD');}
 function identity(m,now){
  const r=m.request,own=m.lease?.session===session,requester=r?.session===session;
  const status=r&&(own||requester)?r.phase:own?'EDITING':m.lease||r?'READ_ONLY':'FREE';
  return {status,epoch:own?m.lease.epoch:null,mode:hasActiveLong(m,now)?'long':'normal',lockedUntil:hasActiveLong(m,now)?m.lease.until:null,
    role:r?(requester?'requester':own?'owner':null):null,deadline:r&&(own||requester)?r.deadline:null,requestId:r&&(own||requester)?r.id:null};
 }
 function requireFile(file){if(!file)throw fail('FILE_NOT_FOUND');return file;}
 async function mutate(path,plan){
  ensureOpen();
  for(let attempt=0;attempt<12;attempt++){
   const {meta,refs}=await it.state({keys:[path]}),file=await it.get('managedFiles',path),now=clock(),deviceId=await getDevice();
   const ctx={file,now,deviceId,versions:[],putWork:[],removeWork:[],values:[],blobs:[],trees:[],meterDelta:0,projection:refs.get(path),result:null,dirty:true};
   await plan(ctx);ensureOpen();if(!ctx.dirty)return ctx.result;
   const next=structuredClone(meta),changes=[],versions=[];
   if(ctx.meterDelta){next.deltaMeter={...next.deltaMeter,committed:addCounter(next.deltaMeter?.committed,ctx.meterDelta)};}
   if(ctx.projection!==refs.get(path)){
    const change={key:path,before:refs.get(path)??null,after:ctx.projection};const node=await revision(meta.head,[change],{branch:meta.main,time:now});
    next.head=node.hash;next.branches[next.main].head=node.hash;next.depth++;versions.push(node);changes.push([path,ctx.projection]);
   }
   try{await it.apply(meta.generation,{meta:next,changes,versions,values:ctx.values,blobs:ctx.blobs,trees:ctx.trees,managed:{path,file:ctx.file,versions:ctx.versions,putWork:ctx.putWork,removeWork:ctx.removeWork}});}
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
 async function create(path,text='',{signal}={}){
  path=pathKey(path);const prepared=await createDocumentTree(text,{signal});
  return mutate(path,async ctx=>{
   signal?.throwIfAborted();if(ctx.file||ctx.projection!==undefined)throw fail('FILE_EXISTS');
   const memberId=id(),v=await newVersion(memberId,prepared.hash,null,ctx.now),m=newMember(ctx.now,v.id,null,memberId);
   grant(m,ctx.deviceId,ctx.now);ctx.file={id:id(),main:m.id,members:[m]};ctx.versions.push(v);add(ctx,prepared);
   countCommit(ctx,m,v,measureDelta(undefined,prepared.tree.manifest),prepared);ctx.projection=v.value;ctx.result={member:m.id,head:v.id,epoch:m.lease.epoch,size:prepared.tree.manifest.size};
  });
 }
 async function list(){ensureOpen();return (await it.keys('managedFiles')).map(p=>'cluster/local/'+p).sort();}
 async function info(path){path=pathKey(path);const f=await state(path),members=[];for(const m of f.members)members.push({...await view(m),main:m.id===f.main,identity:identity(m,clock())});return {id:f.id,main:f.main,members};}
 async function read(path,member,version){path=pathKey(path);const f=await state(path),m=byId(f,member),v=version?await checkedVersion(it,version,m.id):await head(m);return {member:m.id,head:v.id,blob:await loadValue(v.value)};}
 async function readWindow(path,member,{version,start=0,end,limit=WINDOW_BYTES,working=true,signal}={}){
  path=pathKey(path);const f=await state(path),m=byId(f,member),v=version?await checkedVersion(it,version,m.id):await head(m);
  const work=!version&&working?await it.get('memberWork',workKey(path,m.id,session)):null;
  const valid=work?.base===v.id?work:null,ref=await documentRef(it,valid?.value??v.value);
  const page=await textRange(it,ref,{start,end,limit,signal});
  return {...page,member:m.id,head:v.id,value:ref.value,revision:valid?.revision??null,dirty:!!valid,delta:valid?.delta??null};
 }
 async function copyTo(path,member,version,sink,{working=false,signal}={}){
  path=pathKey(path);const f=await state(path),m=byId(f,member),v=version?await checkedVersion(it,version,m.id):await head(m);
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
  path=pathKey(path);const m=byId(await state(path),member),now=clock();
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
  if(!w)return null;const ref=await documentRef(it,w.value);return {base:w.base,revision:w.revision,size:ref.manifest.size,value:w.value,delta:w.delta??null};
 }
 async function draft(path,member){const w=await draftInfo(path,member);return w?{...w,blob:await loadValue(w.value)}:null;}
 async function stageEdit(path,member,epoch,expected,calculate,{signal,maxWindow}={}){
  path=pathKey(path);
  const written=await mutate(path,async ctx=>{
   signal?.throwIfAborted();const m=byId(requireFile(ctx.file),member);writable(m,epoch,true);if(m.request&&ctx.now>=m.request.deadline)throw fail('IDENTITY_NOT_HELD');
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
   const m=byId(requireFile(ctx.file),source),v=version?await checkedVersion(it,version,m.id):await head(m);if(!await it.has('values',v.value))throw fail('CORRUPT_VALUE');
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
   const m=byId(requireFile(ctx.file),member),key=workKey(path,m.id,actor),work=await it.get('memberWork',key);
   if(automatic){
    if(!work||m.lease?.session!==actor||m.lease?.device!==ctx.deviceId||m.lease?.epoch!==epoch||m.request||work.device&&work.device!==ctx.deviceId)throw fail('IDENTITY_NOT_HELD');
   }else writable(m,epoch);
   if(!work){ctx.dirty=false;ctx.result={head:m.head,unchanged:true};return;}
   if(work.revision!==workRevision||work.base!==m.head)throw fail('STALE_WORK');
   const prev=await head(m),candidate=await validateRef(work.value),original=await documentRef(it,prev.value);
   const delta=measureDelta(original.manifest,candidate.manifest),v=await newVersion(m.id,work.value,prev,ctx.now);
   const recovered=await protectConflicts(ctx,path,m,v,actor);
   m.head=v.id;ctx.versions.push(v);ctx.removeWork.push(key);countCommit(ctx,m,v,delta,candidate);if(ctx.file.main===m.id)ctx.projection=v.value;ctx.result={head:v.id,recovered,delta};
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
  const {meta}=await it.state({metadataOnly:true}),rows=await pendingRows(),m=meta.deltaMeter??{};
  return {pending:rows.reduce((n,w)=>n+w.delta.total,0),pendingCount:rows.length,committed:m.committed??'0',diffBaseline:m.diffBaseline??'0',fullBaseline:m.fullBaseline??'0',backupDue:backupDue(m),thresholds,scope:'managed-documents'};
 }
 async function autoCommit(){
  if(autoDrain)return autoDrain;
  autoDrain=(async()=>{
   const rows=await pendingRows(),total=rows.reduce((n,w)=>n+w.delta.total,0);
   if(total<=thresholds.pending)return {triggered:false,pending:total};
   const completed=[],failed=[];
   for(const w of rows.sort((a,b)=>a.time-b.time||a.revision.localeCompare(b.revision))){
    try{const f=await state(w.path),m=byId(f,w.member);const r=await commitWork('cluster/local/'+w.path,w.member,m.lease?.epoch,w.revision,w.session,true);completed.push({path:'cluster/local/'+w.path,member:w.member,head:r.head});}
    catch(e){failed.push({path:'cluster/local/'+w.path,member:w.member,code:e.code??e.name??'ERROR'});}
   }
   return {triggered:true,completed,failed};
  })().finally(()=>{autoDrain=null;});return autoDrain;
 }
 async function switchMain(path,member){
  path=pathKey(path);return mutate(path,async ctx=>{
   const file=requireFile(ctx.file),target=byId(file,member);
   // A07: exact logical file member set, not neighboring documents.
   for(const m of file.members){writable(m,m.lease?.epoch);await validateRef((await head(m)).value);}
   if(file.main===target.id){ctx.dirty=false;ctx.result={main:target.id};return;}
   file.main=target.id;ctx.projection=(await head(target)).value;ctx.result={main:target.id};
  });
 }
 async function restore(path,member,epoch,version){
  path=pathKey(path);return mutate(path,async ctx=>{
   const m=byId(requireFile(ctx.file),member);writable(m,epoch);const target=await checkedVersion(it,version,m.id),prev=await head(m);
   if(await it.get('memberWork',workKey(path,m.id,session)))throw fail('PENDING_WORK');
   const candidate=await validateRef(target.value);if(target.value===prev.value){ctx.dirty=false;ctx.result={head:prev.id,unchanged:true};return;}
   const v=await newVersion(m.id,target.value,prev,ctx.now);const recovered=await protectConflicts(ctx,path,m,v);m.head=v.id;ctx.versions.push(v);const original=await documentRef(it,prev.value);countCommit(ctx,m,v,measureDelta(original.manifest,candidate.manifest),candidate);if(ctx.file.main===m.id)ctx.projection=v.value;ctx.result={head:v.id,recovered};
  });
 }
 async function verify(){
  const owners=new Map(),known=new Set();
  for(const [path,file] of await it.entries('managedFiles')){
   if(!file.members.length||file.members.filter(m=>m.id===file.main).length!==1)throw fail('INVALID_MAIN_PROJECTION');
   const main=byId(file),version=await head(main);if(await it.get('objects',path)!==version.value)throw fail('INVALID_MAIN_PROJECTION');
   for(const m of file.members){if(owners.has(m.id))throw fail('DUPLICATE_MEMBER');owners.set(m.id,path);let cursor=m.head,child=null;
    while(cursor){if(known.has(cursor))throw fail('CORRUPT_MEMBER_VERSION');known.add(cursor);const v=await checkedVersion(it,cursor,m.id);
     if(child&&(child.sequence!==v.sequence+1||child.before!==v.value))throw fail('CORRUPT_MEMBER_VERSION');child=v;cursor=v.previous;
    }
    if(!child||child.sequence!==0||child.before!==null)throw fail('CORRUPT_MEMBER_VERSION');
    if(m.source){if(!file.members.some(other=>other.id===m.source.member&&other.id!==m.id))throw fail('CORRUPT_SOURCE_VERSION');const src=await checkedVersion(it,m.source.version,m.source.member);if(src.value!==child.value)throw fail('CORRUPT_SOURCE_VERSION');}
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
 async function versions(path,member){path=pathKey(path);const m=byId(await state(path),member),rows=[];let cursor=m.head;
  while(cursor){const v=await checkedVersion(it,cursor,m.id);rows.push(v);cursor=v.previous;if(rows.length>10000)throw fail('VERSION_LIMIT');}return rows;}
 return {session,device:getDevice,create,list,info,read,readWindow,copyTo,request,status,reject,cancel,advance,release,lock,unlock,draft,draftInfo,stage,stageWindow,commit,meter,autoCommit,createSub,switchMain,versions,restore,folderAccess,verify,subscribe(fn){listeners.add(fn);return ()=>listeners.delete(fn);},receive:emit,async close(){closed=true;listeners.clear();await autoDrain?.catch(()=>{});}};
}
