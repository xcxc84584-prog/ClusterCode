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
