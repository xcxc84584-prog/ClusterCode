import {pieces} from './block-tree.mjs';

// Logical delta encoding v1: Data intervals counted with multiplicity,
// shallow tree-node descriptors (both directions), immutable persistent Heads
// (both directions). No compression, storage dedup or physical quota enters it.
const enc=new TextEncoder();
const bytes=v=>enc.encode(JSON.stringify(v)).byteLength;
const add=(map,key,value)=>map.has(key)?map.get(key):map.set(key,value).get(key);
const EMPTY={size:0,type:'text/plain',root:null};
export const thresholds=Object.freeze({pending:1_000_000,snapshot:256_000_000,diff:128_000_000,full:512_000_000});
function describe(tree){
 const ranges=new Map(),heads=new Map(),nodes=new Map();
 for(const p of pieces(tree.root)){
  const h=p.head,points=add(ranges,h.key+':'+h.hash,new Map());
  points.set(p.offset,(points.get(p.offset)??0)+1);const end=p.offset+p.length;points.set(end,(points.get(end)??0)-1);
  heads.set(h.headHash,h);
  nodes.set(p.hash,[p.hash,p.color,h.headHash,p.offset,p.length,p.bytes,p.left?.hash??null,p.right?.hash??null]);
 }
 return {ranges,heads,nodes};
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
function descriptors(a,b){let count=0;for(const [key,v] of a)if(!b.has(key))count+=bytes(v);for(const [key,v] of b)if(!a.has(key))count+=bytes(v);return count;}
export function measureDelta(before=EMPTY,after=EMPTY){
 if(before.root?.hash===after.root?.hash&&before.type===after.type&&before.size===after.size)return {forward:0,reverse:0,tree:0,head:0,total:0};
 const a=describe(before),b=describe(after),{forward,reverse}=intervalDelta(a.ranges,b.ranges);
 const tree=descriptors(a.nodes,b.nodes)+bytes([before.type,before.size,before.root?.hash??null,after.type,after.size,after.root?.hash??null]),head=descriptors(a.heads,b.heads);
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
