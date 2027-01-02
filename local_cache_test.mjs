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
 function dir(name){const dirs=new Map(),files=new Map();return {kind:'directory',name,dirs,files,async *values(){yield* dirs.values();},queryPermission:async()=>permission,requestPermission:async()=>permission,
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
 assert.equal(record,null);assert.equal(folder.status().status,'unmounted');assert.equal(await app.dirs.get('blocks').files.get(row.key+'.bin').text(),'corrupt');
 await folder.mount();assert.notEqual(folder.status().mountId,location.mountId);await assert.rejects(folder.readBlock({...row,location}),{code:'MOUNT_CHANGED'});
 const replacement=await folder.writeBlock(row,data);assert.equal(await (await folder.readBlock({...row,location:replacement})).text(),'some Data');
});

test('replacing the active folder never deletes detached files, rejects foreign repositories, and detaches missing committed data',async()=>{
 const owner='mount-owner',filesystems=new Map();
 const notFound=()=>new DOMException('missing','NotFoundError');
 function dir(name){const dirs=new Map(),files=new Map();return {kind:'directory',name,dirs,files,async *values(){yield* dirs.values();},queryPermission:async()=> 'granted',
  async getDirectoryHandle(n,{create=false}={}){if(!dirs.has(n)){if(!create)throw notFound();dirs.set(n,dir(n));}return dirs.get(n);},
  async getFileHandle(n,{create=false}={}){if(!files.has(n)){if(!create)throw notFound();files.set(n,new Blob([]));}return {getFile:async()=>{if(!files.has(n))throw notFound();return files.get(n);},createWritable:async()=>{let data;return {write:async b=>{data=b instanceof Blob?b:new Blob([b]);},close:async()=>files.set(n,data),abort:async()=>{}};}};}
 };}
 const first=dir('A'),second=dir('B');let selected=first,record=null,fault,refs={blocks:[],backups:[]},cancel=false;
 const adapter={scope:owner,getMount:async()=>record,getMountFault:async()=>fault,mountRefs:async id=>filesystems.has(id)?refs:{blocks:[],backups:[]},
  setMount:async(expected,next,options)=>{assert.equal(expected,record?.id??null);assert.equal(options.binding,record?.binding??null);record=next;fault=options.fault;},
  clearMountPrompt:async()=>{}};
 const model=createLocalFolder(adapter,{picker:async()=>{if(cancel)throw new DOMException('cancel','AbortError');return selected;}});
 await model.check();await model.mount();const old=record,app=first.dirs.get(old.directory);filesystems.set(old.id,app);
 const data=new Blob(['preserve']),row={key:crypto.randomUUID(),hash:await sha256(await data.arrayBuffer()),size:data.size};
 const loc=await model.writeBlock(row,data);refs.blocks.push(row);
 cancel=true;assert.equal((await model.mount()).mountId,old.id);cancel=false;
 selected=second;await model.mount();const replacement=record;assert.notEqual(replacement.id,old.id);
 assert.equal(await app.dirs.get('blocks').files.get(row.key+'.bin').text(),'preserve');
 assert.equal(await (await model.readBlock({...row,location:{mountId:loc.mountId}})).text(),'preserve');assert.equal(record.id,replacement.id);
 await model.unmount();assert.equal(record,null);assert.equal(model.status().mountId,null);assert.ok(second.dirs.has(replacement.directory));
 selected=app;await model.adopt();assert.equal(record.id,old.id);assert.notEqual(record.binding,old.binding);await model.finishCatalog();
 assert.equal(await (await model.readBlock({...row,location:{mountId:old.id}})).text(),'preserve');
 app.dirs.get('blocks').files.delete(row.key+'.bin');const result=await model.check();assert.equal(result.status,'unmounted');assert.equal(record,null);
 assert.equal(result.code,'NotFoundError');assert.equal((await model.check()).code,'NotFoundError');
 selected=second;assert.equal((await model.mount()).status,'mounted');assert.notEqual(record.id,old.id);
 const foreign=dir('ClusterCode-'+crypto.randomUUID());foreign.files.set('mount.json',new Blob([JSON.stringify({schemaVersion:1,id:foreign.name.slice(12),owner:'other'})]));selected=foreign;
 const current=record;await assert.rejects(model.mount(),{code:'MOUNT_OWNER_MISMATCH'});assert.equal(record,current);
 model.close();
});

test('binding CAS fences detached in-flight LRF eviction and backup publication',async()=>{
 const tx=await openIndexTrans('binding-cas-'+crypto.randomUUID()),id=crypto.randomUUID(),binding=crypto.randomUUID(),nextId=crypto.randomUUID();
 try{
  await tx.setMount(null,{id,binding});const data=new Blob(['safe data']),{meta}=await tx.state();
  await tx.apply(meta.generation,{meta,blobs:[['stable',data]]});
  tx.setBlockSource({write:async()=>({mountId:id,binding,pool:'blocks'}),read:async()=>{
   await tx.setMount(id,{id:nextId,binding:crypto.randomUUID()},{binding});return data;
  }});
  await assert.rejects(tx.evict(1),{code:'MOUNT_CHANGED'});assert.equal((await tx.get('blobs','stable')).size,data.size);
  const mount=await tx.getMount();await assert.rejects(tx.setMount(id,null,{binding}),{code:'MOUNT_CONFLICT'});
  const job=await tx.captureBackup({id:crypto.randomUUID(),kind:'FULL',mountId:mount.id,binding:mount.binding});
  await tx.setMount(mount.id,null,{binding:mount.binding,fault:'MOUNT_DATA_MISSING'});
  assert.equal(await tx.getMount(),undefined);assert.equal(await tx.getMountFault(),'MOUNT_DATA_MISSING');
  assert.equal((await tx.getBackup(job.record.id)).status,'FAILED');
  await assert.rejects(tx.publishBackup(job.record.id,{mountId:mount.id}),/BACKUP_EXPIRED/);
  const after=await tx.state();assert.equal(after.meta.deltaMeter?.fullBaseline,undefined);
 }finally{tx.close();}
});

test('a stalled filesystem probe never prevents explicit unbind or resurrects a stale mount',async()=>{
 const owner='owner',id=crypto.randomUUID();let resolveProbe,record={id,binding:crypto.randomUUID(),owner,directory:'ClusterCode-'+id,handle:{
  kind:'directory',name:'stalled',queryPermission:()=>new Promise(resolve=>{resolveProbe=resolve;})
 }};
 const folder=createLocalFolder({scope:owner,getMount:async()=>record,setMount:async(expected,next)=>{assert.equal(record.id,expected);record=next;},clearMountPrompt:async()=>{}},{picker:async()=>{throw Error('not needed');}});
 const checking=folder.check();while(!resolveProbe)await new Promise(r=>setTimeout(r,0));
 assert.equal(folder.status().status,'checking');assert.equal((await folder.unmount()).status,'unmounted');
 resolveProbe('granted');await checking;assert.equal(record,null);assert.equal(folder.status().status,'unmounted');folder.close();
});

test('Diagnosis cache commands keep their IndexedDB connection alive through preview, eviction and capacity changes',async()=>{
 const {createVersionCLI}=await import('./client/model/version-cli.mjs');
 const owner='cli-cache-'+crypto.randomUUID(),pool=new Map();
 let opened=0,closed=0;
 const source={
  async write(row,data){await wait();pool.set(row.key,data);return {mountId:'test',pool:'blocks'};},
  async read(row){await wait();return pool.get(row.key);}
 };
 const cli=createVersionCLI(()=>owner,{openTrans:async scope=>{
  const tx=await openIndexTrans(scope);opened++;tx.setBlockSource(source);
  // Keep the physical pool deterministic; all IDB transactions use the real
  // IndexedDB adapter and the CLI's per-command model/close lifecycle.
  return {...tx,setBlockSource:()=>{},close:()=>{closed++;tx.close();}};
 }});
 const tx=await openIndexTrans(owner);
 try{
  const add=async(key,text)=>{const {meta}=await tx.state();await tx.apply(meta.generation,{meta,blobs:[[key,new Blob([text],{type:'text/plain'})]]});await wait();};
  await add('one','one');await add('two','second');
  const before=await cli('storage local cache clean 0day');
  assert.equal(before.preview,true);assert.equal(before.bytes,9);assert.equal(pool.size,0);
  const removed=await cli('storage local cache clean 0day -Confirm');
  assert.equal(removed.status,'complete');assert.equal(removed.freed,9);assert.equal(pool.size,2);
  const status=await cli('storage local cache status');
  assert.equal(status.evictedBytes,9);
  tx.setBlockSource(source);
  assert.equal(await (await tx.readBlobRange('one',{start:0,end:3})).text(),'one');
  assert.equal(await (await tx.readBlobRange('two',{start:0,end:6})).text(),'second');
  await add('three','third');
  const capacity=await cli('storage local cache capacity 1B');
  assert.equal(capacity.capacity,1);assert.equal(capacity.evictedBytes,14);
  assert.equal((await cli('storage local cache capacity auto')).capacity,null);
  assert.equal(await (await tx.readBlobRange('three',{start:0,end:5})).text(),'third');
  assert.equal(opened,closed);
 }finally{tx.close();}
});

test('reselecting the same parent preserves mount identity and old owned blocks can be read under its authorization',async()=>{
 const scope='same-parent-owner',owner=scope;let record=null,selected;
 const missing=()=>new DOMException('missing','NotFoundError');
 function dir(name){const dirs=new Map(),files=new Map();return {kind:'directory',name,dirs,files,async *values(){yield* dirs.values();},queryPermission:async()=> 'granted',
  async getDirectoryHandle(n,{create=false}={}){if(!dirs.has(n)){if(!create)throw missing();dirs.set(n,dir(n));}return dirs.get(n);},
  async getFileHandle(n,{create=false}={}){if(!files.has(n)){if(!create)throw missing();files.set(n,new Blob([]));}return {getFile:async()=>files.get(n),createWritable:async()=>{let data;return {write:async b=>{data=b instanceof Blob?b:new Blob([b]);},close:async()=>files.set(n,data),abort:async()=>{}};}};}
 };}
 const parent=dir('C4'),other=dir('Other');selected=parent;
 const it={scope,getMount:async()=>record,setMount:async(expected,next,{binding})=>{assert.equal(expected,record?.id??null);assert.equal(binding,record?.binding??null);record=next;},clearMountPrompt:async()=>{},mountRefs:async()=>({blocks:[],backups:[]})};
 const folder=createLocalFolder(it,{picker:async()=>selected});
 try{
  await folder.mount();const original=record;const data=new Blob(['old data']),row={key:crypto.randomUUID(),size:data.size,hash:await sha256(await data.arrayBuffer())};
  await folder.writeBlock(row,data);
  await folder.mount();assert.equal(record.id,original.id);assert.notEqual(record.binding,original.binding);assert.equal(parent.dirs.size,1);
  // Reproduce PR57 behavior: another ID under C4 is active, old blocks are
  // referenced by the immutable old repository ID, not the active ID.
  const oldId=original.id;await folder.unmount();await folder.mount();assert.equal(record.id,oldId);assert.equal(parent.dirs.size,1);
  // Simulate a duplicate produced by an older version, without asking the
  // current mount implementation to create an unnecessary repository.
  const activeId=crypto.randomUUID(),sibling=await parent.getDirectoryHandle('ClusterCode-'+activeId,{create:true});
  sibling.files.set('mount.json',new Blob([JSON.stringify({schemaVersion:1,id:activeId,owner})]));
  await folder.unmount();await assert.rejects(folder.mount(),{code:'MOUNT_SELECTION_REQUIRED'});
  record={id:activeId,directory:sibling.name,handle:parent,owner,binding:crypto.randomUUID()};
  await folder.check();
  const persisted={...row,location:{mountId:oldId,pool:'blocks'}};
  assert.equal(await (await folder.readBlock(persisted)).text(),'old data');assert.equal(record.id,activeId);
  // Binding-bearing in-flight receipts may never use historical fallback.
  await assert.rejects(folder.readBlock({...persisted,location:{mountId:oldId,binding:original.binding}}),{code:'MOUNT_CHANGED'});
  const old=parent.dirs.get('ClusterCode-'+oldId),oldMarker=old.files.get('mount.json');
  old.files.set('mount.json',new Blob([JSON.stringify({schemaVersion:1,id:oldId,owner:'foreign'})]));
  await assert.rejects(folder.readBlock(persisted),{code:'MOUNT_SOURCE_REQUIRED',sourceId:oldId});assert.equal(record.id,activeId);
  old.files.set('mount.json',oldMarker);old.dirs.get('blocks').files.set(row.key+'.bin',new Blob(['tampered']));
  await assert.rejects(folder.readBlock(persisted),{code:'MOUNT_SOURCE_DAMAGED',sourceId:oldId});assert.equal(record.id,activeId);
  old.dirs.get('blocks').files.set(row.key+'.bin',data);
  selected=other;await folder.mount();assert.equal(await (await folder.readBlock(persisted)).text(),'old data');assert.equal(folder.status().status,'mounted');
  const otherId=record.id;selected=parent;await folder.mount();assert.equal(record.id,activeId);assert.equal(await (await folder.readBlock(persisted)).text(),'old data');selected=other;await folder.mount();assert.equal(record.id,otherId);
  const newId=record.id;await folder.unmount();await folder.mount();assert.equal(record.id,newId);await assert.rejects(folder.readBlock(persisted),{code:'MOUNT_SOURCE_REQUIRED',sourceId:oldId});
  selected=parent;await assert.rejects(folder.mount(),{code:'MOUNT_SELECTION_REQUIRED'});selected=old;await folder.mount();assert.equal(await(await folder.readBlock(persisted)).text(),'old data');
  await folder.unmount();await assert.rejects(folder.readBlock(persisted),{code:'MOUNT_REQUIRED'});
 }finally{folder.close();}
});
