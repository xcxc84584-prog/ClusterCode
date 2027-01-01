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
  assert.equal((await model.documents.meter()).fullBaseline,full.counter);assert.ok(BigInt((await model.documents.meter()).committed)>BigInt(full.counter));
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
  const before=(await model.documents.meter()).diffBaseline;await edit('fourth');
  blocked=true;await assert.rejects(backups.create('FULL'),/DISK_FULL/);assert.equal((await model.documents.meter()).diffBaseline,before);blocked=false;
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
