import 'fake-indexeddb/auto';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createLocalStorageModel} from './client/model/local-storage.mjs';
import {openIndexTrans,retryBlockIO} from './client/data/index-trans.mjs';
import {createVersionCLI} from './client/model/version-cli.mjs';
const scope=()=>crypto.randomUUID();
const path=name=>'cluster/local/documents/'+name;

async function edit(d,p,member,text){const status=await d.status(p,member),info=await d.info(p),head=info.members.find(x=>x.id===member).head;const work=await d.stage(p,member,status.epoch,head,text);return d.commit(p,member,status.epoch,work.revision);}

test('confirmed boundary snapshot preserves fixed source, denies pruned history, and garbage collects only unreachable data',async()=>{
 const owner=scope(),a=await createLocalStorageModel(owner,{fileSession:'A'}),b=await createLocalStorageModel(owner,{fileSession:'B'}),tx=await openIndexTrans(owner);
 try{
  const p=path('a.md'),d=a.documents,first=await d.create(p,'first content'),sub=await d.createSub(p,first.member);
  const v1=await edit(d,p,first.member,'second content'),v2=await edit(d,p,first.member,'third content'),v3=await edit(d,p,first.member,'fourth content');
  a.stage('chat/room-1/messages/1',{text:'legacy message',file:new Blob(['legacy data'])});await a.flush();
  const before=await tx.counts(),plan=await d.pruneHistory(p,first.member,v2.head);
  assert.equal(plan.pruned,2);assert.equal(plan.pinned,1);assert.deepEqual(await tx.counts(),before);
  await assert.rejects(b.documents.pruneHistory(p,first.member,v2.head,{confirm:true}),{code:'IDENTITY_NOT_HELD'});
  await d.pruneHistory(p,first.member,v2.head,{confirm:true});
  assert.deepEqual((await d.versions(p,first.member)).map(v=>v.id),[v3.head,v2.head]);
  assert.equal((await d.info(p)).members[0].boundary.version,v2.head);
  assert.equal(await (await d.read(p,sub.member)).blob.text(),'first content');
  await assert.rejects(d.read(p,first.member,first.head),{code:'VERSION_NOT_RETAINED'});
  await assert.rejects(d.read(p,first.member,v1.head),{code:'VERSION_NOT_RETAINED'});
  assert.equal(await tx.has('memberVersions',first.head),true);
  const gc=await a.cleanupOrphans({confirm:true});assert.ok(gc.values>0);
  assert.equal(await tx.has('memberVersions',v1.head),false);
  assert.equal(await (await d.read(p,first.member,v2.head)).blob.text(),'third content');
  assert.equal((await a.verify()).integrity,'PASS');
  assert.equal((await a.verify()).prunedProjectionValues>0,true);
  assert.equal((await a.readAll({prefix:'chat/'}))[0][1].text,'legacy message');
  const restored=await d.restore(p,first.member,first.epoch,v2.head);assert.notEqual(restored.head,v2.head);
  assert.equal((await d.versions(p,first.member)).length,3);
  await d.purge(p,{member:sub.member,confirm:true});
  assert.equal(await tx.has('memberVersions',first.head),true);
  const gc2=await a.cleanupOrphans({confirm:true});assert.ok(gc2.memberVersions>=1);assert.equal(await tx.has('memberVersions',first.head),false);
  assert.equal((await a.verify()).integrity,'PASS');
 }finally{tx.close();await a.close();await b.close();}
});

test('logical deletion preserves leases/history, exact retention threshold, permanent delete fences old projection and keeps unrelated chat',async()=>{
 const owner=scope();let now=100_000;const a=await createLocalStorageModel(owner,{fileSession:'A',clock:()=>now}),b=await createLocalStorageModel(owner,{fileSession:'B',clock:()=>now});
 try{
  const p=path('x.md'),d=a.documents,first=await d.create(p,'persistent content');
  a.stage('chat/u/messages/1',{text:'keep'});await a.flush();
  await assert.rejects(b.documents.markDeleted(p,{confirm:true}),{code:'IDENTITY_NOT_HELD'});
  await d.markDeleted(p,{confirm:true});assert.deepEqual(await d.list(),[]);assert.equal((await d.trash()).length,1);await assert.rejects(d.read(p),{code:'FILE_NOT_FOUND'});
  assert.equal((await a.verify()).integrity,'PASS');
  now+=24*3_600_000;assert.deepEqual((await d.cleanTrash()).eligible,[]);
  now++;assert.equal((await d.cleanTrash()).eligible.length,1);
  await d.restoreDeleted(p,{confirm:true});assert.equal(await (await d.read(p)).blob.text(),'persistent content');assert.equal((await d.trash()).length,0);
  await d.markDeleted(p,{confirm:true});await assert.rejects(d.purge(p,{confirm:true,marker:'stale'}),{code:'STALE_DELETE_MARKER'});
  await d.purge(p,{confirm:true});
  const gc=await a.cleanupOrphans({confirm:true});assert.ok(gc.values>0);
  assert.equal((await a.verify()).integrity,'PASS');assert.equal((await a.readAll({prefix:'chat/'}))[0][1].text,'keep');
  const tx=await openIndexTrans(owner);try{
   const {meta}=await tx.state();assert.ok(meta.managedPaths.includes('documents/x.md'));
   await assert.rejects(tx.apply(meta.generation,{meta,changes:[['documents/x.md','forged']]}),{code:'MANAGED_FILE_IDENTITY_REQUIRED'});
  }finally{tx.close();}
  const second=await d.create(p,'new content');assert.notEqual(second.member,first.member);assert.equal((await a.verify()).integrity,'PASS');
 }finally{await a.close();await b.close();}
});

test('folder permanent deletion is atomic across all member identities; pending work rejects without discarding',async()=>{
 const owner=scope(),a=await createLocalStorageModel(owner,{fileSession:'A'}),b=await createLocalStorageModel(owner,{fileSession:'B'});
 try{
  const one=path('test/a'),two=path('test/b'),other=path('outside'),folder=path('test/'),d=a.documents;
  const first=await d.create(one,'a'),second=await b.documents.create(two,'b');
  await d.create(other,'keep');
  await assert.rejects(d.purgeFolder(folder,{confirm:true}),{code:'IDENTITY_NOT_HELD'});
  assert.equal((await d.list()).length,3);
  await b.documents.release(two,second.member,second.epoch);assert.equal((await d.request(two)).status,'EDITING');
  await d.stage(one,first.member,first.epoch,first.head,'pending');
  await assert.rejects(d.purgeFolder(folder,{confirm:true}),{code:'PENDING_WORK'});
  await d.commit(one,first.member,first.epoch,(await d.draftInfo(one)).revision);
  assert.equal((await d.purgeFolder(folder,{confirm:true})).files,2);
  assert.deepEqual(await d.list(),[other]);await a.cleanupOrphans({confirm:true});assert.equal((await a.verify()).integrity,'PASS');
 }finally{await a.close();await b.close();}
});

test('Diagnosis maintenance commands enforce explicit confirmation and return recoverable state',async()=>{
 const cli=createVersionCLI(()=> 'cli-maintenance-'+owner),owner=scope(),p=path('cli'),run=cmd=>cli('storage local '+cmd);
 const start=await run('document create '+p);
 await run('write '+p+' -Input "new value" -Base '+start.head);const update=await run('commit '+p);
 const preview=await run('history clean '+p+' '+update.head);assert.equal(preview.confirmed,false);
 const cleaned=await run('history clean '+p+' '+update.head+' -Confirm');assert.equal(cleaned.pruned,1);
 await assert.rejects(run('delete '+p+' -All'),/CONFIRM_REQUIRED/);
 await run('trash mark '+p+' -Confirm');assert.equal((await run('trash list')).length,1);
 await run('trash restore '+p+' -Confirm');assert.equal(await run('read '+p),'new value');
 const done=await run('delete '+p+' -All -Confirm');assert.equal(done.permanent,true);
 assert.equal((await run('verify')).integrity,'PASS');
});

test('per-block transient IO retries only the failing block, no repeat deterministic errors',async()=>{
 let calls=0;
 const result=await retryBlockIO(async()=>{if(++calls<3)throw new DOMException('busy','NotReadableError');return 'fixed';});
 assert.equal(result,'fixed');assert.equal(calls,3);calls=0;
 await assert.rejects(retryBlockIO(async()=>{calls++;throw Error('HASH_MISMATCH');}),/HASH_MISMATCH/);assert.equal(calls,1);
});

test('expiry maintenance singleflight respects retained identity and only cleans eligible released files',async()=>{
 const owner=scope();let now=1_000;const a=await createLocalStorageModel(owner,{fileSession:'A',clock:()=>now}),b=await createLocalStorageModel(owner,{fileSession:'B',clock:()=>now});
 try{
  const free=path('free'),busy=path('busy'),x=await a.documents.create(free,'free data');await b.documents.create(busy,'other data');
  await a.documents.markDeleted(free,{confirm:true});await a.documents.release(free,x.member,x.epoch);await b.documents.markDeleted(busy,{confirm:true});
  now+=86_400_001;
  const [first,second]=await Promise.all([a.maintain({force:true}),a.maintain({force:true})]);
  assert.deepEqual(first,second);assert.equal(first.done.length,1);assert.equal(first.blocked.length,1);assert.equal((await a.documents.trash()).length,1);
  assert.equal((await b.documents.status(busy)).status,'EDITING');
 }finally{await a.close();await b.close();}
});

test('external orphan sweep validates mount, excludes referenced and unknown-adopted blocks, releases reservations on completion',async()=>{
 const owner=scope(),tx=await openIndexTrans(owner),id=crypto.randomUUID(),keys=[];
 function dir(name){const children=new Map();return {kind:'directory',name,children,queryPermission:async()=> 'granted',async getDirectoryHandle(n){const v=children.get(n);if(!v)throw new DOMException('missing','NotFoundError');return v;},async getFileHandle(n){const v=children.get(n);if(!v)throw new DOMException('missing','NotFoundError');return v;},async *entries(){yield* children.entries();},async removeEntry(n){children.delete(n);}};}
 const file=blob=>({kind:'file',getFile:async()=>blob}),root=dir('root'),app=dir('ClusterCode-'+id),blocks=dir('blocks');
 root.children.set(app.name,app);app.children.set('blocks',blocks);app.children.set('mount.json',file(new Blob([JSON.stringify({schemaVersion:1,id})])));
 let mount={id,directory:app.name,handle:root},locks=Object.getOwnPropertyDescriptor(navigator,'locks');
 Object.defineProperty(navigator,'locks',{configurable:true,value:{request:async(name,opts,run)=>run({name})}});
 const model=await createLocalStorageModel(owner,{openTrans:async()=>({...tx,getMount:async()=>mount}),fileSession:'A'});
 try{
  const p=path('live');await model.documents.create(p,'current bytes');const rows=await tx.entries('blockMeta'),active=rows.find(([,r])=>r.kind==='data')[0];
  const orphan=crypto.randomUUID();blocks.children.set(active+'.bin',file(new Blob(['physical retained'])));blocks.children.set(orphan+'.bin',file(new Blob(['unlinked'])));
  mount={...mount,needsCatalog:true};await assert.rejects(model.cleanupOrphans({confirm:true}),{code:'CATALOG_RECOVERY_REQUIRED'});assert.ok(blocks.children.has(orphan+'.bin'));
  mount={...mount,needsCatalog:false,direct:true};const blocked=await model.cleanupOrphans({confirm:true});assert.equal(blocked.externalPending[0].code,'ADOPTED_FOLDER_REVIEW_REQUIRED');assert.ok(blocks.children.has(orphan+'.bin'));
  mount={...mount,direct:false};const cleaned=await model.cleanupOrphans({confirm:true});assert.deepEqual(cleaned.externalRemoved,[orphan]);assert.ok(blocks.children.has(active+'.bin'));assert.ok(!blocks.children.has(orphan+'.bin'));
  assert.deepEqual(await tx.reservedOrphans(),[]);
 }finally{await model.close();if(locks)Object.defineProperty(navigator,'locks',locks);else delete navigator.locks;}
});

test('independent failed block remains Dirty while valid gap commits, retry publishes only remainder',async()=>{
 const owner=scope(),a=await createLocalStorageModel(owner,{fileSession:'A'}),tx=await openIndexTrans(owner),p=path('partial'),d=a.documents;
 let raw;
 try{
  const original='a'.repeat(600_000)+'b'.repeat(600_000),initial=await d.create(p,original);
  let page=await d.readWindow(p,initial.member,{start:0}),pending=await d.stageWindow(p,initial.member,initial.epoch,page,page.text.slice(0,5)+'X'+page.text.slice(6));
  page=await d.readWindow(p,initial.member,{start:700_000});pending=await d.stageWindow(p,initial.member,initial.epoch,page,page.text.slice(0,5)+'Y'+page.text.slice(6));
  assert.equal(pending.dirty,true);
  const rows=await tx.entries('blockMeta'),failedRow=rows.find(([,r])=>r.kind==='data'&&r.size===1&&r.hash==='18f5384d58bcb1bba0bcd9e6a6781d1a6ac2cc280c330ecbab6cb7931b721552');
  assert.ok(failedRow);const failedKey=failedRow[0],saved=await tx.readBlock(failedKey);
  raw=await new Promise((ok,no)=>{const r=indexedDB.open('cluster-code.local.v1.'+encodeURIComponent(owner));r.onsuccess=()=>ok(r.result);r.onerror=()=>no(r.error);});
  const change=fn=>new Promise((ok,no)=>{const t=raw.transaction('blockData','readwrite');t.oncomplete=ok;t.onerror=()=>no(t.error);fn(t.objectStore('blockData'));});
  await change(s=>s.delete(failedKey));
  const step=await d.commit(p,initial.member,initial.epoch,pending.revision);
  assert.equal(step.partial,true);assert.equal(step.dirty,true);assert.equal(step.failedBlocks[0].key,failedKey);
  assert.equal((await d.draftInfo(p,initial.member)).base,step.head);
  const mid=await (await d.read(p)).blob.text();assert.equal(mid[5],'X');assert.equal(mid[700_005],'b');
  const counter=(await d.meter()).committed;
  await change(s=>s.put(saved,failedKey));const done=await d.commit(p,initial.member,initial.epoch,pending.revision);
  assert.equal(done.dirty,false);assert.ok(BigInt((await d.meter()).committed)>BigInt(counter));
  const final=await (await d.read(p)).blob.text();assert.equal(final[5],'X');assert.equal(final[700_005],'Y');assert.equal((await d.versions(p,initial.member)).length,3);assert.equal((await a.verify()).integrity,'PASS');
 }finally{raw?.close();tx.close();await a.close();}
});

test('failed sole edit gap never advances HEAD or charges delta; pending block retry survives reopen',async()=>{
 const owner=scope(),p=path('blocked');let a=await createLocalStorageModel(owner,{fileSession:'A'});const tx=await openIndexTrans(owner);let raw;
 try{
  const first=await a.documents.create(p,'abc'),draft=await a.documents.stage(p,first.member,first.epoch,first.head,'xyz'),value=await tx.get('values',draft.value),manifest=await tx.blobManifest(value[1]),key=manifest.root.head.key,saved=await tx.readBlock(key),counter=(await a.documents.meter()).committed;
  raw=await new Promise((ok,no)=>{const req=indexedDB.open('cluster-code.local.v1.'+owner);req.onsuccess=()=>ok(req.result);req.onerror=()=>no(req.error);});
  const update=fn=>new Promise((ok,no)=>{const t=raw.transaction('blockData','readwrite');t.oncomplete=ok;t.onerror=()=>no(t.error);fn(t.objectStore('blockData'));});
  await update(s=>s.delete(key));const result=await a.documents.commit(p,first.member,first.epoch,draft.revision);
  assert.equal(result.partial,false);assert.equal(result.head,first.head);assert.equal(result.dirty,true);assert.equal((await a.documents.meter()).committed,counter);
  await a.close();a=await createLocalStorageModel(owner,{fileSession:'A'});assert.equal((await a.documents.draftInfo(p)).failedBlocks[0].key,key);
  await update(s=>s.put(saved,key));const retried=await a.documents.commit(p,first.member,first.epoch,draft.revision);assert.equal(retried.dirty,false);assert.equal(await (await a.documents.read(p)).blob.text(),'xyz');assert.equal((await a.verify()).integrity,'PASS');
 }finally{raw?.close();tx.close();await a.close();}
});
