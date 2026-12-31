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
