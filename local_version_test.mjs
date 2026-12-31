import test from 'node:test';
import assert from 'node:assert/strict';
import {prepareValue,decodeValue,revision,reconstruct,verifyRevision,difference,treeHash} from './client/data/version.mjs';
import {readChunks,pipeData,blobDigest} from './client/data/stream.mjs';
test('reversible record-level versions retain main and divergent branches',async()=>{
 const zero=new Map(),a=new Map([['x','a']]),b=new Map([['x','b'],['y','y']]),c=new Map([['x','c']]);
 const A=await revision(null,difference(zero,a)),B=await revision(A.hash,difference(a,b)),C=await revision(A.hash,difference(a,c),{branch:'other'});
 const nodes=new Map([A,B,C].map(n=>[n.hash,n])),load=k=>nodes.get(k);
 assert.equal(await verifyRevision(A),true);assert.equal(await verifyRevision({...A,time:0}),false);
 assert.deepEqual(await reconstruct(b,B.hash,C.hash,load),c);
 assert.deepEqual(await reconstruct(c,C.hash,A.hash,load),a);
 assert.deepEqual(await reconstruct(b,B.hash,null,load),zero);
 assert.equal(await treeHash(a),await treeHash(new Map(a)));
 await assert.rejects(reconstruct(new Map([['x','corrupt']]),B.hash,A.hash,load),/CORRUPT_CHAIN/);
});
test('canonical values and immutable file content references',async()=>{
 const file=new File(['data'],'report.md',{type:'text/markdown',lastModified:42});
 const a=await prepareValue({z:file,a:1}),b=await prepareValue({a:1,z:file});
 assert.equal(a.hash,b.hash);assert.equal(a.blobs.size,1);
 const restored=await decodeValue(a.data,k=>a.blobs.get(k),{verify:true});
 assert.equal(restored.z.name,file.name);assert.equal(await restored.z.text(),'data');
 assert.notEqual(await blobDigest(file),await blobDigest(new Blob(['DATA'])));
});
test('data stream backpressure and cancellation',async()=>{
 const received=[];let active=0;
 const bytes=await pipeData(new Blob(['hello']),new WritableStream({async write(chunk){assert.equal(active++,0);await Promise.resolve();received.push(chunk);active--;}}));
 assert.equal(bytes,5);assert.equal(await new Blob(received).text(),'hello');
 const controller=new AbortController();controller.abort();await assert.rejects(async()=>{for await(const _ of readChunks(new Blob(['hello']),{signal:controller.signal})){}},/abort/i);
});

test('reject unsupported or cyclic values without lossy canonicalization',async()=>{
 const cycle={};cycle.self=cycle;
 for(const value of [new Map(),new Set(),new Date(),new Uint8Array(2),cycle,[,1],{x:Infinity},{get x(){throw Error('getter must not run');}}]){
  await assert.rejects(prepareValue(value),/INVALID_VALUE/);
 }
 const shared={a:1};assert.ok((await prepareValue({left:shared,right:shared})).hash);
});
test('malformed SVG runs stop without repeated suffix scans',async()=>{
 const {svgRanges}=await import('./ui/markdown-svg.mjs');
 assert.equal(svgRanges('<svg>'.repeat(20000)).length,0);
 assert.equal(svgRanges('<svg><svg/></svg> <svg/>').length,2);
 assert.equal(svgRanges('<svg '.repeat(20000)).length,0);
});

test('nearest ancestor reconstruct only traverses changed path and supports cancellation',async()=>{
 const nodes=new Map(),refs=new Map();let head=null,previous=null;
 for(let i=0;i<120;i++){const before=new Map(refs);refs.set('x',String(i));const node=await revision(head,difference(before,refs));nodes.set(node.hash,node);previous=head;head=node.hash;}
 let reads=0;const load=key=>{reads++;return nodes.get(key);};
 assert.deepEqual(await reconstruct(refs,head,head,load),refs);assert.equal(reads,0);
 assert.equal((await reconstruct(refs,head,previous,load)).get('x'),'118');assert.ok(reads<=2);
 const controller=new AbortController();controller.abort();await assert.rejects(reconstruct(refs,head,previous,load,{signal:controller.signal}),/abort/i);
});
test('binary stream contract validates chunks and respects written bytes',async()=>{
 const chunks=new ReadableStream({start(c){c.enqueue(new Uint16Array([1,2]));c.enqueue(new ArrayBuffer(3));c.close();}});
 let bytes=0;assert.equal(await pipeData(chunks,new WritableStream({write(v){assert.ok(v instanceof Uint8Array);bytes+=v.byteLength;}})),7);assert.equal(bytes,7);
 const invalid=new ReadableStream({start(c){c.enqueue('abc');c.close();}});await assert.rejects(pipeData(invalid,new WritableStream()),/Binary chunk required/);
});

test('local CLI cancellation interrupts a stalled identity lookup without starting storage',async()=>{
 const {createVersionCLI}=await import('./client/model/version-cli.mjs');const controller=new AbortController();
 const cli=createVersionCLI(()=>new Promise(()=>{}));const pending=cli('storage status',{signal:controller.signal});await Promise.resolve();controller.abort();
 await assert.rejects(pending,e=>e.name==='AbortError');
});

test('batch version backup projects only selected records, retains branches and binary history, detects corruption',async()=>{
 const {backupSelection,createBackup,readBackup}=await import('./client/data/backup.mjs');
 const values=new Map(),blobs=new Map(),nodes=new Map(),add=async value=>{const p=await prepareValue(value);values.set(p.hash,p.data);for(const [h,b] of p.blobs)blobs.set(h,b);return p.hash;};
 const a=await add({file:new Blob(['abc'])}),b=await add({file:new Blob(['def'])}),privateHash=await add({secret:'unselected'}),c=await add({x:3});
 const root=await revision(null,[{key:'docs/a',before:null,after:a},{key:'private/secret',before:null,after:privateHash}]);
 const main=await revision(root.hash,[{key:'docs/a',before:a,after:b},{key:'docs/c',before:null,after:c}]);
 const other=await revision(root.hash,[{key:'docs/a',before:a,after:null}],{branch:'other'});
 for(const n of [root,main,other])nodes.set(n.hash,n);
 const meta={main:'main',branches:{main:{head:main.hash,state:'MAIN'},other:{head:other.hash,state:'ACTIVE'}}};
 const source={meta,load:h=>nodes.get(h),get:(s,h)=>(s==='values'?values:blobs).get(h)};
 const selectors=backupSelection(['virtual path/docs/a','virtual path/docs/c','virtual path/docs/a']);
 const result=await createBackup({...source,selectors}),archive=await readBackup(result.file);
 assert.equal(archive.manifest.nodes.length,3);assert.equal(archive.manifest.branches.length,2);assert.equal(archive.blobs.size,2);assert.equal(archive.values.has(privateHash),false);
 assert.ok(archive.manifest.nodes.every(n=>n.changes.every(c=>c.key.startsWith('docs/'))));
 assert.equal(await (await decodeValue(archive.values.get(a),h=>archive.blobs.get(h))).file.text(),'abc');
 const damaged=new Blob([result.file.slice(0,result.file.size-1),new Uint8Array([0])]);await assert.rejects(readBackup(damaged),/CORRUPT_BLOB/);
 await assert.rejects(createBackup({...source,selectors:['docs/a','docs/missing']}),/FILE_NOT_FOUND/);
 assert.deepEqual(backupSelection(['virtual path/chat/my-room/messages/one']),['agents/my-room','chat/my-room/']);
});

test('local backup import re-anchors history atomically without replacing unrelated records',async()=>{
 const {createLocalStorageModel}=await import('./client/model/local-storage.mjs');
 function memory(){
  let meta={generation:0,head:null,main:'main',branches:{main:{head:null,state:'MAIN'}},full:null,depth:0},snapshot,refs=new Map();
  const stores={values:new Map(),blobs:new Map(),versions:new Map()};
  return async()=>({close(){},async state({keys,prefix,metadataOnly=false,includeSnapshot=false}={}){
   return {meta:structuredClone(meta),refs:metadataOnly?new Map():new Map([...refs].filter(([k])=>(!keys||keys.includes(k))&&(prefix===undefined||k.startsWith(prefix)))),...(includeSnapshot?{snapshot:structuredClone(snapshot)}:{})};
  },async get(s,k){return stores[s].get(k);},async getMany(s,ks){return ks.map(k=>stores[s].get(k));},async keys(s){return [...stores[s].keys()];},
  async apply(expected,plan){assert.equal(expected,meta.generation);for(const [k,v] of plan.changes??[])v===null?refs.delete(k):refs.set(k,v);for(const s of ['values','blobs'])for(const [k,v] of plan[s]??[])stores[s].set(k,v);for(const n of plan.versions??[])stores.versions.set(n.hash,n);meta={...structuredClone(plan.meta),generation:expected+1};if(plan.snapshot){snapshot=structuredClone(plan.snapshot);meta.full={hash:snapshot.hash,treeHash:snapshot.treeHash,files:snapshot.refs.length,size:1};}}
  });
 }
 const policy=()=>({localFlushMs:10000,localSnapshotEvery:32});
 const source=await createLocalStorageModel('source-'+crypto.randomUUID(),{openTrans:memory(),policy});
 const destination=await createLocalStorageModel('target-'+crypto.randomUUID(),{openTrans:memory(),policy});
 try{
  source.stage('docs/a',{text:'v1',file:new Blob(['a'])});await source.flush();
  source.stage('docs/a',{text:'v2'});source.stage('docs/b',{text:'b'});source.stage('private/z',{text:'private'});await source.flush();
  const {file}=await source.download(['virtual path/docs/']);
  destination.stage('docs/a',{text:'old'});destination.stage('private/keep',{text:'keep'});await destination.flush();
  const stale=await destination.uploadrecover(file);destination.stage('private/keep',{text:'new'});await destination.flush();
  await assert.rejects(destination.uploadrecover(file,{confirm:true,expectedHash:stale.hash,expectedGeneration:stale.generation}),/STALE_RESTORE_PLAN/);
  const preview=await destination.uploadrecover(file);
  await assert.rejects(destination.uploadrecover(file,{confirm:true,expectedHash:preview.hash,expectedGeneration:preview.generation,authorize:()=>{throw Error('IDENTITY_CHANGED');}}),/IDENTITY_CHANGED/);
  const commit=await destination.uploadrecover(file,{confirm:true,expectedHash:preview.hash,expectedGeneration:preview.generation});
  assert.equal(commit.committed,true);assert.equal((await destination.verify()).integrity,'PASS');
  const data=new Map(await destination.readAll());assert.equal(data.get('docs/a').text,'v2');assert.equal(data.get('docs/b').text,'b');assert.equal(data.get('private/keep').text,'new');assert.equal(data.has('private/z'),false);
  const branches=await destination.branch('list');assert.equal(Object.keys(branches).length,2);
 }finally{await source.close();await destination.close();}
});
