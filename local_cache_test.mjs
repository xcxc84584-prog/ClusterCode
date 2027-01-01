import 'fake-indexeddb/auto';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {openIndexTrans} from './client/data/index-trans.mjs';
import {createLocalFolder} from './client/model/local-folder.mjs';
import {sha256} from './client/data/stream.mjs';

const wait=()=>new Promise(r=>setTimeout(r,4));
test('LRF persists then evicts strictly by last access; reads restored Data; failure and lost permission are isolated',async()=>{
 const tx=await openIndexTrans('lrf-'+crypto.randomUUID()),pool=new Map();let permission=true,badWrite=false,badRead=false;
 tx.setBlockSource({
  async write(row,data){if(badWrite)throw Error('DISK_FULL');if(!permission)throw Error('MOUNT_PERMISSION_REQUIRED');pool.set(row.key,data);return {mountId:'test',pool:'blocks'};},
  async read(row){if(!permission)throw Error('MOUNT_PERMISSION_REQUIRED');return badRead?new Blob(['corrupt']):pool.get(row.key);}
 });
 try{
  const keys=['a','b','c'],sizes=[80_000,100_000,200_000];
  for(let i=0;i<3;i++){const {meta}=await tx.state();await tx.apply(meta.generation,{meta,blobs:[[keys[i],new Blob([keys[i].repeat(sizes[i])],{type:'text/plain'})]]});await wait();}
  const metaRows=await tx.entries('blockMeta'),dataKeys=Object.fromEntries(metaRows.map(([k,v])=>[v.size,k]));
  const result=await tx.evict(150_000);
  assert.deepEqual(result.moved,[dataKeys[80_000],dataKeys[100_000]]);
  assert.equal((await tx.cacheStatus()).evictedBytes,180_000);
  assert.equal((await tx.counts()).blockData,1);
  assert.equal(await (await tx.readBlobRange('a',{start:10,end:20})).text(),'a'.repeat(10));
  permission=false;await assert.rejects(tx.get('blobs','b'),/MOUNT_PERMISSION_REQUIRED/);
  assert.equal(await (await tx.readBlobRange('c',{start:10,end:20})).text(),'c'.repeat(10));
  permission=true;badWrite=true;await assert.rejects(tx.evict(1),/DISK_FULL/);assert.equal((await tx.counts()).blockData,1);
  badWrite=false;badRead=true;await assert.rejects(tx.evict(1),/HASH_MISMATCH/);assert.equal((await tx.counts()).blockData,1);
  badRead=false;const status=await tx.setCapacity(1);assert.equal(status.localBytes,0);assert.equal(status.evictedBytes,380_000);
  assert.equal(await (await tx.readBlobRange('c',{start:199990,end:200000})).text(),'c'.repeat(10));
 }finally{tx.close();}
});

test('authorized independent physical blocks pool rechecks marker and verifies exact Data',async()=>{
 let record,permission='granted';
 function dir(name){const dirs=new Map(),files=new Map();return {kind:'directory',name,dirs,files,queryPermission:async()=>permission,requestPermission:async()=>permission,
  async getDirectoryHandle(n,{create=false}={}){if(!dirs.has(n)){if(!create)throw Error('not found');dirs.set(n,dir(n));}return dirs.get(n);},
  async getFileHandle(n,{create=false}={}){if(!files.has(n)){if(!create)throw Error('not found');files.set(n,new Blob([]));}return {getFile:async()=>files.get(n),createWritable:async()=>{let data;return {write:async b=>{data=b instanceof Blob?b:new Blob([b]);},close:async()=>files.set(n,data),abort:async()=>{}};}};}
 };}
 const root=dir('test'),it={getMount:async()=>record,setMount:async(_,v)=>{record=v;},clearMountPrompt:async()=>{},claimMountPrompt:async()=>true};
 const folder=createLocalFolder(it,{picker:async()=>root});await folder.check();await folder.mount();
 const data=new Blob(['some Data']),row={key:crypto.randomUUID(),size:data.size,hash:await sha256(await data.arrayBuffer())};
 const location=await folder.writeBlock(row,data);assert.equal(location.pool,'blocks');assert.equal(await (await folder.readBlock({...row,location})).text(),'some Data');
 const app=root.dirs.get(record.directory);assert.ok(app.dirs.has('blocks'));assert.equal(app.dirs.has('backups'),false);
 permission='denied';await assert.rejects(folder.readBlock({...row,location}),{code:'MOUNT_PERMISSION_REQUIRED'});permission='granted';
 app.dirs.get('blocks').files.set(row.key+'.bin',new Blob(['corrupt']));await assert.rejects(folder.readBlock({...row,location}),{code:'HASH_MISMATCH'});
 await folder.writeBlock(row,data);assert.equal(await (await folder.readBlock({...row,location})).text(),'some Data');
});
