import {pieces} from './block-tree.mjs';
import {storageProtocolConstants} from '../../contracts/public/iam-policy.mjs';

// Logical delta encoding v1: Data intervals counted with multiplicity,
// shallow tree-node descriptors (both directions), immutable persistent Heads
// (both directions). No compression, storage dedup or physical quota enters it.
// Uses largest-first Merkle subtree cancellation so local edits run in O(log N)
// while returning exact byte-identical counts to full-tree comparison.
const enc=new TextEncoder();
const bytes=v=>enc.encode(JSON.stringify(v)).byteLength;
const add=(map,key,value)=>map.has(key)?map.get(key):map.set(key,value).get(key);
const EMPTY={size:0,type:'text/plain',root:null};
export const thresholds=storageProtocolConstants.DELTA_THRESHOLDS;

class NodeHeap{
 constructor(){this.items=[];}
 get size(){return this.items.length;}
 peek(){return this.items[0];}
 static before(a,b){return a.bytes!==b.bytes?a.bytes>b.bytes:a.hash<b.hash;}
 push(n){
  if(!n)return;const a=this.items;let i=a.length;a.push(n);
  while(i>0){const p=(i-1)>>1;if(!NodeHeap.before(a[i],a[p]))break;[a[i],a[p]]=[a[p],a[i]];i=p;}
 }
 pop(){
  const a=this.items;if(!a.length)return null;const top=a[0],last=a.pop();
  if(a.length){a[0]=last;let i=0;for(;;){let best=i,l=i*2+1,r=l+1;if(l<a.length&&NodeHeap.before(a[l],a[best]))best=l;if(r<a.length&&NodeHeap.before(a[r],a[best]))best=r;if(best===i)break;[a[i],a[best]]=[a[best],a[i]];i=best;}}
  return top;
 }
}
function popAtBytes(heap,targetBytes){
 const out=new Map();
 while(heap.size&&heap.peek().bytes===targetBytes){
  const n=heap.pop(),entry=out.get(n.hash);
  if(entry)entry.count++;else out.set(n.hash,{node:n,count:1});
 }
 return out;
}
function recordNode(n,count,ranges,heads,nodes){
 const h=n.head,points=add(ranges,h.key+':'+h.hash,new Map());
 points.set(n.offset,(points.get(n.offset)??0)+count);
 const end=n.offset+n.length;
 points.set(end,(points.get(end)??0)-count);
 heads.set(h.headHash,h);
 if(!nodes.has(n.hash))nodes.set(n.hash,[n.hash,n.color,h.headHash,n.offset,n.length,n.bytes,n.left?.hash??null,n.right?.hash??null]);
}
function intervalDelta(before,after){
 let forward=0,reverse=0;
 for(const key of new Set([...before.keys(),...after.keys()])){
  const a=before.get(key)??new Map(),b=after.get(key)??new Map();
  let n=0,last=0;
  for(const x of [...new Set([...a.keys(),...b.keys()])].sort((x,y)=>x-y)){
   if(n>0)forward+=n*(x-last);else reverse-=n*(x-last);n+=(b.get(x)??0)-(a.get(x)??0);last=x;
  }
 }
 return {forward,reverse};
}
export function measureDelta(before=EMPTY,after=EMPTY){
 if(before.root?.hash===after.root?.hash&&before.type===after.type&&before.size===after.size)return {forward:0,reverse:0,tree:0,head:0,total:0};
 const heapA=new NodeHeap(),heapB=new NodeHeap();
 heapA.push(before.root);heapB.push(after.root);
 const rangesA=new Map(),rangesB=new Map(),headsA=new Map(),headsB=new Map(),nodesA=new Map(),nodesB=new Map();
 while(heapA.size||heapB.size){
  const maxBytes=Math.max(heapA.peek()?.bytes??-1,heapB.peek()?.bytes??-1);
  const groupA=popAtBytes(heapA,maxBytes),groupB=popAtBytes(heapB,maxBytes);
  for(const [hash,ea] of groupA){
   const eb=groupB.get(hash);
   if(eb){
    const match=Math.min(ea.count,eb.count);
    ea.count-=match;eb.count-=match;
    if(eb.count===0)groupB.delete(hash);
   }
   if(ea.count>0){
    recordNode(ea.node,ea.count,rangesA,headsA,nodesA);
    for(let i=0;i<ea.count;i++){heapA.push(ea.node.left);heapA.push(ea.node.right);}
   }
  }
  for(const eb of groupB.values()){
   recordNode(eb.node,eb.count,rangesB,headsB,nodesB);
   for(let i=0;i<eb.count;i++){heapB.push(eb.node.left);heapB.push(eb.node.right);}
  }
 }
 const {forward,reverse}=intervalDelta(rangesA,rangesB);
 let tree=bytes([before.type,before.size,before.root?.hash??null,after.type,after.size,after.root?.hash??null]);
 for(const [hash,v] of nodesA)if(!nodesB.has(hash))tree+=bytes(v);
 for(const [hash,v] of nodesB)if(!nodesA.has(hash))tree+=bytes(v);
 let head=0;
 for(const [hash,v] of headsA)if(!headsB.has(hash))head+=bytes(v);
 for(const [hash,v] of headsB)if(!headsA.has(hash))head+=bytes(v);
 return {forward,reverse,tree,head,total:forward+reverse+tree+head};
}
export function measureDeltaBruteForce(before=EMPTY,after=EMPTY){
 if(before.root?.hash===after.root?.hash&&before.type===after.type&&before.size===after.size)return {forward:0,reverse:0,tree:0,head:0,total:0};
 const describe=t=>{const ranges=new Map(),heads=new Map(),nodes=new Map();for(const p of pieces(t.root)){const h=p.head,points=add(ranges,h.key+':'+h.hash,new Map());points.set(p.offset,(points.get(p.offset)??0)+1);points.set(p.offset+p.length,(points.get(p.offset+p.length)??0)-1);heads.set(h.headHash,h);nodes.set(p.hash,[p.hash,p.color,h.headHash,p.offset,p.length,p.bytes,p.left?.hash??null,p.right?.hash??null]);}return {ranges,heads,nodes};};
 const a=describe(before),b=describe(after),{forward,reverse}=intervalDelta(a.ranges,b.ranges);
 const desc=(x,y)=>{let count=0;for(const [k,v] of x)if(!y.has(k))count+=bytes(v);for(const [k,v] of y)if(!x.has(k))count+=bytes(v);return count;};
 const tree=desc(a.nodes,b.nodes)+bytes([before.type,before.size,before.root?.hash??null,after.type,after.size,after.root?.hash??null]),head=desc(a.heads,b.heads);
 return {forward,reverse,tree,head,total:forward+reverse+tree+head};
}
export function addCounter(value,amount){
 if(!Number.isSafeInteger(amount)||amount<0)throw Error('INVALID_DELTA');
 return (BigInt(value??'0')+BigInt(amount)).toString();
}
export const reached=(counter,baseline,threshold)=>BigInt(counter??'0')-BigInt(baseline??'0')>=BigInt(threshold);
export function backupDue(meter={}){
 const value=meter.committed??'0';
 return reached(value,meter.fullBaseline,thresholds.full)?'FULL':reached(value,meter.diffBaseline,thresholds.diff)?'DIFF':null;
}
