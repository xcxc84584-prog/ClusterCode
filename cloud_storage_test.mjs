import test from 'node:test';
import assert from 'node:assert/strict';
import {storagePath,storageQuota,syncState,storageProtocol} from './contracts/public/storage-apis.mjs';
import {createStorageService} from './modules/storage/service.mjs';
import {createGateway} from './modules/net/gateway.mjs';
import {createCloudStorageClient} from './client/model/cloud-storage.mjs';

const user={id:'10000000-0000-4000-8000-000000000001',type:'user'};
const other={id:'20000000-0000-4000-8000-000000000002',type:'user'};
const path='virtual path/chat/room/blocks/001';
const bytes=new Uint8Array([1,2,3,4]);
const sha=async data=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data)),v=>v.toString(16).padStart(2,'0')).join('');
function fixture(){
 const heads=new Map(),rows=new Map(),objects=new Map(),ownerKey=(owner,val)=>owner+'/'+val;
 let quota=20,failPut=false,unknownCommit=false;
 const metadata={
  async usage(owner){const owned=[...rows.values()].filter(b=>b.owner===owner);return {totalBytes:quota,usedBytes:owned.filter(x=>x.state==='committed').reduce((n,b)=>n+b.size,0),reservedBytes:owned.filter(x=>x.state==='reserved'||x.state==='deleting').reduce((n,b)=>n+b.size,0)};},
  async page(owner,{prefix,after,limit}){const items=[...heads.values()].filter(x=>x.owner===owner&&x.path.startsWith(prefix)&&(!after||x.path>after)).sort((a,b)=>a.path.localeCompare(b.path));return {items:items.slice(0,limit),nextCursor:items.length>limit?items[limit-1].path:null};},
  async find(owner,path,revision){const row=revision?[...rows.values()].find(r=>r.owner===owner&&r.path===path&&r.revision===revision&&r.state==='committed'):heads.get(ownerKey(owner,path));return row?{...row,operation:row.id}:null;},
  async reserve(owner,b){const k=ownerKey(owner,b.id),old=rows.get(k);if(old)return old.revision!==b.revision?'OPERATION_CONFLICT':old.state==='committed'?'committed':'OPERATION_PENDING';if((heads.get(ownerKey(owner,b.path))?.revision??null)!==b.expected)return 'REVISION_CONFLICT';const u=await metadata.usage(owner);if(u.usedBytes+u.reservedBytes+b.size>quota)return 'QUOTA_EXCEEDED';rows.set(k,{...b,owner,state:'reserved'});return 'reserved';},
  async commit(owner,id){const r=rows.get(ownerKey(owner,id));if(!r||r.state!=='reserved')return 'NOT_FOUND';if((heads.get(ownerKey(owner,r.path))?.revision??null)!==r.expected)return 'REVISION_CONFLICT';r.state='committed';heads.set(ownerKey(owner,r.path),r);if(unknownCommit)throw Error('lost response');return 'committed';},
  async cancel(owner,id){const r=rows.get(ownerKey(owner,id));if(!r||r.state==='committed'||r.state==='aborted')return false;r.state='deleting';return true;},
  async release(owner,id){const r=rows.get(ownerKey(owner,id));if(r?.state!=='deleting')return false;r.state='aborted';return true;}
 };
 const service=createStorageService({metadata,objects:{async put(k,v){if(failPut)throw Error('R2 down');objects.set(k,v);},async get(k){return objects.get(k);},async delete(k){objects.delete(k);}}});
 return {...service,objects,metadata,setQuota:n=>quota=n,failPut:()=>failPut=true,unknownCommit:()=>unknownCommit=true};
}
test('three codes, unknown cloud and identity-specific decimal GB quotas',()=>{
 assert.equal(storagePath('virtual path/chat/room/'),'chat/room');
 for(const p of ['chat/a','virtual path/../a','virtual path/a//b','virtual path/a/%2f','virtual path/a/..'])assert.throws(()=>storagePath(p),/Invalid/);
 assert.equal(storageQuota({type:'visitor'}),0);assert.equal(storageQuota(user),5e9);assert.equal(storageQuota({type:'member',memberLevel:1}),10e9);assert.equal(storageQuota({type:'member',memberLevel:2}),null);
 const x={base:'a',baseKnown:true,cloudKnown:true,localHead:'a',cloudHead:'a'};
 assert.equal(syncState(x).code,'001');assert.equal(syncState({...x,pending:true}).code,'100');assert.equal(syncState({...x,cloudHead:'b'}).code,'010');assert.equal(syncState({...x,localHead:'c',cloudHead:'b'}).code,'110');assert.equal(syncState({...x,cloudKnown:false}).code,'000');assert.equal(syncState({...x,localHead:null,loaded:false}).code,'000');
});
test('block CAS, retry, account isolation, history, quota and integrity',async()=>{
 const f=fixture(),h=f.handlers,ctx={actor:user},id=crypto.randomUUID(),hash=await sha(bytes),args={path,id,hash,bytes};
 const a=await h['storage.block.commit'](args,ctx);
 assert.deepEqual(await h['storage.block.commit'](args,ctx),a);assert.equal(f.objects.size,1);
 assert.deepEqual((await h['storage.scope.head']({path},ctx)).head,{revision:a.revision,hash,size:4});
 assert.equal((await h['storage.scope.head']({path},{actor:other})).head,null);
 await assert.rejects(h['storage.block.read']({path},{actor:other}),e=>e.code==='NOT_FOUND');
 await assert.rejects(h['storage.block.commit']({...args,id:crypto.randomUUID()},ctx),e=>e.code==='REVISION_CONFLICT');
 const b=await h['storage.block.commit']({...args,id:crypto.randomUUID(),expected:a.revision},ctx);
 assert.notEqual(a.revision,b.revision);
 assert.deepEqual((await h['storage.block.read']({path,revision:a.revision},ctx)).bytes,bytes);
 assert.equal((await h['storage.account.usage']({},ctx)).cloudStorage.usedBytes,8);
 assert.equal((await h['storage.index.page']({prefix:'virtual path/chat/',limit:1},ctx)).items.length,1);
 f.setQuota(8);await assert.rejects(h['storage.block.commit']({...args,id:crypto.randomUUID(),expected:b.revision},ctx),e=>e.code==='QUOTA_EXCEEDED');
 assert.equal(f.objects.size,2);
 await assert.rejects(h['storage.block.commit']({...args,id:crypto.randomUUID(),hash:'0'.repeat(64)},ctx),e=>e.code==='INVALID_REQUEST');
 await assert.rejects(h['storage.block.read']({path},{actor:{...user,type:'blacklist'}}),e=>e.code==='PERMISSION_DENIED');
});
test('failed put releases reservation but uncertain committed results never erase valid content',async()=>{
 const hash=await sha(bytes),ctx={actor:user};
 const f=fixture();f.failPut();await assert.rejects(f.handlers['storage.block.commit']({path,id:crypto.randomUUID(),hash,bytes},ctx),/R2 down/);assert.equal((await f.metadata.usage(user.id)).reservedBytes,0);
 const g=fixture();g.unknownCommit();const args={path,id:crypto.randomUUID(),hash,bytes};
 await assert.rejects(g.handlers['storage.block.commit'](args,ctx),/lost response/);
 assert.equal((await g.handlers['storage.block.commit'](args,ctx)).state,'committed');assert.equal(g.objects.size,1);
});
test('HTTP gateway derives principal, rejects cross-origin and bounds binary request',async()=>{
 const f=fixture(),origin='https://cluster.example',gateway=createGateway({origin,invoke:(id,args,ctx)=>id==='iam.visitor.ensure'?{identity:args.userToken?user:null}:f.handlers[id](args,ctx)});
 const client=createCloudStorageClient({fetcher:(u,init)=>gateway(new Request(origin+u,{...init,headers:{...init.headers,Origin:origin,Cookie:'__Host-cc_user='+'a'.repeat(43)}}))});
 const committed=await client.commit(path,bytes);
 assert.equal(committed.state,'committed');assert.deepEqual(await client.read(path),bytes);
 assert.equal((await client.usage()).identityId,user.id);
 assert.equal((await gateway(new Request(origin+'/api/storage/usage'))).status,403);
 assert.equal((await gateway(new Request(origin+'/api/storage/block',{method:'POST',headers:{Origin:'https://other.example'},body:bytes}))).status,403);
 const tooBig=await gateway(new Request(origin+'/api/storage/block',{method:'POST',headers:{Origin:origin,Cookie:'__Host-cc_user='+'a'.repeat(43)},body:new Uint8Array(storageProtocol.blockBytes+1)}));
 assert.equal(tooBig.status,413);
});

test('persistent block sync distinguishes local content from remote revisions, resumes lost responses, preserves edits and rejects cross-account use',async()=>{
 const {createBlockSync}=await import('./client/model/block-sync.mjs');
 const f=fixture(),origin='https://cluster.example',records=new Map();
 let actor=user,lose=false,offline=false;
 const gateway=createGateway({origin,invoke:(id,args,ctx)=>id==='iam.visitor.ensure'?{identity:actor}:f.handlers[id](args,ctx)});
 const fetcher=async(url,init)=>{
   if(offline)throw Error('offline');
   const res=await gateway(new Request(origin+url,{...init,headers:{...init.headers,Origin:origin,Cookie:'__Host-cc_user='+'a'.repeat(43)}}));
   if(lose&&url.endsWith('/block')&&init.method==='POST'){lose=false;throw Error('lost response');}
   return res;
 };
 const openTrans=async()=>({close(){},async syncGet(k){return structuredClone(records.get(k));},async syncCAS(k,g,row){if((records.get(k)?.generation??0)!==g)throw Object.assign(Error('race'),{code:'REVISION_CONFLICT'});const next={...structuredClone(row),generation:g+1};records.set(k,next);return next;}});
 const create=()=>createBlockSync(user.id,{openTrans,fetcher});
 let sync=await create();
 assert.equal((await sync.observe(path)).code,'000');
 await sync.write(path,bytes);assert.equal((await sync.observe(path)).code,'100');
 lose=true;await assert.rejects(sync.push(path),/lost response/);
 assert.equal(records.get(path).pending.hash,await sha(bytes));
 await sync.write(path,new Uint8Array([8]));sync.close();
 sync=await create();const recovered=await sync.push(path);assert.equal(recovered.state,'committed');assert.equal(f.objects.size,1);
 assert.equal((await sync.observe(path)).code,'100');assert.deepEqual(await sync.local(path),new Uint8Array([8]));
 await sync.push(path);assert.equal((await sync.observe(path)).code,'001');assert.notEqual(records.get(path).baseline.local,records.get(path).baseline.cloud);
 offline=true;assert.equal((await sync.offlineState(path)).code,'000');offline=false;
 await sync.write(path,new Uint8Array([9]));actor=other;await assert.rejects(sync.push(path),e=>e.code==='PERMISSION_DENIED');
 assert.equal((await f.metadata.usage(other.id)).usedBytes,0);actor=user;
 const cloud=createCloudStorageClient({identityId:user.id,fetcher});const {head}=await cloud.head(path);
 await cloud.commit(path,new Uint8Array([7]),{expected:head.revision});
 assert.equal((await sync.observe(path)).code,'110');await assert.rejects(sync.pull(path),e=>e.code==='UNSYNCED_LOCAL_BLOCK');
 await assert.rejects(sync.push(path),e=>e.code==='REVISION_CONFLICT');
 const fresh=new Map(),cold=await createBlockSync(user.id,{fetcher,openTrans:async()=>({close(){},async syncGet(k){return fresh.get(k);},async syncCAS(k,g,v){const row={...v,generation:g+1};fresh.set(k,row);return row;}})});
 assert.equal(await cold.local(path),null);await cold.pull(path);assert.deepEqual(await cold.local(path),new Uint8Array([7]));assert.equal((await cold.observe(path)).code,'001');
 sync.close();cold.close();
});
