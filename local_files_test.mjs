import 'fake-indexeddb/auto';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createLocalStorageModel} from './client/model/local-storage.mjs';
import {openIndexTrans} from './client/data/index-trans.mjs';
import {createVersionCLI} from './client/model/version-cli.mjs';

test('persistent member identity, fixed-source SUB, stale Draft recovery, scoped switch and COW',async()=>{
 const scope='member-'+crypto.randomUUID(),path='cluster/local/documents/a.md',other='cluster/local/documents/b.md';
 let now=1_700_000_000_000;const options={clock:()=>now};
 const a=await createLocalStorageModel(scope,{...options,fileSession:'A'});let b=await createLocalStorageModel(scope,{...options,fileSession:'B'});
 const tx=await openIndexTrans(scope);
 try{
  const d=a.documents,initial='x'.repeat(520_000)+'🥝'+'y'.repeat(520_000);
  const main=await d.create(path,initial);
  await b.documents.create(other,'unrelated');
  const before=(await tx.counts()).blockData;
  const sub=await d.createSub(path,main.member);
  assert.equal((await tx.counts()).blockData,before,'fixed reference must not copy bytes');
  // unrelated member held by B does not block A07.
  await d.switchMain(path,sub.member);await d.switchMain(path,main.member);
  const first=await d.stage(path,main.member,main.epoch,main.head,initial.replace('🥝','🍋'));
  assert.equal((await tx.counts()).blockData,before+2,'only changed UTF-8 bytes + encoded value');
  const committed=await d.commit(path,main.member,main.epoch,first.revision);
  assert.equal(await (await d.read(path,sub.member)).blob.text(),initial);
  const uncommitted=await d.stage(path,main.member,main.epoch,committed.head,initial.replace('🥝','🍊'));
  assert.ok(uncommitted.dirty);
  let request=await b.documents.request(path,main.member);
  assert.equal(request.status,'PENDING');assert.equal(request.deadline,now+10_000);
  assert.equal((await d.status(path,main.member)).role,'owner');
  await assert.rejects(d.commit(path,main.member,main.epoch,uncommitted.revision),{code:'IDENTITY_NOT_HELD'});
  await d.reject(path,main.member,request.requestId);
  assert.equal((await d.status(path,main.member)).status,'EDITING');
  assert.equal((await b.documents.status(path,main.member)).status,'READ_ONLY');
  request=await b.documents.request(path,main.member);now+=4_000;
  await b.close();b=await createLocalStorageModel(scope,{...options,fileSession:'B'});
  assert.equal((await b.documents.status(path,main.member)).deadline,request.deadline);
  assert.equal((await b.documents.advance(path,main.member,request.requestId)).status,'PENDING');
  now+=6_000;
  const granted=await b.documents.advance(path,main.member,request.requestId);
  assert.equal(granted.status,'EDITING');assert.notEqual(granted.epoch,main.epoch);
  await assert.rejects(d.stage(path,main.member,main.epoch,committed.head,'stale'),{code:'IDENTITY_NOT_HELD'});
  await assert.rejects(b.documents.switchMain(path,sub.member),{code:'IDENTITY_NOT_HELD'});
  const work=await b.documents.stage(path,main.member,granted.epoch,committed.head,initial.replace('🥝','🍇'));
  const result=await b.documents.commit(path,main.member,granted.epoch,work.revision);
  assert.equal(result.recovered.length,1);
  assert.equal(await (await d.read(path,result.recovered[0])).blob.text(),initial.replace('🥝','🍊'));
  assert.equal(await d.draft(path,main.member),null);
  const restored=await b.documents.restore(path,main.member,granted.epoch,main.head);
  assert.notEqual(restored.head,main.head);
  assert.equal((await b.documents.versions(path,main.member)).length,4);
  assert.equal(await (await d.read(path,main.member)).blob.text(),initial);
  await b.documents.lock(path,main.member,granted.epoch,24);
  assert.equal((await d.request(path,main.member)).status,'LONG_LOCKED');
  assert.equal((await d.folderAccess('cluster/local/documents/')).allowed,false);
  await assert.rejects(b.documents.lock(path,main.member,granted.epoch,25),{code:'INVALID_DURATION'});
  await b.documents.unlock(path,main.member);
  assert.equal((await d.request(path,main.member)).status,'PENDING');
  const current=await tx.state({keys:['documents/a.md']});
  await assert.rejects(tx.apply(current.meta.generation,{meta:current.meta,changes:[['documents/a.md',null]]}),{code:'MANAGED_FILE_IDENTITY_REQUIRED'});
  assert.equal((await a.verify()).integrity,'PASS');
 }finally{tx.close();await a.close();await b.close();}
});

test('Diagnosis managed commands reuse one session, enforce source and device, read previous version',async()=>{
 const scope='cli-'+crypto.randomUUID(),cli=createVersionCLI(()=>scope);
 const path='cluster/local/documents/cli.md',root='storage local ',cmd=(s)=>cli(root+s);
 const initial=await cmd('document create '+path);
 assert.equal((await cmd('identity '+path)).status,'EDITING');
 await cmd('write '+path+' -Input "hello world" -Base '+initial.head);
 assert.equal((await cmd('pending '+path)).dirty,true);
 await cmd('commit '+path);
 assert.equal(await cmd('read '+path),'hello world');
 assert.equal(await cmd('version show '+path+' '+initial.head),'');
 const sub=await cmd('file create '+path);
 assert.equal((await cmd('file list '+path)).members.length,2);
 await cmd('file switch '+path+' '+sub.member);
 assert.equal((await cmd('info '+path)).main,sub.member);
 const {device}=await cmd('identity device');
 await assert.rejects(cmd('identity lock '+path+' -Device wrong -Hours 1'),/DEVICE_MISMATCH/);
 await cmd('identity lock '+path+' -Device '+device+' -Hours 1');
 assert.equal((await cmd('identity locks')).length,1);
 await cmd('identity unlock '+path);
 assert.equal((await cmd('verify')).integrity,'PASS');
});

test('shared physical pieces remain reachable when an older manifest is removed',async()=>{
 const scope='shared-'+crypto.randomUUID(),model=await createLocalStorageModel(scope),tx=await openIndexTrans(scope);
 try{
  const path='cluster/local/documents/gc.md',first='x'.repeat(520_000)+'aaa'+'y'.repeat(520_000);
  const start=await model.documents.create(path,first);
  await model.documents.stage(path,start.member,start.epoch,start.head,first.replace('aaa','old'));
  const old=(await tx.entries('memberWork'))[0][1].value,oldBlob=(await tx.get('values',old))[1];
  const next=first.replace('aaa','old!');const work=await model.documents.stage(path,start.member,start.epoch,start.head,next);
  await model.documents.commit(path,start.member,start.epoch,work.revision);
  const {meta}=await tx.state();await tx.apply(meta.generation,{meta,removeValues:[old],removeBlobs:[oldBlob]});
  assert.equal(await (await model.documents.read(path)).blob.text(),next);
  assert.equal((await model.verify()).integrity,'PASS');
 }finally{tx.close();await model.close();}
});
