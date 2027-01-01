import {pieces,manifestFromPieces} from './block-tree.mjs';
import {sha256} from './stream.mjs';

// Only newly introduced immutable blocks need physical verification during
// commit. Existing blocks are reference-authenticated and availability is
// rechecked at final publication. Each new key is read at most once here.
export async function verifyNewBlocks(before,after,load){
 const old=new Set([...pieces(before.root)].map(p=>p.head.key)),known=new Set(),failed=[];
 for(const p of pieces(after.root)){
  const h=p.head;if(old.has(h.key)||known.has(h.key))continue;known.add(h.key);
  try{const blob=await load(h.key);if(!(blob instanceof Blob))throw Error('MISSING_DATA');if(blob.size!==h.length||await sha256(await blob.arrayBuffer())!==h.hash)throw Error('HASH_MISMATCH');}
  catch(e){failed.push({key:h.key,hash:h.hash,headHash:h.headHash,code:typeof e.code==='string'?e.code:e.message||e.name});}
 }
 return failed;
}
const located=manifest=>{let at=0;return [...pieces(manifest.root)].map(p=>{const start=at;at+=p.length;return {...p,start,end:at};});};
function slice(rows,from,to){
 if(from===to)return [];
 let lo=0,hi=rows.length;while(lo<hi){const mid=(lo+hi)>>1;if(rows[mid].end<=from)lo=mid+1;else hi=mid;}
 const result=[];for(let i=lo;i<rows.length&&rows[i].start<to;i++){const p=rows[i],start=Math.max(p.start,from),end=Math.min(p.end,to);if(end>start)result.push({head:p.head,offset:p.offset+start-p.start,length:end-start});}
 return result;
}
const signature=rows=>rows.map(p=>[p.head.headHash,p.offset,p.length]);
export async function partialCommitManifest(before,after,failed){
 if(!failed.length||before.type!==after.type)return null;
 const bad=new Set(failed.map(f=>f.key)),a=located(before),b=located(after),unique=new Map(),anchors=[];
 for(const p of a)unique.set(p.head.key,unique.has(p.head.key)?null:p);
 let endA=0;
 // Shared reference spans are exact byte anchors. Only nonoverlapping,
 // monotonically ordered anchors with an unambiguous OLD occurrence delimit
 // independent edit gaps; no guessed positional substitution or content diff.
 for(const p of b){
  const old=unique.get(p.head.key);if(!old||old.head.headHash!==p.head.headHash||p.offset<old.offset||p.offset+p.length>old.offset+old.length||bad.has(p.head.key))continue;
  const start=old.start+p.offset-old.offset;if(start<endA)continue;
  anchors.push({oldStart:start,oldEnd:start+p.length,newStart:p.start,newEnd:p.end,piece:{head:p.head,offset:p.offset,length:p.length}});endA=start+p.length;
 }
 anchors.push({oldStart:before.size,oldEnd:before.size,newStart:after.size,newEnd:after.size,piece:null});
 let oldAt=0,newAt=0,changed=false,covered=new Set();const rows=[];
 for(const anchor of anchors){
  const old=slice(a,oldAt,anchor.oldStart),next=slice(b,newAt,anchor.newStart);
  const invalid=next.filter(p=>bad.has(p.head.key));for(const p of invalid)covered.add(p.head.key);
  if(invalid.length)rows.push(...old);
  else{rows.push(...next);if(JSON.stringify(signature(old))!==JSON.stringify(signature(next)))changed=true;}
  if(anchor.piece)rows.push(anchor.piece);
  oldAt=anchor.oldEnd;newAt=anchor.newEnd;
 }
 if(!changed||covered.size!==bad.size)return null;
 return manifestFromPieces(after.type,rows);
}
