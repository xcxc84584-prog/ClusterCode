import {blobRefs,reconstruct,treeHash,verifyRevision,revision,difference} from './version.mjs';
import {sha256,blobDigest} from './stream.mjs';
import {pieces,verifyBlockTree,checkTreeKey,readBlockTree,prepareBlockTree,localPath} from './block-tree.mjs';
const fail=code=>Object.assign(Error(code),{code});
const req=r=>new Promise((resolve,reject)=>{r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
const digest=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const safePath=x=>{if(typeof x!=='string'||!x||x.length>2048||x.endsWith('/'))return false;try{return localPath('cluster/local/'+x)==='cluster/local/'+x;}catch{return false;}};
// Capture all effective projections and the original immutable global chain;
// historical managed projections are necessary to authenticate old node hashes.
// No Data payload is loaded inside the short IndexedDB capture transaction.
export async function captureLegacy(s,meta,pins,{latestOnly=false,time}={}){
 const os=s('objects'),[paths,hashes,versions]=await Promise.all([req(os.getAllKeys()),req(os.getAll()),latestOnly?Promise.resolve([]):req(s('versions').getAll())]);
 const refs=paths.map((path,i)=>[path,hashes[i]]),managed=[...new Set([...(meta.managedPaths??[]),...await req(s('managedFiles').getAllKeys())])],owned=new Set(managed);
 const legacyPins=new Set(refs.filter(([key])=>!owned.has(key)).map(([,hash])=>hash));
 if(latestOnly){for(const hash of legacyPins)pins.add(hash);return {refs,managed,time,pins:[...legacyPins],latestOnly:true};}
 for(const v of versions)for(const c of v.changes){if(owned.has(c.key))continue;if(c.before)legacyPins.add(c.before);if(c.after)legacyPins.add(c.after);}
 const snapshot=meta.full?(Array.isArray(meta.full.refs)?meta.full:await req(s('metadata').get('full'))):null;
 for(const [key,hash] of snapshot?.refs??[])if(!owned.has(key))legacyPins.add(hash);
 for(const hash of legacyPins)pins.add(hash);
 return {refs,managed,head:meta.head,main:meta.main,branches:meta.branches,full:meta.full?{hash:meta.full.hash,treeHash:meta.full.treeHash}:null,snapshot,versions,pins:[...legacyPins]};
}
export function legacyBlocks(legacy){
 const rows=new Map();for(const {manifest} of legacy?.blobs??[])for(const p of pieces(manifest.root)){const h=p.head,old=rows.get(h.key);if(old&&(old.hash!==h.hash||old.size!==h.length))throw fail('CORRUPT_BLOCK_REFERENCE');rows.set(h.key,{key:h.key,hash:h.hash,size:h.length});}
 return [...rows.values()].sort((a,b)=>a.key.localeCompare(b.key));
}
export async function prepareLegacyBackup(it,capture,baseLegacy){
 const {pins,latestOnly,time,...legacy}=capture,refs=new Set(),values=[],blobs=[],localData=new Map(),prior=new Map((baseLegacy?.blobs??[]).map(b=>[b.key,b.manifest]));
 for(const value of pins){const data=await it.get('values',value);if(!data||await sha256(JSON.stringify(data))!==value)throw fail('CORRUPT_VALUE');blobRefs(data,refs);values.push({value,data});}
 for(const key of refs){let manifest;try{manifest=await it.ensureRecordTree('blobs',key);}catch(e){
   if(!['WRITE_EXCEEDS_CACHE_CAPACITY','INSUFFICIENT_CACHE_DATA','MOUNT_REQUIRED','QuotaExceededError'].includes(e.code??(e.name==='QuotaExceededError'?e.name:e.message)))throw e;
   const raw=await it.get('blobs',key);if(!(raw instanceof Blob)||await blobDigest(raw)!==key)throw fail('HASH_MISMATCH');
   // Independent physical backup still works if a legacy immutable Blob is
   // larger than the configured split-block cache. Prefer a prior backup's
   // exact same digest tree (Diff dedup); otherwise create temporary slices.
   manifest=prior.get(key);if(manifest){let offset=0;for(const p of pieces(manifest.root)){if(p.offset!==0||p.length!==p.head.length)throw fail('INVALID_TREE');localData.set(p.head.key,raw.slice(offset,offset+p.length));offset+=p.length;}}
   else{const tree=await prepareBlockTree(raw);manifest=tree.manifest;for(const [k,b] of tree.blocks)localData.set(k,b);}
  }blobs.push({key,manifest});}
 if(latestOnly){const rows=new Map(legacy.refs),checkpoint=rows.size?await revision(null,difference(new Map(),rows),{time}):null;
  Object.assign(legacy,{head:checkpoint?.hash??null,main:'main',branches:{main:{head:checkpoint?.hash??null,state:'MAIN'}},full:null,snapshot:null,versions:checkpoint?[checkpoint]:[]});}
 const result={...legacy,values,blobs};await validateLegacyBackup(result);return {legacy:result,blocks:legacyBlocks(result),localData};
}
// Authenticate both the global DAG and its referenced immutable payloads. The
// physical Data are checked separately by backup verification/read callbacks.
export async function validateLegacyBackup(legacy){
 if(!legacy||!Array.isArray(legacy.refs)||!Array.isArray(legacy.versions)||!Array.isArray(legacy.values)||!Array.isArray(legacy.blobs)||!Array.isArray(legacy.managed)||!legacy.branches||typeof legacy.main!=='string')throw fail('CORRUPT_LEGACY_BACKUP');
 const values=new Map(),blobs=new Map(),nodes=new Map(),refs=new Map(),required=new Set(),owned=new Set(legacy.managed);
 for(const {value,data} of legacy.values){if(!digest(value)||values.has(value)||await sha256(JSON.stringify(data))!==value)throw fail('CORRUPT_VALUE');values.set(value,data);blobRefs(data,required);}
 for(const {key,manifest} of legacy.blobs){if(blobs.has(key)||!digest(key)&&!key?.startsWith('tree:'))throw fail('CORRUPT_BLOB');await checkTreeKey(key,manifest);await verifyBlockTree(manifest);blobs.set(key,manifest);}
 if(required.size!==blobs.size||[...required].some(k=>!blobs.has(k)))throw fail('CORRUPT_BLOB');
 for(const [key,value] of legacy.refs){if(!safePath(key)||refs.has(key)||!digest(value)||!owned.has(key)&&!values.has(value))throw fail('CORRUPT_LEGACY_BACKUP');refs.set(key,value);}
 for(const key of legacy.managed)if(!safePath(key)||!key.startsWith('documents/'))throw fail('CORRUPT_LEGACY_BACKUP');
 for(const v of legacy.versions){if(!digest(v?.hash)||nodes.has(v.hash)||!await verifyRevision(v)||v.changes.some(c=>!safePath(c.key)||c.before!==null&&(!digest(c.before)||!owned.has(c.key)&&!values.has(c.before))||c.after!==null&&(!digest(c.after)||!owned.has(c.key)&&!values.has(c.after))))throw fail('CORRUPT_VERSION');nodes.set(v.hash,v);}
 const load=k=>nodes.get(k);
 if(!Object.hasOwn(legacy.branches,legacy.main)||legacy.branches[legacy.main].head!==legacy.head||legacy.branches[legacy.main].state!=='MAIN')throw fail('CORRUPT_CHAIN');
 if((await reconstruct(refs,legacy.head,null,load)).size)throw fail('CORRUPT_CHAIN');
 for(const b of Object.values(legacy.branches)){if(!['MAIN','ACTIVE','ARCHIVED'].includes(b.state)||b.head!==null&&!nodes.has(b.head))throw fail('CORRUPT_CHAIN');await reconstruct(refs,legacy.head,b.head,load);}
 // All imported retained nodes must anchor at genesis (including otherwise
 // orphaned historical tips); never leave a cyclic or dangling version graph.
 const checked=new Set([null]);for(const key of nodes.keys()){const visiting=new Set();let k=key;while(!checked.has(k)){if(visiting.has(k)||!nodes.has(k))throw fail('CORRUPT_CHAIN');visiting.add(k);k=nodes.get(k).parent;}for(const h of visiting)checked.add(h);}
 if(legacy.full){const s=legacy.snapshot;if(!s||s.hash!==legacy.full.hash||s.treeHash!==legacy.full.treeHash||await treeHash(new Map(s.refs))!==s.treeHash||await treeHash(await reconstruct(refs,legacy.head,s.hash,load))!==s.treeHash)throw fail('CORRUPT_SNAPSHOT');}
 return legacyBlocks(legacy);
}
export async function verifyLegacyBlobIds(legacy,load){
 for(const {key,manifest} of legacy?.blobs??[]){if(key.startsWith('tree:'))continue;const heads=new Map([...pieces(manifest.root)].map(p=>[p.head.key,p.head]));const blob=await readBlockTree(manifest,k=>{const h=heads.get(k);return load({key:k,hash:h.hash,size:h.length});});if(await blobDigest(blob)!==key)throw fail('HASH_MISMATCH');}
}
// Restore only non-managed projection rows using the existing global branch/CAS
// semantics. Retain both this device's immutable history and imported history.
// The caller restores managed files independently using member identities.
export async function restoreLegacyBackup(it,legacy,{readBlock,backupId,restoreTask,signal,expectedSignature,lazyBackup}={}){
 await validateLegacyBackup(legacy);const values=[],trees=[];
 for(const {value,data} of legacy.values){signal?.throwIfAborted();const existing=await it.get('values',value);if(existing===undefined)values.push([value,data]);else if(await sha256(JSON.stringify(existing))!==value)throw fail('CORRUPT_VALUE');}
 const cached=new Map();
 for(const {key,manifest} of legacy.blobs){signal?.throwIfAborted();
  if(lazyBackup){trees.push({key,manifest,blocks:[],lazyBackup});continue;}
  if(await it.has('blobs',key)){try{await it.ensureRecordTree('blobs',key);await it.verifyBlob(key,{deep:true,signal});if(!key.startsWith('tree:')&&await blobDigest(await it.get('blobs',key),{signal})!==key)throw fail('HASH_MISMATCH');continue;}catch(e){signal?.throwIfAborted();}}
  const blocks=[],seen=new Set();for(const p of pieces(manifest.root)){const h=p.head;if(seen.has(h.key))continue;seen.add(h.key);let data=cached.get(h.key);if(!data){data=await readBlock({key:h.key,hash:h.hash,size:h.length});if(!(data instanceof Blob)||data.size!==h.length||await sha256(await data.arrayBuffer())!==h.hash)throw fail('HASH_MISMATCH');cached.set(h.key,data);}blocks.push([h.key,data]);}
  // Old blob IDs are the original content digest, not tree identifiers.
  if(!key.startsWith('tree:')&&await blobDigest(await readBlockTree(manifest,k=>cached.get(k),{signal}),{signal})!==key)throw fail('HASH_MISMATCH');
  trees.push({key,manifest,blocks});
 }
 for(let i=0;i<8;i++){
  signal?.throwIfAborted();const {meta,refs}=await it.state(),localManaged=new Set([...(meta.managedPaths??[]),...await it.keys('managedFiles')]),managed=new Set([...legacy.managed,...localManaged]),target=new Map(refs);
  if(expectedSignature!==undefined&&expectedSignature!==await sha256(JSON.stringify([...refs].filter(([k])=>!localManaged.has(k)).sort(([a],[b])=>a.localeCompare(b)))))throw fail('STALE_RESTORE_PLAN');
  for(const key of target.keys())if(!managed.has(key))target.delete(key);
  for(const [key,value] of legacy.refs)if(!managed.has(key))target.set(key,value);
  const changes=difference(refs,target),next=structuredClone(meta),versions=[];next.managedPaths=[...managed];
  // Keep imported historical HEADs as active, selectable aliases. Immutable
  // version hash identities and their parent pointers are never rewritten.
  const heads=new Set(Object.values(next.branches).map(b=>b.head));
  function pin(head){let id='import-'+head;while(Object.hasOwn(next.branches,id))id='import-'+crypto.randomUUID();next.branches[id]={head,state:'ACTIVE'};heads.add(head);}
  for(const b of Object.values(legacy.branches))if(b.head!==null&&!heads.has(b.head)){pin(b.head);}
  // Historical nodes that are not reachable from any branch must also stay
  // pinned by an imported tip so normal GC cannot silently delete them.
  const parents=new Set(legacy.versions.map(v=>v.parent));for(const v of legacy.versions)if(!parents.has(v.hash)&&!heads.has(v.hash)){pin(v.hash);}
  for(const v of legacy.versions)if(!await it.has('versions',v.hash))versions.push(v);else if(!await verifyRevision(await it.get('versions',v.hash)))throw fail('CORRUPT_VERSION');
  if(changes.length){const node=await revision(meta.head,changes,{branch:meta.main});versions.push(node);next.head=node.hash;next.branches[next.main].head=node.hash;next.depth++;}
  try{await it.apply(meta.generation,{meta:next,changes:changes.map(c=>[c.key,c.after]),values,versions,importTrees:trees,legacyDelta:lazyBackup?[]:changes,restoreTask});return {backup:backupId,changed:changes.length,head:next.head};}
  catch(e){if(e.code!=='REVISION_CONFLICT'||i===7)throw e;}
 }
}
