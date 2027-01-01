import 'fake-indexeddb/auto';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createLocalStorageModel} from './client/model/local-storage.mjs';
import {openIndexTrans} from './client/data/index-trans.mjs';
import {createLocalRecovery} from './client/model/local-recovery.mjs';
import {pieces} from './client/data/block-tree.mjs';
const req=r=>new Promise((ok,no)=>{r.onsuccess=()=>ok(r.result);r.onerror=()=>no(r.error);});
async function corrupt(scope,store,key,data){
 const db=await req(indexedDB.open('cluster-code.local.v1.'+encodeURIComponent(scope)));
 try{await new Promise((ok,no)=>{const tx=db.transaction(store,'readwrite');tx.oncomplete=ok;tx.onabort=()=>no(tx.error);const os=tx.objectStore(store);data===undefined?os.delete(key):os.put(data,key);});}finally{db.close();}
}
async function ref(tx,path,member){
 const f=await tx.get('managedFiles',path.slice('cluster/local/'.length)),m=f.members.find(m=>m.id===member),v=await tx.get('memberVersions',m.head),data=await tx.get('values',v.value);
 return {version:v,tree:data[1],manifest:await tx.blobManifest(data[1])};
}
test('exact recovery tries local duplicate then backup; retains evidence and unchanged version',async()=>{
 const scope='recovery-'+crypto.randomUUID(),model=await createLocalStorageModel(scope),tx=await openIndexTrans(scope);
 const path='cluster/local/documents/a.txt',other='cluster/local/documents/b.txt',text='exact original bytes';
 const a=await model.documents.create(path,text),b=await model.documents.create(other,text),r=await ref(tx,path,a.member),key=[...pieces(r.manifest.root)][0].head.key;
 let calls=0;
 const recovery=createLocalRecovery(tx,{readBlock:async()=>{throw Error('not mounted');}},{recoverBlock:async()=>{calls++;return new Blob([text]);}},model.documents);
 try{
  await corrupt(scope,'blockData',key,new Blob(['bad']));
  assert.equal((await recovery.auto(path)).state,'RECOVERED');assert.equal(calls,0);
  assert.equal(await (await model.documents.read(path)).blob.text(),text);
  assert.equal((await model.documents.versions(path))[0].id,a.head);
  const logs=await recovery.logs(path);assert.ok(logs[0].attempts.some(x=>x.level==='L2'&&x.outcome==='REPAIRED'));
  const source=await ref(tx,other,b.member),k=[...pieces(source.manifest.root)][0].head.key;
  await corrupt(scope,'blockData',key,new Blob(['bad again']));await corrupt(scope,'blockData',k,undefined);
  const outcome=await recovery.auto(path);assert.equal(outcome.state,'RECOVERED');assert.equal(calls,1);assert.ok(outcome.attempts.some(x=>x.level==='L3'&&x.outcome==='REPAIRED'));
  const evidence=(await tx.keys('metadata')).filter(k=>k.startsWith('recovery-evidence:'));assert.equal(evidence.length,2);
  assert.equal(await (await tx.get('metadata',evidence.find(k=>k.includes(outcome.id)))).data.text(),'bad again');
 }finally{tx.close();await model.close();}
});
test('failure stops at explicit L4 consent and keeps broken HEAD; no fake restored bytes',async()=>{
 const scope='recovery-fail-'+crypto.randomUUID(),model=await createLocalStorageModel(scope),tx=await openIndexTrans(scope),path='cluster/local/documents/fail.txt';
 try{
  const a=await model.documents.create(path,'old'),w=await model.documents.readWindow(path,a.member),change=await model.documents.stageWindow(path,a.member,a.epoch,w,'new content');
  await model.documents.commit(path,a.member,a.epoch,change.revision);
  const r=await ref(tx,path,a.member),key=[...pieces(r.manifest.root)][0].head.key;
  await corrupt(scope,'blockData',key,new Blob(['bad']));
  const recovery=createLocalRecovery(tx,{readBlock:async()=>{throw Error('MISSING');}},{recoverBlock:async()=>{throw Error('NO_BACKUP');}},model.documents);
  const outcome=await recovery.auto(path);assert.equal(outcome.state,'NEEDS_REVIEW');assert.deepEqual(outcome.attempts.slice(-4).map(a=>a.level),['L2','L3','L4','L5']);
  await assert.rejects(recovery.restoreOlder(path,a.member,a.head),/CONFIRM_REQUIRED/);
  assert.equal((await model.documents.versions(path))[0].id,r.version.id);
  const restored=await recovery.restoreOlder(path,a.member,a.head,{confirm:true});
  assert.notEqual(restored.head,r.version.id);assert.equal(await (await model.documents.read(path)).blob.text(),'old');
  assert.equal((await model.documents.versions(path)).length,3);
 }finally{tx.close();await model.close();}
});
test('exact backup repairs damaged member version, encoded value and tree without changing HEAD',async()=>{
 const scope='recovery-structure-'+crypto.randomUUID(),model=await createLocalStorageModel(scope),tx=await openIndexTrans(scope),path='cluster/local/documents/structure.txt';
 try{
  const a=await model.documents.create(path,'authenticated record'),r=await ref(tx,path,a.member),value=await tx.get('values',r.version.value),manifest=structuredClone(r.manifest);
  const backup={recoverMemberVersion:async()=>r.version,recoverValue:async()=>value,recoverManifest:async()=>manifest,recoverBlock:async()=>{throw Error('unexpected block recovery');}};
  await corrupt(scope,'memberVersions',a.head,{...r.version,time:r.version.time+1});
  await corrupt(scope,'values',r.version.value,['tree-blob','broken','text/plain',1]);
  await corrupt(scope,'blobs',r.tree,{...manifest,size:manifest.size+1});
  const recovery=createLocalRecovery(tx,{readBlock:async()=>{throw Error('MISSING');}},backup,model.documents);
  const repaired=await recovery.auto(path);assert.equal(repaired.state,'RECOVERED');assert.equal((await model.documents.versions(path))[0].id,a.head);
  assert.equal(await (await model.documents.read(path)).blob.text(),'authenticated record');
  assert.equal((await tx.keys('metadata')).filter(k=>k.startsWith('recovery-evidence:'+repaired.id)).length,3);
 }finally{tx.close();await model.close();}
});
