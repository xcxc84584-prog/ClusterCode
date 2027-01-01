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
