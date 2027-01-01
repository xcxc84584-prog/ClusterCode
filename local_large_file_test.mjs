import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createLocalStorageModel} from './client/model/local-storage.mjs';
import {openIndexTrans} from './client/data/index-trans.mjs';
import {blobDigest} from './client/data/stream.mjs';
import {measureDelta,reached,thresholds,backupDue} from './client/data/delta-meter.mjs';
import {prepareBlockTree,spliceBlockTree} from './client/data/block-tree.mjs';

test('22 MB text import, bounded UTF-8 windows, exact COW edits, reload, fixed SUB and streamed export',async()=>{
 const scope='large-'+crypto.randomUUID(),path='cluster/local/documents/large.txt';
 const sample=new Blob(['x'.repeat(127_999),'🥝\r\n','q'.repeat(11_000_000),'Z\r\n','r'.repeat(11_000_000),'END'],{type:'text/plain'});
 let largest=0,fullReads=0;const options={fileSession:'persistent',openTrans:async scope=>{
  const tx=await openIndexTrans(scope);return {...tx,get:(store,key)=>{if(store==='blobs')fullReads++;return tx.get(store,key);},readBlobRange:(key,range)=>{assert.ok(range,'range expected');largest=Math.max(largest,range.end-range.start);return tx.readBlobRange(key,range);}};
 }};
 let model=await createLocalStorageModel(scope,options);const tx=await openIndexTrans(scope);
 try{
  const d=model.documents,created=await d.create(path,sample);assert.ok(created.size>22_000_000);
  const count=(await tx.counts()).blockData,sub=await d.createSub(path,created.member);assert.equal((await tx.counts()).blockData,count);
  let page=await d.readWindow(path,created.member);assert.equal(page.end,127_999);assert.equal(page.text,'x'.repeat(127_999));
  page=await d.readWindow(path,created.member,{start:page.end});assert.ok(page.text.startsWith('🥝\r\n'));
  const next=page.text.replace('🥝','🍋');let work=await d.stageWindow(path,created.member,created.epoch,page,next);
  assert.equal(work.dirty,true);assert.equal(work.delta.forward,4);assert.equal(work.delta.reverse,4);
  assert.equal((await tx.counts()).blockData,count+2,'one inserted piece and one value wrapper');
  const old=await d.readWindow(path,sub.member,{start:127_999});assert.ok(old.text.startsWith('🥝'));
  let tail=await d.readWindow(path,created.member,{start:created.size-5});assert.ok(tail.text.endsWith('END'));
  work=await d.stageWindow(path,created.member,created.epoch,tail,tail.text.replace('END','FINISHED'));
  assert.equal(work.size,sample.size+5);assert.equal(fullReads,0,'editing must not read a complete Blob');assert.ok(largest<=128_006);
  await model.close();model=await createLocalStorageModel(scope,options);
  const reopened=model.documents,dirty=await reopened.draftInfo(path,created.member);assert.ok(dirty);assert.equal(dirty.revision,work.revision);
  const result=await reopened.commit(path,created.member,created.epoch,work.revision);assert.ok(result.head);
  const chunks=[];await reopened.copyTo(path,created.member,null,{write:b=>{assert.ok(b.size<=512_000);chunks.push(b);}});
  const rendered=new Blob(chunks,{type:'text/plain'}),expected=new Blob([sample.slice(0,127_999),'🍋',sample.slice(128_003,sample.size-3),'FINISHED'],{type:'text/plain'});
  assert.equal(await blobDigest(rendered),await blobDigest(expected));
  assert.equal((await reopened.readWindow(path,created.member,{start:127_999})).text.slice(0,4),'🍋\r\n');
  assert.equal((await reopened.readWindow(path,sub.member,{start:127_999})).text.slice(0,4),'🥝\r\n');
  assert.equal(fullReads,0);assert.equal((await model.verify()).integrity,'PASS');
 }finally{tx.close();await model.close();}
});

test('device aggregate threshold triggers all eligible documents once; persisted counters and snapshot reference',async()=>{
 const scope='meter-'+crypto.randomUUID(),a=await createLocalStorageModel(scope,{fileSession:'A'}),b=await createLocalStorageModel(scope,{fileSession:'B'}),tx=await openIndexTrans(scope);
 try{
  const docs=[a.documents,b.documents,a.documents],paths=['a','b','c'].map(n=>'cluster/local/documents/'+n);
  const heads=await Promise.all(docs.map((d,i)=>d.create(paths[i])));
  const before=BigInt((await a.documents.meter()).committed);
  for(let i=0;i<2;i++){const w=await docs[i].readWindow(paths[i]);const result=await docs[i].stageWindow(paths[i],heads[i].member,heads[i].epoch,w,(i===0?'a':'b').repeat(i===0?400_000:350_000));assert.ok(result.dirty);}
  const pending=await a.documents.meter();assert.ok(pending.pending>750_000&&pending.pending<1_000_000);
  const w=await docs[2].readWindow(paths[2]),last=await docs[2].stageWindow(paths[2],heads[2].member,heads[2].epoch,w,'c'.repeat(300_000));
  assert.equal(last.dirty,false);
  const after=await b.documents.meter();assert.equal(after.pending,0);assert.ok(BigInt(after.committed)>before+1_050_000n);
  assert.equal((await a.documents.autoCommit()).triggered,false);assert.equal((await a.documents.meter()).committed,after.committed);
  for(let i=0;i<3;i++)assert.equal((await docs[i].versions(paths[i])).length,2);
  // Inject a previously accumulated counter just below the snapshot boundary,
  // rather than allocate 256 MB solely for a threshold test.
  const key='documents/a',file=await tx.get('managedFiles',key),m=file.members[0];m.meter={committed:'255999999',snapshotBaseline:'0'};
  const {meta}=await tx.state();await tx.apply(meta.generation,{meta,managed:{path:key,file}});
  const page=await a.documents.readWindow(paths[0]),update=await a.documents.stageWindow(paths[0],heads[0].member,heads[0].epoch,page,'Z'+page.text.slice(1));
  await a.documents.commit(paths[0],heads[0].member,heads[0].epoch,update.revision);
  const current=(await a.documents.info(paths[0])).members[0];assert.equal(current.snapshots.length,1);assert.equal(current.snapshots[0].version,current.head);assert.equal(current.meter.snapshotBaseline,current.meter.committed);
 }finally{tx.close();await a.close();await b.close();}
});

test('Delta Meter counts reversible byte changes, not unchanged splits, and exact backup boundaries',async()=>{
 const original=await prepareBlockTree(new Blob(['abc🥝def'],{type:'text/plain'})),edited=await spliceBlockTree(original.manifest,3,7,new Blob(['🍋'],{type:'text/plain'}));
 const delta=measureDelta(original.manifest,edited.manifest);assert.equal(delta.forward,4);assert.equal(delta.reverse,4);assert.ok(delta.tree>0&&delta.head>0);assert.equal(delta.total,delta.forward+delta.reverse+delta.tree+delta.head);
 assert.equal(reached('255999999','0',thresholds.snapshot),false);assert.equal(reached('256000000','0',thresholds.snapshot),true);
 assert.equal(backupDue({committed:'127999999'}),null);assert.equal(backupDue({committed:'128000000'}),'DIFF');assert.equal(backupDue({committed:'512000000'}),'FULL');
});
