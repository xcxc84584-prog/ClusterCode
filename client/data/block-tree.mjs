import {sha256} from './stream.mjs';
import {storageProtocolConstants} from '../../contracts/public/iam-policy.mjs';

// Immutable, ordered Piece Tree for persisted byte ranges. New content uses
// decimal byte limits; legacy Blob IDs remain valid for existing revisions.
export const TEXT_BLOCK_BYTES=storageProtocolConstants.TEXT_BLOCK_BYTES,MAX_BLOCK_BYTES=storageProtocolConstants.MAX_BLOCK_BYTES;
const fail=code=>Object.assign(Error(code),{code});
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const uuid=x=>typeof x==='string'&&/^[a-f0-9-]{36}$/.test(x);
const headBody=h=>[h.schemaVersion,h.key,h.hash,h.valid,h.dirty,h.resume,h.parserIndex,h.extension,h.length];
const headDigest=h=>sha256(JSON.stringify(headBody(h)));
const nodeDigest=n=>sha256(JSON.stringify([n.color,n.head.headHash,n.offset,n.length,n.bytes,n.left?.hash??null,n.right?.hash??null]));
const size=n=>n?.bytes??0;
// Immutable verified snapshots let a path-copy operation reuse trusted nodes.
// A fresh persisted/untrusted input still receives a full structural audit
// before any edit; an explicit audit never relies on unverified height hints.
const verified=new WeakSet(),blackHeights=new WeakMap(),frozenHeads=new WeakSet();
const red=n=>n?.color==='R';
const height=n=>n===null?0:blackHeights.get(n);
function freezeHead(h,seen=new WeakSet()){
 if(!h||typeof h!=='object'||frozenHeads.has(h)||seen.has(h))return h;
 seen.add(h);for(const value of Object.values(h))freezeHead(value,seen);
 Object.freeze(h);frozenHeads.add(h);return h;
}
function seal(manifest){Object.freeze(manifest);verified.add(manifest);return manifest;}
async function node(color,left,row,right,metrics){
 const h=height(left);if(h===undefined||h!==height(right))throw fail('INVALID_TREE');
 const {head,offset=0,length=head.length}=row;
 const n={color,head:freezeHead(head),offset,length,left,right,bytes:size(left)+length+size(right)};
 n.hash=await nodeDigest(n);blackHeights.set(n,h+(color==='B'?1:0));Object.freeze(n);
 if(metrics)metrics.nodeWrites=(metrics.nodeWrites??0)+1;
 return n;
}
const blacken=(n,metrics)=>red(n)?node('B',n.left,n,n.right,metrics):n;
// Okasaki balancing at a black parent. Temporary red/red only occurs on the
// single descended spine. All other subtrees remain shared with old versions.
async function balance(color,left,row,right,metrics){
 if(color==='B'){
  if(red(left)&&red(left.left)){
   const x=left.left;return node('R',await node('B',x.left,x,x.right,metrics),left,await node('B',left.right,row,right,metrics),metrics);
  }
  if(red(left)&&red(left.right)){
   const x=left.right;return node('R',await node('B',left.left,left,x.left,metrics),x,await node('B',x.right,row,right,metrics),metrics);
  }
  if(red(right)&&red(right.left)){
   const x=right.left;return node('R',await node('B',left,row,x.left,metrics),x,await node('B',x.right,right,right.right,metrics),metrics);
  }
  if(red(right)&&red(right.right)){
   const x=right.right;return node('R',await node('B',left,row,right.left,metrics),right,await node('B',x.left,x,x.right,metrics),metrics);
  }
 }
 return node(color,left,row,right,metrics);
}
// Join two ordered, black-rooted trees around one piece. Descend only the
// taller tree's appropriate spine to the matching black height, then rebalance.
async function join(left,row,right,metrics){
 left=await blacken(left,metrics);right=await blacken(right,metrics);
 if(height(left)===height(right))return node('B',left,row,right,metrics);
 async function descendRight(n){
  if(height(n)===height(right)&&!red(n))return node('R',n,row,right,metrics);
  return balance(n.color,n.left,n,await descendRight(n.right),metrics);
 }
 async function descendLeft(n){
  if(height(n)===height(left)&&!red(n))return node('R',left,row,n,metrics);
  return balance(n.color,await descendLeft(n.left),n,n.right,metrics);
 }
 return blacken(await(height(left)>height(right)?descendRight(left):descendLeft(right)),metrics);
}
// Split by the subtree byte index, slicing the boundary piece without reading
// its Data; all non-boundary trees are reused rather than flattened/rebuilt.
async function split(root,offset,metrics){
 if(offset===0)return [null,root];if(offset===size(root))return [root,null];
 const start=size(root.left),end=start+root.length;
 if(offset<start){const [a,b]=await split(root.left,offset,metrics);return [a,await join(b,root,root.right,metrics)];}
 if(offset>end){const [a,b]=await split(root.right,offset-end,metrics);return [await join(root.left,root,a,metrics),b];}
 if(offset===start)return [root.left,await join(null,root,root.right,metrics)];
 if(offset===end)return [await join(root.left,root,null,metrics),root.right];
 const length=offset-start;
 return [await join(root.left,{head:root.head,offset:root.offset,length},null,metrics),await join(null,{head:root.head,offset:root.offset+length,length:root.length-length},root.right,metrics)];
}
async function concat(left,right,metrics){
 if(!left)return blacken(right,metrics);if(!right)return blacken(left,metrics);
 let first=right;while(first.left)first=first.left;
 const [,rest]=await split(right,first.length,metrics);
 return join(left,first,rest,metrics);
}
export function localPath(path){
 if(typeof path!=='string'||!path.startsWith('cluster/local/'))throw fail('INVALID_PATH');
 const parts=path.slice(14).split('/');
 if(parts.at(-1)==='')parts.pop();
 for(const part of parts){let decoded;try{decoded=decodeURIComponent(part);}catch{throw fail('INVALID_PATH');}if(!decoded||decoded!==decoded.normalize('NFC')||decoded==='.'||decoded==='..'||/[\\/\u0000-\u001f\u007f]/.test(decoded))throw fail('INVALID_PATH');}
 return 'cluster/local/'+parts.map(p=>encodeURIComponent(decodeURIComponent(p))).join('/')+(path.endsWith('/')&&parts.length?'/':'');
}
async function cut(blob,signal){
 const text=/^(text\/|application\/(json|xml|javascript|markdown)(;|$))/i.test(blob.type),limit=text?TEXT_BLOCK_BYTES:MAX_BLOCK_BYTES;
 const rows=[];
 for(let from=0;from<blob.size;){
  signal?.throwIfAborted();let end=Math.min(from+limit,blob.size);
  // A valid UTF-8 continuation byte may never start the next piece. Inspect
  // at most four bytes; malformed/binary input is preserved losslessly too.
  if(text&&end<blob.size){const probe=new Uint8Array(await blob.slice(end-3,end+1).arrayBuffer());let i=3;while(i>0&&(probe[i]&192)===128)i--;if(i<3)end-=3-i;}
  const data=blob.slice(from,end),head={schemaVersion:2,key:crypto.randomUUID(),hash:await sha256(await data.arrayBuffer()),valid:true,dirty:false,resume:'',parserIndex:null,extension:{},length:data.size};
  head.headHash=await headDigest(head);rows.push({head,data});from=end;
 }
 return rows;
}
// Linear bulk-load of an initially sorted red-black tree: only the lowest
// incomplete level is red. The persisted nodes carry aggregate byte lengths.
function redLevel(n){let level=0;for(let m=n-1;m>=0;m=Math.floor(m/2)-1)level++;return level;}
async function build(rows,metrics){
 const red=redLevel(rows.length);
 async function at(lo,hi,depth){if(lo>hi)return null;const mid=lo+Math.floor((hi-lo)/2),left=await at(lo,mid-1,depth+1),right=await at(mid+1,hi,depth+1);return node(depth===red?'R':'B',left,rows[mid],right,metrics);}
 return at(0,rows.length-1,0);
}
export async function prepareBlockTree(blob,{signal}={}){
 if(!(blob instanceof Blob))throw fail('INVALID_VALUE');
 const rows=await cut(blob,signal),root=await build(rows);
 return {manifest:seal({schemaVersion:2,size:blob.size,type:blob.type,root}),blocks:rows.map(({head,data})=>[head.key,data])};
}
// Fault-only partial commit helper: assemble verified fixed-reference
// pieces without copying Data or assuming correspondence across changed gaps.
export async function manifestFromPieces(type,rows){
 const root=await build(rows),manifest={schemaVersion:2,type,size:size(root),root};await verifyBlockTree(manifest);return manifest;
}
export function* pieces(root){if(!root)return;yield* pieces(root.left);yield root;yield* pieces(root.right);}
export async function verifyBlockTree(manifest,{force=false}={}){
 if(!force&&verified.has(manifest))return true;
 if(manifest?.schemaVersion!==2||!Number.isSafeInteger(manifest.size)||manifest.size<0||typeof manifest.type!=='string'||manifest.root&&manifest.root.color!=='B')throw fail('INVALID_TREE');
 const seen=new Map(),nodes=new Set();
 async function check(n,depth=0){
  if(n===null)return {black:1,bytes:0};
  if(!n||depth>64||!['R','B'].includes(n.color)||!n.head||!uuid(n.head.key)||nodes.has(n))throw fail('INVALID_TREE');
  nodes.add(n);const h=n.head;if(seen.has(h.key)&&seen.get(h.key)!==h.headHash)throw fail('INVALID_TREE');seen.set(h.key,h.headHash);
  if(h.schemaVersion!==2||h.valid!==true||h.dirty!==false||typeof h.resume!=='string'||!hex(h.hash)||!hex(h.headHash)||!Number.isInteger(h.length)||h.length<1||h.length>MAX_BLOCK_BYTES||!Number.isInteger(n.offset)||!Number.isInteger(n.length)||n.offset<0||n.length<1||n.offset+n.length>h.length||await headDigest(h)!==h.headHash)throw fail('HASH_MISMATCH');
  if(n.color==='R'&&(n.left?.color==='R'||n.right?.color==='R'))throw fail('INVALID_TREE');
  const l=await check(n.left,depth+1),r=await check(n.right,depth+1),bytes=l.bytes+n.length+r.bytes;
  if(l.black!==r.black||bytes!==n.bytes||await nodeDigest(n)!==n.hash)throw fail('INVALID_TREE');
  return {black:l.black+(n.color==='B'?1:0),bytes};
 }
 if((await check(manifest.root)).bytes!==manifest.size)throw fail('INVALID_TREE');
 // Do not cache or freeze any nodes before the entire audit succeeds.
 function freeze(n){if(n===null)return 0;const h=freeze(n.left)+(n.color==='B'?1:0);freeze(n.right);blackHeights.set(n,h);freezeHead(n.head);Object.freeze(n);return h;}
 freeze(manifest.root);seal(manifest);return true;
}
// Persistent byte splice: split twice, bulk-build only the newly inserted
// data, and join the surviving trees. Existing verified snapshots are immutable.
export async function spliceBlockTree(manifest,start,end,insert,{signal,metrics}={}){
 if(!(insert instanceof Blob)||!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<start||end>manifest.size)throw fail('INVALID_RANGE');
 signal?.throwIfAborted();await verifyBlockTree(manifest);signal?.throwIfAborted();
 if(start===end&&insert.size===0)return {manifest,blocks:[]};
 const [before,rest]=await split(manifest.root,start,metrics),[,after]=await split(rest,end-start,metrics);
 const added=await cut(insert,signal),middle=await build(added,metrics);
 const root=await concat(await concat(before,middle,metrics),after,metrics);signal?.throwIfAborted();
 const result={schemaVersion:2,type:manifest.type,size:manifest.size-(end-start)+insert.size,root};
 if(size(root)!==result.size||red(root))throw fail('INVALID_TREE');
 return {manifest:seal(result),blocks:added.map(({head,data})=>[head.key,data])};
}
// Managed text documents are currently bounded to 2 MiB. Determine a single
// contiguous changed byte range without splitting valid UTF-8 code points.
export async function patchBlockTree(manifest,previous,next){
 if(previous.size!==manifest.size||previous.size>2_097_152||next.size>2_097_152||previous.type!==next.type)return prepareBlockTree(next);
 const a=new Uint8Array(await previous.arrayBuffer()),b=new Uint8Array(await next.arrayBuffer());let prefix=0,suffix=0;
 while(prefix<a.length&&prefix<b.length&&a[prefix]===b[prefix])prefix++;
 while(prefix>0&&((a[prefix]&192)===128||(b[prefix]&192)===128))prefix--;
 while(suffix<a.length-prefix&&suffix<b.length-prefix&&a[a.length-1-suffix]===b[b.length-1-suffix])suffix++;
 while(suffix>0&&((a[a.length-suffix]&192)===128||(b[b.length-suffix]&192)===128))suffix--;
 return spliceBlockTree(manifest,prefix,a.length-suffix,next.slice(prefix,b.length-suffix,next.type));
}
// Range reads from a content-addressed tree key authenticate every visited
// node and the immediate sibling descriptors used for byte offsets. The full
// backup/commit verifier remains responsible for auditing all off-path Data.
export async function readBlockTree(manifest,load,{start=0,end=manifest.size,signal,expectedKey,metrics}={}){
 if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<start||end>manifest.size)throw fail('INVALID_RANGE');
 const partial=typeof expectedKey==='string'&&expectedKey.startsWith('tree:')&&(start!==0||end!==manifest.size);
 if(partial){
  await checkTreeKey(expectedKey,manifest);
  if(!Number.isSafeInteger(manifest.size)||manifest.size<0||typeof manifest.type!=='string'||(manifest.root===null?manifest.size!==0:manifest.root?.color!=='B'||manifest.root.bytes!==manifest.size))throw fail('INVALID_TREE');
 }else await verifyBlockTree(manifest);
 const parts=[],checked=new Set(),visited=new Set();
 async function shallow(n){
  if(n===null||checked.has(n))return;
  if(!n||!['R','B'].includes(n.color)||!hex(n.hash)||!n.head||!hex(n.head.headHash)||!Number.isSafeInteger(n.bytes)||n.bytes<1||!Number.isSafeInteger(n.length)||n.length<1||!Number.isSafeInteger(n.offset)||n.offset<0||n.left!==null&&!hex(n.left?.hash)||n.right!==null&&!hex(n.right?.hash)||await nodeDigest(n)!==n.hash)throw fail('INVALID_TREE');
  checked.add(n);if(metrics)metrics.nodeReads=(metrics.nodeReads??0)+1;
 }
 async function read(n,base,depth=0){
  if(!n||start===end||base>=end||base+n.bytes<=start)return;
  signal?.throwIfAborted();
  if(partial){
   if(depth>64||visited.has(n))throw fail('INVALID_TREE');visited.add(n);
   await shallow(n);await shallow(n.left);await shallow(n.right);
   const h=n.head;
   if(n.bytes!==size(n.left)+n.length+size(n.right)||red(n)&&(red(n.left)||red(n.right))||h.schemaVersion!==2||!uuid(h.key)||h.valid!==true||h.dirty!==false||typeof h.resume!=='string'||!hex(h.hash)||!Number.isInteger(h.length)||h.length<1||h.length>MAX_BLOCK_BYTES||n.offset+n.length>h.length||await headDigest(h)!==h.headHash)throw fail('HASH_MISMATCH');
  }
  const pos=base+size(n.left);await read(n.left,base,depth+1);
  if(pos<end&&pos+n.length>start){const blob=await load(n.head.key);if(!(blob instanceof Blob))throw fail('MISSING_DATA');if(blob.size!==n.head.length||await sha256(await blob.arrayBuffer())!==n.head.hash)throw fail('HASH_MISMATCH');parts.push(blob.slice(n.offset+Math.max(0,start-pos),n.offset+Math.min(n.length,end-pos)));}
  await read(n.right,pos+n.length,depth+1);
 }
 await read(manifest.root,0);const blob=new Blob(parts,{type:manifest.type});if(blob.size!==end-start)throw fail('INVALID_TREE');return blob;
}

// Tree identifiers authenticate the full manifest, independently of the legacy
// byte-stream digest. A range write therefore never hashes unrelated Data.
export const treeKey=async manifest=>'tree:'+await sha256(JSON.stringify(['cc-tree-v2',manifest.size,manifest.type,manifest.root?.hash??null]));
export async function checkTreeKey(key,manifest){
 if(!manifest||manifest.schemaVersion!==2||typeof key!=='string')throw fail('CORRUPT_BLOB');
 if(key.startsWith('tree:')&&await treeKey(manifest)!==key)throw fail('HASH_MISMATCH');
 return manifest;
}
export async function verifyBlockPayloads(manifest,load,{signal}={}){
 await verifyBlockTree(manifest);const seen=new Set();
 for(const piece of pieces(manifest.root)){signal?.throwIfAborted();const h=piece.head;if(seen.has(h.key))continue;seen.add(h.key);const blob=await load(h.key);if(!(blob instanceof Blob)||blob.size!==h.length||await sha256(await blob.arrayBuffer())!==h.hash)throw fail('HASH_MISMATCH');}
 return true;
}
// Persisted content-addressed node storage helpers (F06).
// Stops dehydrating at already-persisted node hashes so editing 1 byte in a
// 10,000-piece document writes O(log N) node records instead of megabytes.
export const isNodeStub=v=>v?.schemaVersion===2&&v?.storage==='nodes';
export async function dehydrateBlockTree(manifest,hasNode){
 const stub={schemaVersion:2,storage:'nodes',size:manifest.size,type:manifest.type,rootHash:manifest.root?.hash??null};
 const nodes=[],visited=new Set();
 async function walk(n){
  if(!n||visited.has(n.hash))return;
  visited.add(n.hash);
  if(hasNode&&await hasNode(n.hash))return;
  nodes.push([n.hash,{color:n.color,head:n.head,offset:n.offset,length:n.length,bytes:n.bytes,hash:n.hash,leftHash:n.left?.hash??null,rightHash:n.right?.hash??null}]);
  await walk(n.left);await walk(n.right);
 }
 await walk(manifest.root);
 return {stub,nodes};
}
export async function hydrateBlockTree(stub,loadNode,nodeCache=new Map()){
 if(!isNodeStub(stub))return stub;
 async function buildNode(hash,depth=0){
  if(hash===null)return null;
  if(depth>64||!hex(hash))throw fail('INVALID_TREE');
  const cached=nodeCache.get(hash);if(cached)return cached;
  const raw=await loadNode(hash);if(!raw||raw.hash!==hash)throw fail('INVALID_TREE');
  const left=await buildNode(raw.leftHash??null,depth+1),right=await buildNode(raw.rightHash??null,depth+1);
  const h=raw.head;
  const reconstructed={color:raw.color,head:freezeHead(h),offset:raw.offset,length:raw.length,bytes:raw.bytes,hash:raw.hash,left,right};
  if(await nodeDigest(reconstructed)!==hash||await headDigest(h)!==h.headHash)throw fail('INVALID_TREE');
  blackHeights.set(reconstructed,height(left)+(raw.color==='B'?1:0));Object.freeze(reconstructed);
  if(nodeCache.size>=16384)nodeCache.delete(nodeCache.keys().next().value);
  nodeCache.set(hash,reconstructed);
  return reconstructed;
 }
 const root=await buildNode(stub.rootHash??null);
 const manifest={schemaVersion:2,size:stub.size,type:stub.type,root};
 if((root?.bytes??0)!==stub.size||root&&root.color!=='B')throw fail('INVALID_TREE');
 return seal(manifest);
}
export async function readBlockTreeNodes(stub,loadNode,loadBlock,{start=0,end=stub.size,signal,expectedKey,metrics}={}){
 if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<start||end>stub.size)throw fail('INVALID_RANGE');
 if(expectedKey&&expectedKey.startsWith('tree:')){
  const key='tree:'+await sha256(JSON.stringify(['cc-tree-v2',stub.size,stub.type,stub.rootHash??null]));
  if(key!==expectedKey)throw fail('HASH_MISMATCH');
 }
 if(stub.rootHash===null){if(stub.size!==0)throw fail('INVALID_TREE');return new Blob([],{type:stub.type});}
 if(start===end)return new Blob([],{type:stub.type});
 const parts=[],loadedNodes=new Map();
 async function getNode(hash){
  if(hash===null)return null;
  if(loadedNodes.has(hash))return loadedNodes.get(hash);
  if(!hex(hash))throw fail('INVALID_TREE');
  const raw=await loadNode(hash);if(!raw||raw.hash!==hash)throw fail('INVALID_TREE');
  const synthetic={color:raw.color,head:raw.head,offset:raw.offset,length:raw.length,bytes:raw.bytes,left:raw.leftHash?{hash:raw.leftHash}:null,right:raw.rightHash?{hash:raw.rightHash}:null};
  if(await nodeDigest(synthetic)!==hash)throw fail('INVALID_TREE');
  loadedNodes.set(hash,raw);if(metrics)metrics.nodeReads=(metrics.nodeReads??0)+1;
  return raw;
 }
 async function read(hash,base,depth=0){
  if(!hash)return;if(depth>64)throw fail('INVALID_TREE');
  signal?.throwIfAborted();
  const n=await getNode(hash);
  if(depth===0&&(n.color!=='B'||n.bytes!==stub.size))throw fail('INVALID_TREE');
  if(base>=end||base+n.bytes<=start)return;
  const left=await getNode(n.leftHash??null),right=await getNode(n.rightHash??null);
  const leftBytes=left?.bytes??0,rightBytes=right?.bytes??0,pos=base+leftBytes;
  if(n.bytes!==leftBytes+n.length+rightBytes)throw fail('INVALID_TREE');
  if(n.color==='R'&&(left?.color==='R'||right?.color==='R'))throw fail('INVALID_TREE');
  if(n.leftHash)await read(n.leftHash,base,depth+1);
  if(pos<end&&pos+n.length>start){
   const h=n.head;
   if(h.schemaVersion!==2||!uuid(h.key)||h.valid!==true||h.dirty!==false||typeof h.resume!=='string'||!hex(h.hash)||!Number.isInteger(h.length)||h.length<1||h.length>MAX_BLOCK_BYTES||n.offset+n.length>h.length||await headDigest(h)!==h.headHash)throw fail('HASH_MISMATCH');
   const blob=await loadBlock(h.key);if(!(blob instanceof Blob))throw fail('MISSING_DATA');
   if(blob.size!==h.length||await sha256(await blob.arrayBuffer())!==h.hash)throw fail('HASH_MISMATCH');
   parts.push(blob.slice(n.offset+Math.max(0,start-pos),n.offset+Math.min(n.length,end-pos)));
  }
  if(n.rightHash)await read(n.rightHash,pos+n.length,depth+1);
 }
 await read(stub.rootHash??null,0);
 const blob=new Blob(parts,{type:stub.type});if(blob.size!==end-start)throw fail('INVALID_TREE');
 return blob;
}
export async function collectBlockKeysNodes(stub,loadNode,target=new Set()){
 const seen=new Set(),stack=stub.rootHash?[stub.rootHash]:[];
 while(stack.length){
  const hash=stack.pop();if(!hash||seen.has(hash))continue;seen.add(hash);
  const raw=await loadNode(hash);if(!raw||raw.hash!==hash)throw fail('INVALID_TREE');
  target.add(raw.head.key);
  if(raw.leftHash)stack.push(raw.leftHash);
  if(raw.rightHash)stack.push(raw.rightHash);
 }
 return target;
}
