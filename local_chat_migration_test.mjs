import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createChatStorage} from './client/model/chat-storage.mjs';
import {openIndexTrans} from './client/data/index-trans.mjs';
import {prepareValue,revision,difference,treeHash} from './client/data/version.mjs';
import {prepareLegacyBackup,validateLegacyBackup,verifyLegacyBlobIds,restoreLegacyBackup} from './client/data/legacy-capture.mjs';
const req=r=>new Promise((ok,no)=>{r.onsuccess=()=>ok(r.result);r.onerror=()=>no(r.error);});
const complete=tx=>new Promise((ok,no)=>{tx.oncomplete=ok;tx.onabort=()=>no(tx.error);});
async function legacy(scope){
 const opening=indexedDB.open('cluster-code.local.v1.'+encodeURIComponent(scope),1);
 opening.onupgradeneeded=()=>{for(const name of ['objects','values','blobs','versions','metadata']){const s=opening.result.createObjectStore(name);if(name==='versions')s.createIndex('time','time');}};
 const db=await req(opening),owner={id:'legacy-room',name:'Old room',mode:'general'},file={id:'file',name:'old.txt',blob:new File(['old bytes'],'old.txt',{type:'text/plain',lastModified:100})},message={id:'m',text:'old',persistOrder:0,files:['file']};
 const values=await Promise.all([owner,message,file].map(v=>prepareValue(v))),refs=new Map(['agents/legacy-room','chat/legacy-room/messages/m','chat/legacy-room/files/file'].map((k,i)=>[k,values[i].hash]));
 const node=await revision(null,difference(new Map(),refs)),snapshot={hash:node.hash,refs:[...refs],treeHash:await treeHash(refs)};
 const tx=db.transaction(['objects','values','blobs','versions','metadata'],'readwrite'),done=complete(tx);
 for(const [k,v] of refs)tx.objectStore('objects').put(v,k);for(const v of values){tx.objectStore('values').put(v.data,v.hash);for(const [k,b] of v.blobs)tx.objectStore('blobs').put(b,k);}
 tx.objectStore('versions').put(node,node.hash);tx.objectStore('metadata').put({generation:1,head:node.hash,main:'main',branches:{main:{head:node.hash,state:'MAIN'}},full:snapshot,depth:0},'state');await done;db.close();return {refs,node,file};
}
test('V1 chat migrates without changing identifiers, original branch and attachments; subsequent edits enter unified meter',async()=>{
 const scope='chat-'+crypto.randomUUID(),old=await legacy(scope),model=await createChatStorage(scope),tx=await openIndexTrans(scope);
 try{
  const before=await model.hydrate();assert.equal(before.agents[0].name,'Old room');assert.equal(before.messages.get('legacy-room')[0].text,'old');assert.equal(await before.messages.get('legacy-room')[0].files[0].blob.text(),'old bytes');
  assert.equal((await model.migrate()).complete,true);assert.equal((await tx.state()).meta.head,old.node.hash);assert.deepEqual((await tx.state()).refs,old.refs);
  const value=await tx.get('values',old.refs.get('chat/legacy-room/files/file')),blobKey=value[1].find(([k])=>k==='blob')[1][1];assert.equal((await tx.blobManifest(blobKey)).schemaVersion,2);
  const previous=before.messages.get('legacy-room')[0];model.room('legacy-room','m',{...previous,text:'new'},previous);await model.flush();
  const meter=await model.documents.meter();assert.ok(BigInt(meter.committed)>0n);assert.equal(meter.committed,meter.legacyCommitted);
  model.room('legacy-room','m',{...previous,text:'new'},previous);await model.flush();assert.equal((await model.documents.meter()).committed,meter.committed);
  const capture=await tx.captureBackup({id:crypto.randomUUID(),kind:'FULL'}),prepared=await prepareLegacyBackup(tx,capture.legacy);assert.equal(capture.record.scope,'account-local');assert.equal(capture.record.documentPins.length,0);
  assert.ok(prepared.legacy.values.some(v=>v.value===old.refs.get('chat/legacy-room/messages/m')));assert.ok(prepared.legacy.versions.some(v=>v.hash===old.node.hash));
  await validateLegacyBackup(prepared.legacy);await verifyLegacyBlobIds(prepared.legacy,row=>tx.readBlock(row.key));
  const freshScope='lost-'+crypto.randomUUID(),restored=await openIndexTrans(freshScope);
  try{await restoreLegacyBackup(restored,prepared.legacy,{readBlock:row=>tx.readBlock(row.key),backupId:capture.record.id});assert.ok(await restored.has('versions',old.node.hash));}finally{restored.close();}
  const reopened=await createChatStorage(freshScope);try{const hydrated=await reopened.hydrate();assert.equal(hydrated.messages.get('legacy-room')[0].text,'new');assert.equal(await hydrated.messages.get('legacy-room')[0].files[0].blob.text(),'old bytes');assert.equal((await reopened.verify()).integrity,'PASS');}finally{await reopened.close();}
  assert.equal((await model.verify()).integrity,'PASS');
 }finally{tx.close();await model.close();}
});

test('attachment viewer uses a shared managed identity, range tokens and metadata-only persistence',async()=>{
 const scope='viewer-'+crypto.randomUUID();let now=1000;
 const a=await createChatStorage(scope,{fileSession:'A',clock:()=>now}),b=await createChatStorage(scope,{fileSession:'B',clock:()=>now});
 const file={id:'attachment',name:'large.md',file:new File(['# Intro\n','x'.repeat(22_000_000),'END'],'large.md',{type:'text/markdown'})};
 try{
  a.agent('room',{id:'room',name:'Test'});a.room('room','m',{id:'m',files:[file],text:'attachment',persistOrder:0});await a.flush();
  const x=await a.attachmentDocuments.open(file),y=await b.attachmentDocuments.open(file);
  const initial=await x.read({working:false});assert.ok(initial.text.length<=128000);assert.equal((await x.status()).status,'FREE');
  await assert.rejects(x.stage(null,initial,'invalid'),/IDENTITY_NOT_HELD/);
  const owner=await x.request();assert.equal(owner.status,'EDITING');
  const work=await x.stage(owner.epoch,initial,'# Changed\n'+initial.text.slice(8));assert.ok(work.dirty);
  const request=await y.request();assert.equal(request.status,'PENDING');assert.equal((await x.status()).role,'owner');
  await assert.rejects(y.stage(owner.epoch,initial,'invalid'),/IDENTITY_NOT_HELD/);
  await x.reject(request.requestId);assert.equal((await x.status()).status,'EDITING');
  const again=await y.request();now+=10001;const granted=await y.advance(again.requestId);assert.equal(granted.status,'EDITING');
  await assert.rejects(x.commit(owner.epoch,work.revision),/IDENTITY_NOT_HELD/);
  const tail=await y.read({start:file.file.size-3});assert.equal(tail.text,'END');
  const changed=await y.stage(granted.epoch,tail,'TAIL');assert.equal((await y.commit(granted.epoch,changed.revision)).dirty,false);
  const linked=await y.currentFile();assert.equal(linked.file,undefined);assert.equal(linked.size,file.file.size+1);
  b.room('room','m',{id:'m',files:[linked],text:'attachment',persistOrder:0},{files:[file]});await b.flush();
  const loaded=(await b.hydrateRoom('room')).messages.get('room')[0].files[0];assert.equal(loaded.documentPath,linked.documentPath);assert.equal(loaded.file,undefined);
  const verified=await b.attachmentDocuments.blob(loaded);assert.equal(await verified.slice(-4).text(),'TAIL');
  assert.equal((await y.info()).members.length,2);
  await x.close();await y.close();assert.equal((await b.documents.status(linked.documentPath)).status,'FREE');
 }finally{await a.close();await b.close();}
});
