import {sha256} from './stream.mjs';

// Immutable, ordered Piece Tree for persisted byte ranges. New content uses
// decimal byte limits; legacy Blob IDs remain valid for existing revisions.
export const TEXT_BLOCK_BYTES=512_000,MAX_BLOCK_BYTES=1_000_000;
const fail=code=>Object.assign(Error(code),{code});
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const uuid=x=>typeof x==='string'&&/^[a-f0-9-]{36}$/.test(x);
const headBody=h=>[h.schemaVersion,h.key,h.hash,h.valid,h.dirty,h.resume,h.parserIndex,h.extension,h.length];
const headDigest=h=>sha256(JSON.stringify(headBody(h)));
const nodeDigest=n=>sha256(JSON.stringify([n.color,n.head.headHash,n.offset,n.length,n.bytes,n.left?.hash??null,n.right?.hash??null]));
const size=n=>n?.bytes??0;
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
async function build(rows){
 const red=redLevel(rows.length);
 async function at(lo,hi,depth){if(lo>hi)return null;const mid=lo+Math.floor((hi-lo)/2),head=rows[mid].head,left=await at(lo,mid-1,depth+1),right=await at(mid+1,hi,depth+1),row=rows[mid],offset=row.offset??0,length=row.length??head.length,n={color:depth===red?'R':'B',head,offset,length,left,right,bytes:size(left)+length+size(right)};n.hash=await nodeDigest(n);return n;}
 return at(0,rows.length-1,0);
}
export async function prepareBlockTree(blob,{signal}={}){
 if(!(blob instanceof Blob))throw fail('INVALID_VALUE');
 const rows=await cut(blob,signal),root=await build(rows);
 return {manifest:{schemaVersion:2,size:blob.size,type:blob.type,root},blocks:rows.map(({head,data})=>[head.key,data])};
}
export function* pieces(root){if(!root)return;yield* pieces(root.left);yield root;yield* pieces(root.right);}
export async function verifyBlockTree(manifest){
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
 return true;
}
// Byte splice with immutable fixed Block references. Unaffected Data remains
// shared; only inserted Data is cut and written. This checkpoint bulk-rebuilds
// metadata balance (O(piece count)), not a whole-file Data reconstruction.
export async function spliceBlockTree(manifest,start,end,insert,{signal}={}){
 if(!(insert instanceof Blob)||!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<start||end>manifest.size)throw fail('INVALID_RANGE');
 await verifyBlockTree(manifest);const before=[],after=[];let at=0;
 for(const piece of pieces(manifest.root)){
  signal?.throwIfAborted();const stop=at+piece.length;
  if(at<start){const length=Math.min(stop,start)-at;if(length>0)before.push({head:piece.head,offset:piece.offset,length});}
  if(stop>end){const skip=Math.max(0,end-at);after.push({head:piece.head,offset:piece.offset+skip,length:piece.length-skip});}
  at=stop;
 }
 const added=await cut(insert,signal),root=await build([...before,...added,...after]);
 const result={schemaVersion:2,type:manifest.type,size:manifest.size-(end-start)+insert.size,root};
 await verifyBlockTree(result);return {manifest:result,blocks:added.map(({head,data})=>[head.key,data])};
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
export async function readBlockTree(manifest,load,{start=0,end=manifest.size,signal}={}){
 if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<start||end>manifest.size)throw fail('INVALID_RANGE');
 // Metadata integrity checked before the first physical read. Read only
 // intersecting Data blocks; no full-file ArrayBuffer or text conversion.
 await verifyBlockTree(manifest);const parts=[];
 async function read(n,base){if(!n||base>=end||base+n.bytes<=start)return;signal?.throwIfAborted();const pos=base+size(n.left);await read(n.left,base);if(pos<end&&pos+n.length>start){const blob=await load(n.head.key);if(!(blob instanceof Blob))throw fail('MISSING_DATA');if(blob.size!==n.head.length||await sha256(await blob.arrayBuffer())!==n.head.hash)throw fail('HASH_MISMATCH');parts.push(blob.slice(n.offset+Math.max(0,start-pos),n.offset+Math.min(n.length,end-pos)));}await read(n.right,pos+n.length);}
 await read(manifest.root,0);return new Blob(parts,{type:manifest.type});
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
