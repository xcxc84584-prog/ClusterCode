import 'fake-indexeddb/auto';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createLocalStorageModel} from './client/model/local-storage.mjs';
import {openIndexTrans} from './client/data/index-trans.mjs';
import {createLocalBackup} from './client/model/local-backup.mjs';

test('Full captures one timestamp, Diff always references Full, Dirty is extra, independent verification and failure baseline',async()=>{
 const scope='backup-'+crypto.randomUUID(),model=await createLocalStorageModel(scope),tx=await openIndexTrans(scope),physical=new Map();
 const path='cluster/local/documents/a.txt',created=await model.documents.create(path,'first'),sub=await model.documents.createSub(path,created.member);
 let onWrite,blocked=false;
 const folder={status:()=>({status:'mounted'}),async openBackup(kind,id,{create=false}={}){
  if(create)physical.set(id,new Map());const files=physical.get(id);if(!files)throw Error('MISSING_BACKUP');
  return {mountId:'fake-folder',async read(key){if(!files.has(key))throw Error('MISSING_FILE');return files.get(key);},async write(key,data){if(blocked)throw Error('DISK_FULL');files.set(key,data);if(onWrite){const hook=onWrite;onWrite=null;await hook();}}};
 }};
 const backups=createLocalBackup(tx,folder,{restoreDocument:(...args)=>model.documents.create(...args)});
 async function edit(text){const window=await model.documents.readWindow(path,created.member),work=await model.documents.stageWindow(path,created.member,created.epoch,window,text);await model.documents.commit(path,created.member,created.epoch,work.revision);}
 try{
  // Edit while Full is being written: physical backup must retain the prior
  // fixed capture, and publish only its captured counter.
  onWrite=()=>edit('second');const full=await backups.create('FULL');
  assert.equal(full.kind,'FULL');assert.equal(full.status,'VALID');assert.equal((await backups.verify(full.id)).integrity,'PASS');
  const manifest=JSON.parse(await physical.get(full.id).get('manifest.json').text()).body;
  assert.equal(manifest.docs[0].members[0].version.id,created.head);
  assert.equal((await backups.status()).meter.fullBaseline,full.counter);assert.ok(BigInt((await model.documents.meter()).committed)>BigInt(full.counter));
  const diff1=await backups.create('DIFF');assert.equal(diff1.base,full.id);assert.equal((await backups.verify(diff1.id)).integrity,'PASS');
  await edit('third');
  const w=await model.documents.readWindow(path,sub.member);await model.documents.stageWindow(path,sub.member,sub.epoch,w,'dirty sub');
  const diff2=await backups.create('DIFF',{includeDirty:true});assert.equal(diff2.base,full.id);assert.equal(diff2.dirtyCount,1);assert.ok(await model.documents.draftInfo(path,sub.member));
  physical.delete(diff1.id);assert.equal((await backups.verify(diff2.id)).integrity,'PASS','no Diff chain dependency');
  const independent=createLocalBackup({...tx,readBlock:()=>{throw Error('live storage unavailable');}},folder);
  assert.equal((await independent.verify(diff2.id)).integrity,'PASS');await independent.close();
  const preview=await backups.previewRestore(full.id);assert.deepEqual(preview.changed,[path]);assert.equal(preview.previewOnly,true);
  const recovered='cluster/local/documents/recovered.txt';await backups.extract(diff2.id,path,recovered);assert.equal(await (await model.documents.read(recovered)).blob.text(),'third');
  await assert.rejects(backups.extract(diff2.id,path,recovered),{code:'FILE_EXISTS'});
  const before=(await backups.status()).meter.diffBaseline;await edit('fourth');
  blocked=true;await assert.rejects(backups.create('FULL'),/DISK_FULL/);assert.equal((await backups.status()).meter.diffBaseline,before);blocked=false;
  assert.ok((await backups.list()).some(r=>r.status==='FAILED'));
  const local=JSON.parse(await physical.get(diff2.id).get('manifest.json').text()).body.localBlocks[0];
  physical.get(diff2.id).set(local.key,new Blob(['corrupted']));await assert.rejects(backups.verify(diff2.id),{code:'HASH_MISMATCH'});
 }finally{await backups.close();tx.close();await model.close();}
});

test('retention deletes only superseded groups and old Diff, protects newest Full + Diff even over capacity',async()=>{
 const scope='retention-'+crypto.randomUUID(),model=await createLocalStorageModel(scope),tx=await openIndexTrans(scope),physical=new Map(),folder={
  status:()=>({status:'mounted'}),async openBackup(kind,id,{create=false}={}){if(create)physical.set(id,new Map());const pool=physical.get(id);if(!pool)throw Error('MISSING_BACKUP');return {mountId:'test',read:async key=>pool.get(key),write:async(key,data)=>pool.set(key,data)};},
  async removeBackup(kind,id){physical.delete(id);}
 };
 const backup=createLocalBackup(tx,folder);
 try{
  await model.documents.create('cluster/local/documents/a','data');
  const f1=await backup.create('FULL'),d1=await backup.create('DIFF'),d2=await backup.create('DIFF');
  await assert.rejects(backup.remove(f1.id),/MINIMUM_BACKUP_PROTECTED/);await assert.rejects(backup.remove(d2.id),/MINIMUM_BACKUP_PROTECTED/);
  await backup.retention({bytes:1});const clean=await backup.cleanup();assert.ok(clean.removed.includes(d1.id));assert.ok(clean.overLimit);assert.ok(physical.has(f1.id)&&physical.has(d2.id));
  const f2=await backup.create('FULL');assert.ok(physical.has(f2.id));assert.equal(physical.has(f1.id),false);assert.equal(physical.has(d2.id),false);
  assert.equal((await backup.verify(f2.id)).integrity,'PASS');
 }finally{await backup.close();tx.close();await model.close();}
});

test('local storage verify, sync and transfer are background jobs with verified durable data and no eviction after backup failure',async()=>{
 const scope='sync-'+crypto.randomUUID(),tx=await openIndexTrans(scope),id=crypto.randomUUID(),binding=crypto.randomUUID(),name='ClusterCode-'+id;
 let permission='granted',failWrite=false;const progress=[];
 function dir(label){const dirs=new Map(),files=new Map();return {kind:'directory',name:label,dirs,files,queryPermission:async()=>permission,
  async getDirectoryHandle(n,{create=false}={}){if(!dirs.has(n)){if(!create)throw new DOMException('missing','NotFoundError');dirs.set(n,dir(n));}return dirs.get(n);},
  async getFileHandle(n,{create=false}={}){if(!files.has(n)){if(!create)throw new DOMException('missing','NotFoundError');files.set(n,new Blob([]));}return {getFile:async()=>files.get(n),createWritable:async()=>{let bytes;return {write:async data=>{if(failWrite)throw Error('DISK_FULL');bytes=data instanceof Blob?data:new Blob([data]);},close:async()=>files.set(n,bytes),abort:async()=>{}};}};}
 };}
 const root=dir('root'),app=await root.getDirectoryHandle(name,{create:true});app.files.set('mount.json',new Blob([JSON.stringify({schemaVersion:1,id,owner:scope})]));
 await tx.setMount(null,{id,binding,owner:scope,directory:name});
 const model=await createLocalStorageModel(scope,{openTrans:async()=>{const db=await openIndexTrans(scope);return {...db,getMount:async()=>{const value=await db.getMount();return value?{...value,handle:root}:null;}};},onSyncChange:s=>progress.push(s)});
 const path='cluster/local/documents/sync.txt';
 try{
  const doc=await model.documents.create(path,'original');
  const w=await model.documents.readWindow(path,doc.member);await model.documents.stageWindow(path,doc.member,doc.epoch,w,'pending');
  const initial=await model.cache.status();assert.equal(initial.evictedBytes,0);
  failWrite=true;assert.throws(()=>model.storageSync.run('move'),{code:'CONFIRM_REQUIRED'});await assert.rejects(model.storageSync.run('move',{confirm:true}),/DISK_FULL/);assert.equal((await model.cache.status()).evictedBytes,0);
  failWrite=false;const first=model.storageSync.run('sync',{confirm:true});assert.throws(()=>model.storageSync.run('move',{confirm:true}),{code:'STORAGE_BUSY'});const full=(await first).backup;assert.equal(full.kind,'FULL');assert.equal(full.dirtyCount,1);assert.equal((await model.cache.status()).evictedBytes,0);
  const diff=(await model.storageSync.run('sync',{confirm:true})).backup;assert.equal(diff.kind,'DIFF');assert.equal(diff.base,full.id);
  const result=await model.storageSync.run('move',{confirm:true});assert.equal(result.backup.kind,'FULL');assert.ok(result.relocated.freed>0);assert.equal((await model.cache.status()).candidates,0);
  assert.equal((await model.documents.readWindow(path,doc.member)).text,'pending');
  assert.equal((await model.documents.readWindow(path,doc.member,{working:false})).text,'original');
  assert.equal((await model.storageSync.run('verify')).integrity,'PASS');
  assert.ok(progress.some(s=>s.phase==='write'&&s.done===s.total));assert.ok(progress.some(s=>s.phase==='evict'&&s.done>0));
  assert.equal(model.storageSync.status().status,'complete');
  // A new logical mount under the same selected parent must be able to
  // back up older immutable data still in its former LRF repository.
  const nextId=crypto.randomUUID(),nextBinding=crypto.randomUUID(),nextName='ClusterCode-'+nextId;
  const nextDir=await root.getDirectoryHandle(nextName,{create:true});nextDir.files.set('mount.json',new Blob([JSON.stringify({schemaVersion:1,id:nextId,owner:scope})]));
  await tx.setMount(id,{id:nextId,binding:nextBinding,owner:scope,directory:nextName},{binding});
  const afterRebind=(await model.storageSync.run('sync',{confirm:true})).backup;assert.equal(afterRebind.mountId,nextId);assert.equal(afterRebind.kind,'FULL');assert.equal((await model.backup.verify(afterRebind.id)).integrity,'PASS');
  root.dirs.delete(name);
  // A verified copy on the new mount can supply bytes after the old physical
  // source is gone; Transfer then rehomes the external references themselves.
  assert.equal((await model.storageSync.run('verify')).integrity,'PASS');
  const rehome=await model.storageSync.run('move',{confirm:true});assert.ok(rehome.rebound.moved>0);
  assert.equal((await tx.mountRefs(id)).blocks.length,0);assert.ok((await tx.mountRefs(nextId)).blocks.length>0);
  assert.equal((await model.documents.readWindow(path,doc.member)).text,'pending');
  assert.equal(model.folder.status().status,'mounted');assert.equal((await tx.getMount()).id,nextId);
  const freshId=crypto.randomUUID(),freshBinding=crypto.randomUUID(),freshName='ClusterCode-'+freshId;
  const freshDir=await root.getDirectoryHandle(freshName,{create:true});freshDir.files.set('mount.json',new Blob([JSON.stringify({schemaVersion:1,id:freshId,owner:scope})]));
  await tx.setMount(nextId,{id:freshId,binding:freshBinding,owner:scope,directory:freshName},{binding:nextBinding});
  root.dirs.delete(nextName);await model.folder.check();assert.equal(model.storageSync.status().status,'idle');
  const partial=(await model.storageSync.run('sync',{confirm:true})).backup;assert.equal(partial.status,'PARTIAL');assert.ok(partial.missing.some(r=>r.sourceId===nextId));assert.equal((await model.backup.verify(partial.id)).integrity,'PARTIAL');assert.equal((await model.backup.status()).meter.fullBaseline,'0');await assert.rejects(model.backup.previewRestore(partial.id),{code:'BACKUP_INCOMPLETE'});
  assert.equal(model.folder.status().status,'mounted');
  const fresh='cluster/local/documents/fresh.txt';await model.documents.create(fresh,'new data');
  assert.equal((await model.documents.readWindow(fresh)).text,'new data');
  root.dirs.set(nextName,nextDir);
  root.dirs.set(name,app);
  permission='denied';await assert.rejects(model.storageSync.run('sync',{confirm:true}),/MOUNT_REQUIRED|MOUNT_PERMISSION_REQUIRED/);assert.equal(model.storageSync.status().status,'failed');
 }finally{tx.close();await model.close();}
});

test('Fold change captures IndexedDB latest checkpoint only, retains old history and safely publishes partial coverage',async()=>{
 const {createLocalFiles}=await import('./client/model/local-files.mjs'),{documentRef}=await import('./client/data/document-range.mjs'),{pieces}=await import('./client/data/block-tree.mjs');
 const scope='four-layer-'+crypto.randomUUID(),tx=await openIndexTrans(scope),docs=createLocalFiles(tx),physical=new Map(),oldFold=crypto.randomUUID(),newFold=crypto.randomUUID();
 let active=oldFold;const inaccessible=new Set();
 const folder={status:()=>({status:'mounted',mountId:active}),async openBackup(kind,id,{create=false,mountId=active}={}){
  if(mountId!==active)throw Error('MOUNT_REQUIRED');if(create)physical.set(id,{mountId,files:new Map()});
  const p=physical.get(id);if(!p||p.mountId!==mountId)throw Error('MISSING_BACKUP');
  return {mountId,read:async k=>p.files.get(k),write:async(k,v)=>p.files.set(k,v)};
 }};
 const backup=createLocalBackup({...tx,readBlock:key=>{if(inaccessible.has(key))throw Object.assign(Error('MOUNT_SOURCE_REQUIRED'),{code:'MOUNT_SOURCE_REQUIRED',sourceId:oldFold});return tx.readBlock(key);}},folder,{restoreDocument:(...a)=>docs.create(...a)});
 const path='cluster/local/documents/checkpoint',other='cluster/local/documents/independent';
 async function keys(version){const ref=await documentRef(tx,(await tx.get('memberVersions',version)).value);return [...pieces(ref.manifest.root)].map(p=>p.head.key);}
 try{
  const first=await docs.create(path,'OLD-AAA');const old=await backup.create('FULL',{latestOnly:false});
  const win=await docs.readWindow(path,first.member),draft=await docs.stageWindow(path,first.member,first.epoch,win,'latest content'),commit=await docs.commit(path,first.member,first.epoch,draft.revision);
  const otherDoc=await docs.create(other,'independent');for(const k of await keys(first.head))inaccessible.add(k);
  active=newFold;assert.equal((await backup.status()).meter.fullBaseline,'0');const full=await backup.create('FULL');assert.equal(full.status,'VALID');assert.equal(full.scope,'account-latest');
  const body=JSON.parse(await physical.get(full.id).files.get('manifest.json').text()).body;
  assert.equal(body.docs.find(f=>f.path===path).members[0].history.length,1);assert.equal(body.docs.find(f=>f.path===path).members[0].version.id,commit.head);
  assert.equal((await docs.versions(path)).length,2);assert.equal((await backup.status()).meter.fullBaseline,full.counter);
  // A fresh independently readable file is still backed up when another tip is missing.
  const third=crypto.randomUUID();active=third;for(const k of await keys(commit.head))inaccessible.add(k);
  const partial=await backup.create('FULL');assert.equal(partial.status,'PARTIAL');assert.ok(partial.missing.length>0);assert.deepEqual(partial.affectedPaths,[path]);assert.equal((await backup.status()).meter.fullBaseline,'0');
  assert.equal((await backup.verify(partial.id)).integrity,'PARTIAL');await assert.rejects(backup.previewRestore(partial.id),{code:'BACKUP_INCOMPLETE'});
  assert.ok((await keys(otherDoc.head)).every(k=>partial.availableBlocks.includes(k)));
  await backup.extract(partial.id,other,'cluster/local/documents/extracted');assert.equal((await docs.readWindow('cluster/local/documents/extracted')).text,'independent');
  active=oldFold;assert.equal((await backup.verify(old.id)).integrity,'PASS');assert.equal((await backup.status()).meter.fullBaseline,old.counter);assert.equal((await docs.readWindow(path)).text,'latest content');
  active=third;inaccessible.clear();const repaired=await backup.create('FULL');assert.equal(repaired.status,'VALID');assert.equal((await backup.status()).meter.fullBaseline,repaired.counter);
 }finally{await backup.close();await docs.close();tx.close();}
});
