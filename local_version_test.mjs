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

test('v2 decimal block limits, UTF-8 boundaries, red-black tree and partial read',async()=>{
 const {prepareBlockTree,verifyBlockTree,readBlockTree,pieces,localPath}=await import('./client/data/block-tree.mjs');
 const text='a'.repeat(511_999)+'😀'+'b'.repeat(1_050_000),blob=new Blob([text],{type:'text/plain'});
 const {manifest,blocks}=await prepareBlockTree(blob),data=new Map(blocks);
 assert.equal(await verifyBlockTree(manifest),true);assert.equal([...pieces(manifest.root)][0].length,511_999);
 assert.ok(blocks.every(([,b])=>b.size<=512_000));assert.equal(await readBlockTree(manifest,k=>data.get(k)).then(b=>b.text()),text);
 let reads=0;const sample=await readBlockTree(manifest,k=>{reads++;return data.get(k);},{start:511_999,end:512_003});assert.equal(await sample.text(),'😀');assert.equal(reads,1);
 const damaged=structuredClone(manifest);damaged.root.head.resume='changed';await assert.rejects(verifyBlockTree(damaged),/HASH_MISMATCH/);
 await assert.rejects(readBlockTree(manifest,()=>new Blob(['bad'])),/HASH_MISMATCH/);
 await assert.rejects(readBlockTree(manifest,()=>null),/MISSING_DATA/);
 assert.equal(localPath('cluster/local/chat/abc/'), 'cluster/local/chat/abc/');
 for(const path of ['cluster/cloud/x','cluster/local/%2e%2e/x','cluster/local/a%2Fb','cluster/local//a'])assert.throws(()=>localPath(path),/INVALID_PATH/);
 const empty=await prepareBlockTree(new Blob([]));assert.equal((await readBlockTree(empty.manifest,()=>{throw Error('read empty');})).size,0);
 for(let n=1;n<17;n++){const p=await prepareBlockTree(new Blob([new Uint8Array((n-1)*1_000_000+1)]));assert.equal(await verifyBlockTree(p.manifest),true);assert.equal([...pieces(p.manifest.root)].length,n);}
});

test('persistent mount verifies folder identity and claims one permission prompt per loss',async()=>{
 const {createLocalFolder}=await import('./client/model/local-folder.mjs');
 let record,permission='granted',requests=0,marker='';const fs={kind:'directory',name:'local-test',queryPermission:async()=>permission,requestPermission:async()=>{requests++;return permission;},getDirectoryHandle:async name=>{assert.ok(name.startsWith('ClusterCode-'));return fs;},getFileHandle:async()=>({getFile:async()=>new Blob([marker]),createWritable:async()=>({write:async x=>{marker=x;},close:async()=>{},abort:async()=>{}})})};
 const it={getMount:async()=>record,setMount:async(expected,r)=>{assert.equal(expected,record?.id??null);record=r;},claimMountPrompt:async id=>{assert.equal(record.id,id);if(record.prompted)return false;record.prompted=true;return true;},clearMountPrompt:async id=>{assert.equal(record.id,id);record.prompted=false;}};
 const first=createLocalFolder(it,{picker:async()=>fs});assert.equal((await first.check()).status,'unmounted');assert.equal((await first.mount()).status,'mounted');first.close();
 permission='prompt';const second=createLocalFolder(it,{picker:async()=>fs});assert.equal((await second.check({claimPrompt:true})).prompt,true);assert.equal((await second.check({claimPrompt:true})).prompt,undefined);assert.equal(requests,0);
 assert.equal((await second.recover()).status,'permission-required');assert.equal(requests,1);assert.equal((await second.check({claimPrompt:true})).prompt,undefined);
 permission='granted';assert.equal((await second.recover()).status,'mounted');permission='denied';assert.equal((await second.check({claimPrompt:true})).prompt,true);
 permission='granted';marker='{"id":"wrong"}';assert.equal((await second.check()).status,'unmounted');assert.equal(second.status().code,'MOUNT_IDENTITY_MISMATCH');assert.equal(record,null);
 assert.equal((await second.mount()).status,'mounted');assert.ok(record.id);await second.unmount();assert.equal(record,null);
});

test('persistent red-black splices match byte-array edits, including range deletion and old versions',async()=>{
 const {prepareBlockTree,spliceBlockTree,verifyBlockTree,readBlockTree}=await import('./client/data/block-tree.mjs');
 let state=123456789;
 const rnd=n=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state%n;};
 const original='0123456789',data=new Map();let text=original;
 let tree=await prepareBlockTree(new Blob([text],{type:'text/plain'}));for(const [k,v] of tree.blocks)data.set(k,v);
 const old=tree.manifest;
 for(let i=0;i<300;i++){
  const start=rnd(text.length+1),end=start+rnd(Math.min(text.length-start,6)+1),insert='x'.repeat(rnd(9));
  tree=await spliceBlockTree(tree.manifest,start,end,new Blob([insert],{type:'text/plain'}));for(const [k,v] of tree.blocks)data.set(k,v);
  text=text.slice(0,start)+insert+text.slice(end);
  // Check a fresh persisted clone, so no verified immutable cache can hide an
  // invalid color, black-height, length, digest, or aliasing regression.
  await verifyBlockTree(structuredClone(tree.manifest),{force:true});
  assert.equal(await readBlockTree(tree.manifest,k=>data.get(k)).then(b=>b.text()),text);
 }
 assert.equal(await readBlockTree(old,k=>data.get(k)).then(b=>b.text()),original);
 const emptied=await spliceBlockTree(tree.manifest,0,text.length,new Blob([]));assert.equal(emptied.manifest.root,null);assert.equal(emptied.manifest.size,0);
});

test('dynamic Piece Tree updates share unaffected subtrees and hash only logarithmic paths',async t=>{
 const {prepareBlockTree,spliceBlockTree,verifyBlockTree,readBlockTree,pieces,treeKey}=await import('./client/data/block-tree.mjs');
 let tree=await prepareBlockTree(new Blob([]));const data=new Map();
 // Build thousands of tiny separately allocated pieces without allocating a
 // giant payload; the rank/byte-index and balancing cost is independent of size.
 for(let i=0;i<2048;i++){
  tree=await spliceBlockTree(tree.manifest,tree.manifest.size,tree.manifest.size,new Blob(['a']));for(const [k,v] of tree.blocks)data.set(k,v);
 }
 const before=tree.manifest,oldNodes=new Set(pieces(before.root)),metrics={};
 const edited=await spliceBlockTree(before,1024,1025,new Blob(['z']),{metrics});for(const [k,v] of edited.blocks)data.set(k,v);
 const fresh=[...pieces(edited.manifest.root)].filter(n=>!oldNodes.has(n)).length;
 t.diagnostic(`2048 pieces: ${metrics.nodeWrites} node hashes, ${fresh} new retained nodes`);
 assert.ok(metrics.nodeWrites<240,`hashed ${metrics.nodeWrites} nodes for 2048 pieces`);
 assert.ok(fresh<80,`rewrote ${fresh} persisted node objects for 2048 pieces`);
 await verifyBlockTree(structuredClone(edited.manifest),{force:true});
 assert.equal(await readBlockTree(edited.manifest,k=>data.get(k),{start:1023,end:1026}).then(b=>b.text()),'aza');
 assert.equal(await readBlockTree(before,k=>data.get(k),{start:1023,end:1026}).then(b=>b.text()),'aaa');
 const expectedKey=await treeKey(edited.manifest),cloned=structuredClone(edited.manifest),readMetrics={};let dataReads=0;
 assert.equal(await readBlockTree(cloned,k=>{dataReads++;return data.get(k);},{start:1024,end:1025,expectedKey,metrics:readMetrics}).then(b=>b.text()),'z');
 assert.equal(dataReads,1);assert.ok(readMetrics.nodeReads<64);t.diagnostic(`keyed range: ${readMetrics.nodeReads} descriptors, ${dataReads} data read`);
 // A forged sibling length would redirect the rank search; authenticate the
 // sibling descriptors before using their size even if their Data is unread.
 cloned.root.left.bytes++;
 await assert.rejects(readBlockTree(cloned,k=>data.get(k),{start:1024,end:1025,expectedKey}),/INVALID_TREE/);
});
