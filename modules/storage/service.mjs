import {storagePath,storageProtocol,isStorageHash} from '../../contracts/public/storage-apis.mjs';
import {fail} from '../../contracts/primitives.mjs';
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const digest=async v=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',typeof v==='string'?new TextEncoder().encode(v):v)),b=>b.toString(16).padStart(2,'0')).join('');
const key=(owner,operation)=>'accounts/'+owner+'/blocks/'+operation;
function actor(ctx){const a=ctx.actor;if(!a||!uuid.test(a.id)||a.type==='blacklist')fail('PERMISSION_DENIED','Verified storage identity required');return a;}
export function createStorageService({metadata,objects,observe=(_cap,work)=>work(),policy=()=>({})}={}){
 const configured=!!(metadata&&objects);
 const db=(work,ctx)=>observe('storage.metadata',work,ctx);
 const object=(work,ctx)=>observe('storage.objects',work,ctx);
 const requireAccess=async ctx=>{
  const a=actor(ctx);if(!configured||!['user','member'].includes(a.type))fail('CAPABILITY_UNAVAILABLE','Cloud storage unavailable');
  const usage=await db(()=>metadata.usage(a.id,ctx),ctx);if(!usage)fail('PERMISSION_DENIED','Unknown storage account');
  return a.id;
 };
 const handlers={
  'storage.account.usage':async(_args,ctx)=>{const a=actor(ctx);if(a.type==='visitor')return {identityId:a.id,cloudStorage:{totalBytes:0,usedBytes:0,reservedBytes:0},configured:false};if(!configured)fail('CAPABILITY_UNAVAILABLE','Cloud storage not configured');const usage=await db(()=>metadata.usage(a.id,ctx),ctx);if(!usage)fail('PERMISSION_DENIED','Unknown account');return {identityId:a.id,cloudStorage:usage,configured:true};},
  'storage.lru.set':async({enabled},ctx)=>{const owner=await requireAccess(ctx);if(typeof enabled!=='boolean')fail('INVALID_REQUEST','Invalid LRU preference');return db(()=>metadata.lru(owner,enabled,ctx),ctx);},
  'storage.cleanup.staging':async(_args,ctx)=>{if(!configured)return {configured:false,processed:0};const rows=await db(()=>metadata.expired(policy().storagePageSize??storageProtocol.defaultPage,ctx),ctx);let processed=0,failed=0;const width=policy().storageConcurrency??4;for(let i=0;i<rows.length;i+=width)await Promise.all(rows.slice(i,i+width).map(async row=>{try{if(await db(()=>metadata.cancel(row.owner,row.id,ctx),ctx)){await object(()=>objects.delete(key(row.owner,row.id)),ctx);if(await db(()=>metadata.release(row.owner,row.id,ctx),ctx))processed++;}}catch{failed++;}}));return {configured:true,processed,failed};},
  'storage.index.page':async({prefix,after=null,limit=policy().storagePageSize??storageProtocol.defaultPage},ctx)=>{
   const owner=await requireAccess(ctx),path=storagePath(prefix,{root:true}),p=path?path+'/':'';
   if(!Number.isInteger(limit)||limit<1||limit>storageProtocol.maxPage||after!==null&&(typeof after!=='string'||after.length>2048||!after.startsWith(p)))fail('INVALID_REQUEST','Invalid page');
   return db(()=>metadata.page(owner,{prefix:p,after,limit},ctx),ctx);
  },
  'storage.scope.head':async({path},ctx)=>{const owner=await requireAccess(ctx);const r=await db(()=>metadata.find(owner,storagePath(path),null,ctx),ctx);return {head:r?{revision:r.revision,hash:r.hash,size:r.size}:null};},
  'storage.block.read':async({path,revision=null},ctx)=>{const owner=await requireAccess(ctx);if(revision!==null&&!isStorageHash(revision))fail('INVALID_REQUEST','Invalid revision');const r=await db(()=>metadata.find(owner,storagePath(path),revision,ctx),ctx);if(!r)fail('NOT_FOUND','Unknown block');const bytes=await object(()=>objects.get(key(owner,r.operation),r.size),ctx);if(!bytes||bytes.byteLength!==r.size||await digest(bytes)!==r.hash)fail('CORRUPT_BLOCK','Stored block verification failed');return {bytes,hash:r.hash,revision:r.revision};},
  'storage.block.commit':async({path,id,expected=null,hash,bytes},ctx)=>{
   const owner=await requireAccess(ctx);path=storagePath(path);
   if(typeof id!=='string'||!uuid.test(id)||expected!==null&&!isStorageHash(expected)||!isStorageHash(hash)||!(bytes instanceof Uint8Array)||!bytes.length||bytes.length>storageProtocol.blockBytes||await digest(bytes)!==hash)fail('INVALID_REQUEST','Invalid block commit');
   const revision=await digest(JSON.stringify([path,id,expected,hash,bytes.length]));
   const row={path,id,expected,hash,revision,size:bytes.length};
   const state=await db(()=>metadata.reserve(owner,row,ctx),ctx);
   if(state==='committed')return {revision,state};
   if(state!=='reserved')fail(state??'STORAGE_UNAVAILABLE','Storage reservation rejected');
   try{
    await object(()=>objects.put(key(owner,id),bytes),ctx);
    const result=await db(()=>metadata.commit(owner,id,ctx),ctx);
    if(result!=='committed')fail(result??'STORAGE_UNAVAILABLE','Storage commit rejected');
    return {revision,state:result};
   }catch(error){
    // A lost SQL response may hide a successful commit. Only delete after
    // the database has atomically fenced the reservation away from commit.
    try{const cleanup={...ctx,signal:undefined};if(await db(()=>metadata.cancel(owner,id,cleanup),cleanup)){await object(()=>objects.delete(key(owner,id)),cleanup);await db(()=>metadata.release(owner,id,cleanup),cleanup);}}catch{}
    throw error;
   }
  }
 };
 return {configured,handlers};
}
