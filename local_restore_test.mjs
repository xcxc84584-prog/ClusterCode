import 'fake-indexeddb/auto';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {openIndexTrans} from './client/data/index-trans.mjs';
import {createLocalFiles} from './client/model/local-files.mjs';
import {createLocalBackup} from './client/model/local-backup.mjs';
import {restoreLegacyBackup} from './client/data/legacy-capture.mjs';

function physicalFolder(){const entries=new Map();return {
 entries,status:()=>({status:'mounted'}),async listBackups(){return [...entries.values()].map(x=>({id:x.id,kind:x.kind}));},
 async openBackup(kind,id,{create=false}={}){if(create)entries.set(id,{id,kind,files:new Map()});const record=entries.get(id);if(!record||record.kind!==kind)throw Error('MISSING_BACKUP');return {mountId:'mount',read:async k=>record.files.get(k),write:async(k,v)=>record.files.set(k,v)};},
 async removeBackup(kind,id){entries.delete(id);}
};}
function factory(tx,folder,{clock=Date.now}={}){return createLocalBackup(tx,folder,{restoreFiles:session=>createLocalFiles(tx,{session,clock}),restoreLegacy:(legacy,options)=>restoreLegacyBackup(tx,legacy,options)});}
const path=name=>'cluster/local/documents/'+name;
async function edit(files,where,member,epoch,value){const w=await files.readWindow(where,member),s=await files.stageWindow(where,member,epoch,w,value);return files.commit(where,member,epoch,s.revision);}
const read=async(files,where,member,version)=>(await files.read(where,member,version)).blob.text();

test('exact set restores old content by appending, archives newly added file, and keeps normal history/idempotent progress',async()=>{
 const scope='restore-'+crypto.randomUUID(),tx=await openIndexTrans(scope),folder=physicalFolder(),docs=createLocalFiles(tx),back=factory(tx,folder);
 try{
  const a=await docs.create(path('A'),'one');await edit(docs,path('A'),a.member,a.epoch,'two');const historical=await docs.versions(path('A'));
  const b=await docs.create(path('B'),'unchanged');await docs.release(path('A'),a.member,a.epoch);await docs.release(path('B'),b.member,b.epoch);const full=await back.create('FULL');
  const again=await docs.request(path('A'),a.member);await edit(docs,path('A'),a.member,again.epoch,'three');await docs.release(path('A'),a.member,again.epoch);
  const d=await docs.create(path('D'),'keep in trash');await docs.release(path('D'),d.member,d.epoch);
  let p=await back.previewRestore(full.id);assert.deepEqual(p.changed,[path('A')]);assert.deepEqual(p.removed,[path('D')]);assert.deepEqual(p.unchanged,[path('B')]);
  const task=await back.restore(full.id,{plan:p});assert.equal(task.status,'COMPLETE',JSON.stringify(task));assert.equal(await read(docs,path('A')),'two');assert.deepEqual(await docs.list(),[path('A'),path('B')]);
  const versions=await docs.versions(path('A'));assert.equal(versions.length,4);assert.ok(versions.some(v=>v.id===historical[0].id));assert.equal(await read(docs,path('A'),a.member,versions[1].id),'three');assert.equal((await docs.versions(path('B'))).length,1);
  const archived=await tx.get('managedFiles','documents/D');assert.ok(archived.deletedAt);assert.ok(await tx.get('memberVersions',d.head));const result=await back.retry(task.id);assert.equal(result.status,'COMPLETE');assert.equal((await docs.versions(path('A'))).length,4);
 }finally{await back.close();await docs.close();tx.close();}
});

test('long lock delays only its file and resumes durable partial restore without replaying completed files',async()=>{
 const scope='restore-wait-'+crypto.randomUUID(),tx=await openIndexTrans(scope),folder=physicalFolder();let now=100000;const clock=()=>now,docs=createLocalFiles(tx,{clock}),back=factory(tx,folder,{clock});let reopened;
 try{
  const a=await docs.create(path('A'),'old A'),b=await docs.create(path('B'),'old B');const full=await back.create('FULL');await edit(docs,path('A'),a.member,a.epoch,'new A');await edit(docs,path('B'),b.member,b.epoch,'new B');await docs.lock(path('A'),a.member,a.epoch,1);await docs.release(path('B'),b.member,b.epoch);
  let task=await back.restore(full.id,{plan:await back.previewRestore(full.id)});assert.equal(task.status,'WAITING');assert.equal(await read(docs,path('B')),'old B');assert.equal(await read(docs,path('A')),'new A');const versions=(await docs.versions(path('B'))).length;
  // A successful file may be edited again while another is waiting. Retry
  // must leave that new edit alone rather than restoring the old content again.
  const bLease=await docs.request(path('B'),b.member);await edit(docs,path('B'),b.member,bLease.epoch,'newer B');await docs.release(path('B'),b.member,bLease.epoch);
  await back.close();await docs.unlock(path('A'),a.member);await docs.release(path('A'),a.member,a.epoch);
  reopened=factory(tx,folder,{clock});task=await reopened.retry(task.id);assert.equal(task.status,'COMPLETE',JSON.stringify(task));assert.equal(await read(docs,path('A')),'old A');assert.equal(await read(docs,path('B')),'newer B');assert.equal((await docs.versions(path('B'))).length,versions+1);
 }finally{await reopened?.close();await back.close();await docs.close();tx.close();}
});

test('complete IndexedDB loss: catalog reconstructs owner-bound Full+Diff, restores fixed SUB and original histories',async()=>{
 const scope='restore-disaster-'+crypto.randomUUID(),folder=physicalFolder(),tx=await openIndexTrans(scope),docs=createLocalFiles(tx),backup=factory(tx,folder);
 const a=await docs.create(path('A'),'first');await edit(docs,path('A'),a.member,a.epoch,'second');const sub=await docs.createSub(path('A'),a.member);await edit(docs,path('A'),a.member,a.epoch,'third');const f=await backup.create('FULL');await edit(docs,path('A'),a.member,a.epoch,'fourth');const d=await backup.create('DIFF');assert.equal(d.base,f.id);
 await backup.close();await docs.close();tx.close();await new Promise((ok,no)=>{const r=indexedDB.deleteDatabase('cluster-code.local.v1.'+encodeURIComponent(scope));r.onsuccess=ok;r.onerror=no;});
 const fresh=await openIndexTrans(scope),writer=createLocalFiles(fresh),restore=factory(fresh,folder);
 try{
  assert.deepEqual(await restore.list(),[]);const catalog=await restore.rebuildCatalog();assert.equal(catalog.valid,2);assert.equal(catalog.imported,2);assert.equal((await restore.verify(d.id)).integrity,'PASS');
  const task=await restore.restore(d.id,{plan:await restore.previewRestore(d.id)});assert.equal(task.status,'COMPLETE',JSON.stringify(task));assert.equal(await read(writer,path('A')),'fourth');assert.equal(await read(writer,path('A'),sub.member),'second');assert.equal((await writer.versions(path('A'),a.member)).length,4);
  assert.equal((await writer.verify()).files,1);assert.equal(await read(writer,path('A'),a.member,a.head),'first');
  const other=await openIndexTrans('other-'+scope),wrong=factory(other,folder);try{const invalid=await wrong.rebuildCatalog();assert.equal(invalid.imported,0);assert.equal(invalid.failed.length,2);}finally{await wrong.close();other.close();}
 }finally{await restore.close();await writer.close();fresh.close();}
});

test('confirmed preview cannot overwrite edits made while waiting for identity; stale item requires a new confirmation',async()=>{
 const scope='restore-stale-'+crypto.randomUUID(),tx=await openIndexTrans(scope),folder=physicalFolder(),docs=createLocalFiles(tx),back=factory(tx,folder);
 try{
  const a=await docs.create(path('A'),'old');const full=await back.create('FULL');await edit(docs,path('A'),a.member,a.epoch,'new');const plan=await back.previewRestore(full.id);
  const task=await back.restore(full.id,{plan});assert.equal(task.status,'WAITING');assert.equal(task.items.find(x=>x.path===path('A')).code,'RESTORE_IDENTITY_WAIT');
  // The existing editor rejects handoff; no task may silently acquire again
  // or overwrite a later edit according to the originally confirmed state.
  const state=await docs.status(path('A'),a.member);assert.equal(state.role,'owner');await docs.reject(path('A'),a.member,state.requestId);
  await edit(docs,path('A'),a.member,a.epoch,'changed after confirmation');await docs.release(path('A'),a.member,a.epoch);
  const after=await back.retry(task.id);assert.equal(after.items.find(x=>x.path===path('A')).code,'STALE_RESTORE_PLAN');assert.equal(await read(docs,path('A')),'changed after confirmation');
  const cancelled=await back.cancel(task.id);assert.equal(cancelled.status,'CANCELLED');
  const fresh=await back.restore(full.id,{plan:await back.previewRestore(full.id)});assert.equal(fresh.status,'COMPLETE');assert.equal(await read(docs,path('A')),'old');
 }finally{await back.close();await docs.close();tx.close();}
});

test('catalog adoption is user-picked, owner-bound and read-only until verified catalog completes',async()=>{
 const {createLocalFolder}=await import('./client/model/local-folder.mjs'),owner='account-1',id=crypto.randomUUID();let record=null,seen=0;
 const marker=new Blob([JSON.stringify({schemaVersion:1,id,owner})]);
 const handle={kind:'directory',name:'ClusterCode-'+id,queryPermission:async()=> 'granted',getFileHandle:async name=>{assert.equal(name,'mount.json');return {getFile:async()=>marker};}};
 const adapter={scope:owner,getMount:async()=>record,setMount:async(expected,next)=>{assert.equal(record?.id??null,expected);record=next;},clearMountPrompt:async()=>{}};
 const model=createLocalFolder(adapter,{picker:()=>{seen++;return Promise.resolve(handle);}});
 const result=await model.adopt();assert.equal(seen,1);assert.equal(result.status,'catalog-required');assert.ok(record.needsCatalog);assert.equal((await model.check()).status,'catalog-required');
 await model.finishCatalog();assert.equal(model.status().status,'mounted');assert.equal(record.needsCatalog,false);model.close();
 const wrong=createLocalFolder({...adapter,scope:'different',getMount:async()=>null},{picker:()=>Promise.resolve(handle)});await assert.rejects(wrong.adopt(),{code:'MOUNT_OWNER_MISMATCH'});wrong.close();
});

test('latest-only Fold reconstructs current main and SUB after IndexedDB loss without inventing prior Data',async()=>{
 const scope='latest-disaster-'+crypto.randomUUID(),mountId=crypto.randomUUID(),baseFolder=physicalFolder(),folder={...baseFolder,status:()=>({status:'mounted',mountId})};
 // The fake directory's physical mount ID must agree with the published record.
 folder.openBackup=async(...args)=>({...await baseFolder.openBackup(...args),mountId});
 const tx=await openIndexTrans(scope),docs=createLocalFiles(tx),backup=factory(tx,folder);
 const a=await docs.create(path('A'),'old source'),sub=await docs.createSub(path('A'),a.member);
 await edit(docs,path('A'),a.member,a.epoch,'new main');await edit(docs,path('A'),sub.member,sub.epoch,'new sub');
 const latest=await backup.create('FULL');assert.equal(latest.status,'VALID');assert.equal(latest.scope,'account-latest');
 await backup.close();await docs.close();tx.close();await new Promise((ok,no)=>{const r=indexedDB.deleteDatabase('cluster-code.local.v1.'+encodeURIComponent(scope));r.onsuccess=ok;r.onerror=no;});
 const fresh=await openIndexTrans(scope),writer=createLocalFiles(fresh),recovery=factory(fresh,folder);
 try{
  assert.equal((await recovery.rebuildCatalog()).valid,1);
  const result=await recovery.restore(latest.id,{plan:await recovery.previewRestore(latest.id)});assert.equal(result.status,'COMPLETE',JSON.stringify(result));
  assert.equal(await read(writer,path('A'),a.member),'new main');assert.equal(await read(writer,path('A'),sub.member),'new sub');
  assert.equal((await writer.versions(path('A'),a.member)).length,1);assert.equal((await writer.verify()).files,1);
  assert.ok((await fresh.get('memberVersions',a.head)).metadataOnly);
 }finally{await recovery.close();await writer.close();fresh.close();}
});
