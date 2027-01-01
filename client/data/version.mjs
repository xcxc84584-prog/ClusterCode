import {sha256,blobDigest} from './stream.mjs';
const ordered=map=>[...map].sort(([a],[b])=>a<b?-1:a>b?1:0);
const bad=code=>Object.assign(Error(code),{code});
// Reject unsupported structured-clone types before staging; never silently flatten them.
export function validateValue(value){
 const path=new WeakSet();let nodes=0;
 function visit(v,depth){
  if(++nodes>100000||depth>64)throw bad('VALUE_LIMIT');
  if(v===null||v===undefined||typeof v==='string'||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v)||v instanceof Blob)return;
  if(typeof v!=='object'||path.has(v))throw bad('INVALID_VALUE');
  const array=Array.isArray(v),proto=Object.getPrototypeOf(v);
  if(!array&&proto!==Object.prototype&&proto!==null)throw bad('INVALID_VALUE');
  path.add(v);
  const keys=Reflect.ownKeys(v).filter(k=>!array||k!=='length');
  if(array&&keys.length!==v.length)throw bad('INVALID_VALUE');
  for(const key of keys){
   const d=Object.getOwnPropertyDescriptor(v,key);
   if(typeof key!=='string'||!d.enumerable||!Object.hasOwn(d,'value')||array&&(!/^(0|[1-9][0-9]*)$/.test(key)||Number(key)>=v.length))throw bad('INVALID_VALUE');
   visit(d.value,depth+1);
  }
  path.delete(v);
 }
 visit(value,0);
}
// Explicit tagged encoding avoids ambiguous user object keys, preserves Blob/File.
export async function prepareValue(value,{signal}={}){
 validateValue(value);
 const blobs=new Map();
 async function walk(v){
  signal?.throwIfAborted();
  if(v instanceof Blob){const hash=await blobDigest(v,{signal});blobs.set(hash,v);return ['blob',hash,v.type,typeof v.name==='string'?v.name:null,v.lastModified??null];}
  if(v===undefined)return ['undefined'];if(Object.is(v,-0))return ['negative-zero'];
  if(v===null||['string','boolean','number'].includes(typeof v)){if(typeof v==='number'&&!Number.isFinite(v))throw bad('INVALID_VALUE');return ['scalar',v];}
  if(Array.isArray(v)){const result=[];for(const item of v)result.push(await walk(item));return ['array',result];}
  if(typeof v==='object'){const fields=[];for(const k of Object.keys(v).sort())fields.push([k,await walk(v[k])]);return ['object',fields];}
  throw bad('INVALID_VALUE');
 }
 const data=await walk(value),json=JSON.stringify(data),hash=await sha256(json);
 return {hash,data,blobs,size:new TextEncoder().encode(json).length+Array.from(blobs.values()).reduce((n,b)=>n+b.size,0)};
}
export async function decodeValue(data,readBlob,{verify=false,signal}={}){
 signal?.throwIfAborted();
 const [tag,v,type,name,modified]=data;
 if(tag==='undefined')return undefined;if(tag==='negative-zero')return -0;if(tag==='scalar')return v;
 if(tag==='array'){const result=[];for(const x of v)result.push(await decodeValue(x,readBlob,{verify,signal}));return result;}
 if(tag==='object'){const result=[];for(const [k,x] of v)result.push([k,await decodeValue(x,readBlob,{verify,signal})]);return Object.fromEntries(result);}
 if(tag==='tree-blob'){const blob=await readBlob(v);if(!(blob instanceof Blob)||blob.size!==name||blob.type!==type||!v.startsWith('tree:'))throw bad('CORRUPT_BLOB');return blob;}
 if(tag==='blob'){const blob=await readBlob(v);if(!(blob instanceof Blob)||verify&&await blobDigest(blob,{signal})!==v)throw bad('CORRUPT_BLOB');return name===null?blob.slice(0,blob.size,type):new File([blob],name,{type,lastModified:modified});}
 throw bad('CORRUPT_VALUE');
}
export function blobRefs(data,out=new Set()){const [tag,v]=data;if(tag==='blob'||tag==='tree-blob')out.add(v);else if(tag==='object')for(const [,x] of v)blobRefs(x,out);else if(tag==='array')for(const x of v)blobRefs(x,out);return out;}
export function difference(before,after){const result=[];for(const key of new Set([...before.keys(),...after.keys()])){const a=before.get(key)??null,b=after.get(key)??null;if(a!==b)result.push({key,before:a,after:b});}return result.sort((a,b)=>a.key<b.key?-1:a.key>b.key?1:0);}
export async function revision(parent,changes,{time=Date.now(),nonce=crypto.randomUUID(),branch='main'}={}){
 const body={parent,time,nonce,branch,changes};return {...body,hash:await sha256(JSON.stringify(body))};
}
export async function verifyRevision(node){if(!node)return false;const {hash,parent,time,nonce,branch,changes}=node;return hash===await sha256(JSON.stringify({parent,time,nonce,branch,changes}));}
export const treeHash=refs=>sha256(JSON.stringify(ordered(refs)));
export function applyChanges(refs,changes,reverse=false){for(const c of changes){const expect=reverse?c.after:c.before,next=reverse?c.before:c.after;if((refs.get(c.key)??null)!==expect)throw bad('CORRUPT_CHAIN');next===null?refs.delete(c.key):refs.set(c.key,next);}return refs;}
// Rebuild from any currently materialized head, using reversible record-level deltas.
export async function reconstruct(refs,current,target,load,{signal}={}){
 signal?.throwIfAborted();const result=new Map(refs);if(current===target)return result;
 const sides=[{at:current,seen:new Map([[current,0]]),nodes:[]},{at:target,seen:new Map([[target,0]]),nodes:[]}];
 let common;
 while(common===undefined){
  for(let i=0;i<2;i++){
   signal?.throwIfAborted();const side=sides[i],other=sides[1-i];
   if(other.seen.has(side.at)){common=side.at;break;}
   if(side.at===null)continue;
   const node=await load(side.at);if(!node)throw bad(i?'VERSION_NOT_FOUND':'CORRUPT_VERSION');
   if(node.hash!==side.at||!await verifyRevision(node))throw bad('CORRUPT_VERSION');
   side.nodes.push(node);side.at=node.parent;if(side.seen.has(side.at))throw bad('CORRUPT_CHAIN');
   side.seen.set(side.at,side.nodes.length);
   if(other.seen.has(side.at)){common=side.at;break;}
  }
 }
 for(let i=0;i<sides[0].seen.get(common);i++){signal?.throwIfAborted();applyChanges(result,sides[0].nodes[i].changes,true);}
 for(let i=sides[1].seen.get(common)-1;i>=0;i--){signal?.throwIfAborted();applyChanges(result,sides[1].nodes[i].changes);}
 return result;
}
export function fileChanges(node){return node.changes.map(({key,before,after})=>({path:key,kind:before===null?'A':after===null?'D':'M',before,after}));}
