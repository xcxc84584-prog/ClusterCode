import {localPath} from '../data/block-tree.mjs';
import {prepareValue,revision,decodeValue} from '../data/version.mjs';
import {sha256} from '../data/stream.mjs';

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
export function createLocalFiles(it,{session=id(),clock=Date.now,notify=()=>{},onHead=()=>{}}={}){
 const listeners=new Set();let closed=false,device;
 const getDevice=async()=>device??=await it.localDevice();
 const ensureOpen=()=>{if(closed)throw fail('STORAGE_CLOSED');};
 const emit=path=>{for(const f of listeners)try{f('cluster/local/'+path);}catch{}};
 function changed(path){emit(path);try{notify(path);}catch{}}
 async function loadValue(hash){
  const data=await it.get('values',hash);if(!data||await sha256(JSON.stringify(data))!==hash)throw fail('CORRUPT_VALUE');
  const value=await decodeValue(data,k=>it.get('blobs',k),{verify:true});if(!(value instanceof Blob))throw fail('INVALID_DOCUMENT');return value;
 }
 async function state(path){const file=await it.get('managedFiles',path);if(!file)throw fail('FILE_NOT_FOUND');return file;}
 async function head(m){return checkedVersion(it,m.head,m.id);}
 async function view(m){const v=await head(m);return {id:m.id,createdAt:m.createdAt,source:m.source,head:v.id,sequence:v.sequence};}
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
   const ctx={file,now,deviceId,versions:[],putWork:[],removeWork:[],values:[],blobs:[],projection:refs.get(path),result:null,dirty:true};
   await plan(ctx);ensureOpen();if(!ctx.dirty)return ctx.result;
   const next=structuredClone(meta),changes=[],versions=[];
   if(ctx.projection!==refs.get(path)){
    const change={key:path,before:refs.get(path)??null,after:ctx.projection};const node=await revision(meta.head,[change],{branch:meta.main,time:now});
    next.head=node.hash;next.branches[next.main].head=node.hash;next.depth++;versions.push(node);changes.push([path,ctx.projection]);
   }
   try{await it.apply(meta.generation,{meta:next,changes,versions,values:ctx.values,blobs:ctx.blobs,managed:{path,file:ctx.file,versions:ctx.versions,putWork:ctx.putWork,removeWork:ctx.removeWork,patchBase:ctx.patchBase}});}
   catch(e){if(e.code==='REVISION_CONFLICT'&&attempt<11)continue;throw e;}
   if(changes.length)onHead(next,meta.head);changed(path);return ctx.result;
  }
  throw fail('REVISION_CONFLICT');
 }
 async function prepare(text){
  const blob=text instanceof Blob?text:new Blob([String(text)],{type:'text/plain'});
  if(blob.size>2_097_152)throw fail('DOCUMENT_TOO_LARGE');
  return prepareValue(blob);
 }
 const add=(ctx,p)=>{ctx.values.push([p.hash,p.data]);ctx.blobs.push(...p.blobs);};
 async function create(path,text=''){
  path=pathKey(path);const prepared=await prepare(text);
  return mutate(path,async ctx=>{
   if(ctx.file||ctx.projection!==undefined)throw fail('FILE_EXISTS');
   const memberId=id(),v=await newVersion(memberId,prepared.hash,null,ctx.now),m=newMember(ctx.now,v.id,null,memberId);
   grant(m,ctx.deviceId,ctx.now);ctx.file={id:id(),main:m.id,members:[m]};ctx.versions.push(v);add(ctx,prepared);ctx.projection=v.value;ctx.result={member:m.id,head:v.id,epoch:m.lease.epoch};
  });
 }
 async function list(){ensureOpen();return (await it.keys('managedFiles')).map(p=>'cluster/local/'+p).sort();}
 async function info(path){path=pathKey(path);const f=await state(path),members=[];for(const m of f.members)members.push({...await view(m),main:m.id===f.main,identity:identity(m,clock())});return {id:f.id,main:f.main,members};}
 async function read(path,member,version){path=pathKey(path);const f=await state(path),m=byId(f,member),v=version?await checkedVersion(it,version,m.id):await head(m);return {member:m.id,head:v.id,blob:await loadValue(v.value)};}
 async function request(path,member){
  path=pathKey(path);
  return mutate(path,async ctx=>{
   const m=byId(requireFile(ctx.file),member);
   if(m.request&&ctx.now<m.request.deadline+60_000){ctx.dirty=false;ctx.result=identity(m,ctx.now);return;}
   const expired=!!m.request;if(expired)m.request=null;
   if(m.lease?.session===session){ctx.dirty=expired;ctx.result=identity(m,ctx.now);return;}
   if(hasActiveLong(m,ctx.now)){ctx.dirty=false;ctx.result={...identity(m,ctx.now),status:'LONG_LOCKED'};return;}
   if(!m.lease){await loadValue((await head(m)).value);grant(m,ctx.deviceId,ctx.now);}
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
   await loadValue((await head(m)).value);grant(m,ctx.deviceId,ctx.now);ctx.result=identity(m,ctx.now);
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
 async function draft(path,member){path=pathKey(path);const f=await state(path),m=byId(f,member),w=await it.get('memberWork',workKey(path,m.id,session));return w?{base:w.base,revision:w.revision,blob:await loadValue(w.value)}:null;}
 async function stage(path,member,epoch,base,text){
  path=pathKey(path);const p=await prepare(text);
  return mutate(path,async ctx=>{
   const m=byId(requireFile(ctx.file),member);writable(m,epoch,true);if(m.request&&ctx.now>=m.request.deadline)throw fail('IDENTITY_NOT_HELD');
   if(m.head!==base)throw fail('STALE_BASE');
   const key=workKey(path,m.id,session),old=await it.get('memberWork',key),v=await head(m);
   if(v.value===p.hash){ctx.removeWork.push(key);ctx.result={dirty:false,revision:null};return;}
   if(old?.base===base&&old.value===p.hash){ctx.dirty=false;ctx.result={dirty:true,revision:old.revision};return;}
   const row={path,member:m.id,session,base,value:p.hash,revision:id(),time:ctx.now,bytes:p.size};ctx.putWork.push([key,row]);add(ctx,p);
   const oldValue=await it.get('values',old?.value??v.value);if(oldValue?.[0]==='blob'&&p.data[0]==='blob')ctx.patchBase={previous:oldValue[1],next:p.data[1]};ctx.result={dirty:true,revision:row.revision};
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
 async function protectConflicts(ctx,path,m,v){
   const recovered=[];
   for(const [otherKey,row] of await it.entries('memberWork')){
    if(row.path!==path||row.member!==m.id||row.session===session||row.base===v.id)continue;
    const source=await checkedVersion(it,row.base,m.id);await loadValue(row.value);
    if(row.value!==v.value){const sub=await subFrom(ctx,m,source,row.value);recovered.push(sub.id);}
    ctx.removeWork.push(otherKey);
   }
  return recovered;
 }
 async function commit(path,member,epoch,workRevision){
  path=pathKey(path);return mutate(path,async ctx=>{
   const m=byId(requireFile(ctx.file),member);writable(m,epoch);
   const key=workKey(path,m.id,session),work=await it.get('memberWork',key);
   if(!work){ctx.dirty=false;ctx.result={head:m.head,unchanged:true};return;}
   if(work.revision!==workRevision||work.base!==m.head)throw fail('STALE_WORK');
   const prev=await head(m);await loadValue(work.value);const v=await newVersion(m.id,work.value,prev,ctx.now);
   // Preserve stale, already-durable private work as its own SUB before the
   // new HEAD can supersede its base. Neither original nor candidate is lost.
   const recovered=await protectConflicts(ctx,path,m,v);
   m.head=v.id;ctx.versions.push(v);ctx.removeWork.push(key);if(ctx.file.main===m.id)ctx.projection=v.value;ctx.result={head:v.id,recovered};
  });
 }
 async function switchMain(path,member){
  path=pathKey(path);return mutate(path,async ctx=>{
   const file=requireFile(ctx.file),target=byId(file,member);
   // A07: exact logical file member set, not neighboring documents.
   for(const m of file.members){writable(m,m.lease?.epoch);await loadValue((await head(m)).value);}
   if(file.main===target.id){ctx.dirty=false;ctx.result={main:target.id};return;}
   file.main=target.id;ctx.projection=(await head(target)).value;ctx.result={main:target.id};
  });
 }
 async function restore(path,member,epoch,version){
  path=pathKey(path);return mutate(path,async ctx=>{
   const m=byId(requireFile(ctx.file),member);writable(m,epoch);const target=await checkedVersion(it,version,m.id),prev=await head(m);
   if(await it.get('memberWork',workKey(path,m.id,session)))throw fail('PENDING_WORK');
   await loadValue(target.value);if(target.value===prev.value){ctx.dirty=false;ctx.result={head:prev.id,unchanged:true};return;}
   const v=await newVersion(m.id,target.value,prev,ctx.now);const recovered=await protectConflicts(ctx,path,m,v);m.head=v.id;ctx.versions.push(v);if(ctx.file.main===m.id)ctx.projection=v.value;ctx.result={head:v.id,recovered};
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
 return {session,device:getDevice,create,list,info,read,request,status,reject,cancel,advance,release,lock,unlock,draft,stage,commit,createSub,switchMain,versions,restore,folderAccess,verify,subscribe(fn){listeners.add(fn);return ()=>listeners.delete(fn);},receive:emit,close(){closed=true;listeners.clear();}};
}
