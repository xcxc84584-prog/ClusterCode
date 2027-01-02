import {sha256,blobDigest} from './stream.mjs';
import {prepareBlockTree,readBlockTree,readBlockTreeNodes,dehydrateBlockTree,hydrateBlockTree,collectBlockKeysNodes,isNodeStub,pieces,verifyBlockTree,patchBlockTree,checkTreeKey,treeKey,verifyBlockPayloads} from './block-tree.mjs';
import {captureLegacy} from './legacy-capture.mjs';
import {measureDelta,addCounter} from './delta-meter.mjs';
// One private browser database per verified application principal. No network.
const stores=['objects','values','blobs','versions','metadata','blockData','managedFiles','memberVersions','memberWork','blockMeta','backups','treeNodes'];
const request=r=>new Promise((resolve,reject)=>{r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
const completed=tx=>new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error??Error('Transaction aborted'));tx.onerror=()=>{};});
const snapshotDescriptor=s=>({hash:s.hash,treeHash:s.treeHash,files:s.refs.length,size:new TextEncoder().encode(JSON.stringify(s)).length});
const fail=code=>Object.assign(Error(code),{code});
const physicalLocations=row=>[row?.location,...row?.alternateLocations??[]].filter(Boolean);
const withoutBinding=({binding,...location})=>location;
const alternates=(row,primary)=>[...new Map(physicalLocations(row).filter(x=>x.mountId!==primary?.mountId).map(x=>[x.mountId,withoutBinding(x)])).values()];
const withResidentAt=row=>{const next={...row};if(next.kind==='data'&&!next.location)next.residentAt=next.at??0;else delete next.residentAt;return next;};
const backupMeter=(records,mountId,committed)=>{const valid=records.filter(b=>b.status==='VALID'&&(mountId===undefined||b.mountId===mountId));const full=valid.filter(b=>b.kind==='FULL').sort((a,b)=>b.time-a.time||b.id.localeCompare(a.id))[0],diff=valid.filter(b=>b.kind==='DIFF'&&b.base===full?.id).sort((a,b)=>b.time-a.time||b.id.localeCompare(a.id))[0];const within=x=>BigInt(x??'0')<=BigInt(committed??'0')?x??'0':'0';return {committed:committed??'0',fullBaseline:within(full?.counter),diffBaseline:within(diff?.counter??full?.counter),fullId:full?.id??null};};
// The same immutable block may be retried on bounded transient failures.
export async function retryBlockIO(run,{signal,attempts=3}={}){
 for(let i=0;;i++){signal?.throwIfAborted();try{return await run();}catch(e){if(i+1>=attempts||!['NotReadableError','UnknownError','TimeoutError','AbortError','NetworkError','InvalidStateError'].includes(typeof e.code==='string'?e.code:e.name))throw e;await new Promise(resolve=>setTimeout(resolve,20*(2**i)));}}
}
const initial=()=>({generation:0,head:null,main:'main',branches:{main:{head:null,state:'MAIN'}},full:null,depth:0});
export function openIndexTrans(scope,{indexedDB=globalThis.indexedDB}={}){
 if(typeof scope!=='string'||!scope||scope.length>256||!indexedDB)throw Error('Local persistence unavailable');
 const opening=indexedDB.open('cluster-code.local.v1.'+encodeURIComponent(scope),5);
 opening.onupgradeneeded=event=>{
  const db=opening.result,tx=opening.transaction;
  for(const name of stores)if(!db.objectStoreNames.contains(name)){
   const store=db.createObjectStore(name);
   if(name==='versions')store.createIndex('time','time');
   if(name==='blockMeta')store.createIndex('residentAt','residentAt',{unique:false});
   if(name==='backups')store.createIndex('byBlockKey','localBlockKeys',{multiEntry:true});
  }
  if(event.oldVersion===0)tx.objectStore('metadata').put(true,'legacy-record-migration');
  // V3 Data had no access ledger. Unknown historical access time is zero;
  // identity is inherited from immutable Heads, not an invented payload.
  if(event.oldVersion<4){
   const ledger=tx.objectStore('blockMeta');
   for(const name of ['values','blobs']){const cursor=tx.objectStore(name).openCursor();cursor.onsuccess=()=>{const row=cursor.result;if(!row)return;
    if(row.value?.schemaVersion===2&&!isNodeStub(row.value))for(const p of pieces(row.value.root)){const h=p.head;ledger.put(withResidentAt({key:h.key,hash:h.hash,size:h.length,kind:name==='blobs'?'data':'metadata',at:0,hits:0,location:null}),h.key);}row.continue();};}
  }
  if(event.oldVersion<5){
   const metaStore=tx.objectStore('blockMeta');
   if(!metaStore.indexNames.contains('residentAt'))metaStore.createIndex('residentAt','residentAt',{unique:false});
   const mc=metaStore.openCursor();
   mc.onsuccess=()=>{const c=mc.result;if(!c)return;c.update(withResidentAt(c.value));c.continue();};
   const bkStore=tx.objectStore('backups');
   if(!bkStore.indexNames.contains('byBlockKey'))bkStore.createIndex('byBlockKey','localBlockKeys',{multiEntry:true});
   const bc=bkStore.openCursor();
   bc.onsuccess=()=>{const c=bc.result;if(!c)return;const row=c.value;if(!Array.isArray(row?.localBlockKeys)){if(Array.isArray(row?.localBlocks))c.update({...row,localBlockKeys:row.localBlocks.map(b=>b.key)});else if(Array.isArray(row?.availableBlocks))c.update({...row,localBlockKeys:row.availableBlocks});else if(['VALID','PARTIAL'].includes(row?.status))tx.objectStore('metadata').put(true,'backups-legacy-unindexed');}c.continue();};
  }
 };
 return new Promise((resolve,reject)=>{
 opening.onerror=()=>reject(opening.error);opening.onblocked=()=>reject(Error('Local database upgrade blocked'));
 opening.onsuccess=()=>{const db=opening.result;db.onversionchange=()=>db.close();
 const nodeCache=new Map();
 async function transact(names,mode,work,durability='strict'){
  const tx=mode==='readwrite'?db.transaction(names,mode,{durability}):db.transaction(names,mode),done=completed(tx);
  try{const result=await work(name=>tx.objectStore(name));await done;return result;}
  catch(e){try{tx.abort();}catch{}await done.catch(()=>{});throw e;}
 }
 const get=(store,key)=>transact([store],'readonly',s=>request(s(store).get(key)));
 const isTree=value=>value?.schemaVersion===2;
 const hydrateManifest=value=>isNodeStub(value)?hydrateBlockTree(value,hash=>get('treeNodes',hash),nodeCache):Promise.resolve(value);
 async function treeBlockKeys(value,loadNode,target=new Set()){
  if(isNodeStub(value))return collectBlockKeysNodes(value,loadNode,target);
  await verifyBlockTree(value);for(const p of pieces(value.root))target.add(p.head.key);return target;
 }
 async function treeBlockKeysInTx(s,value,target=new Set()){
  if(!isNodeStub(value)){for(const p of pieces(value.root))target.add(p.head.key);return target;}
  const tn=s('treeNodes'),seen=new Set(),stack=value.rootHash?[value.rootHash]:[];
  while(stack.length){const hash=stack.pop();if(!hash||seen.has(hash))continue;seen.add(hash);const raw=await request(tn.get(hash));if(!raw)continue;target.add(raw.head.key);if(raw.leftHash)stack.push(raw.leftHash);if(raw.rightHash)stack.push(raw.rightHash);}
  return target;
 }
 let blockSource,evictionJob,lastEviction=null;
 const localBytes=rows=>rows.reduce((n,r)=>n+(r.location?0:r.size),0);
 const ordered=rows=>rows.filter(x=>x.kind==='data'&&!x.location).sort((a,b)=>a.at-b.at||a.key.localeCompare(b.key));
 const ledger=()=>transact(['blockMeta'],'readonly',s=>request(s('blockMeta').getAll()));
 const config=()=>get('metadata','cache-config');
 function oldestResidentInStore(os,condition){
  return new Promise((ok,no)=>{
   const r=os.index('residentAt').openCursor();
   r.onerror=()=>no(r.error);
   r.onsuccess=()=>{const c=r.result;if(!c){ok(null);return;}const row=c.value;if(row.kind==='data'&&!row.location&&(!condition||condition(row))){ok(row);return;}c.continue();};
  });
 }
 const oldestResident=condition=>transact(['blockMeta'],'readonly',s=>oldestResidentInStore(s('blockMeta'),condition));
 async function loadBlock(key,{touch=true}={}){
  const result=await transact(['blockData','blockMeta'],touch?'readwrite':'readonly',async s=>{
   const data=await request(s('blockData').get(key)),meta=await request(s('blockMeta').get(key));
   if(data&&touch&&meta?.kind==='data')s('blockMeta').put(withResidentAt({...meta,at:Date.now(),hits:meta.hits+1}),key);
   return {data,meta};
  },'relaxed');
   if(result.data)return result.data;
   if(!result.meta)return undefined;
   if(!blockSource)throw fail('MOUNT_REQUIRED');
   const locations=physicalLocations(result.meta);let last;
   for(const location of locations)try{
    const blob=await retryBlockIO(()=>blockSource.read({...result.meta,location:withoutBinding(location)}));
    if(!(blob instanceof Blob)||blob.size!==result.meta.size||await sha256(await blob.arrayBuffer())!==result.meta.hash)throw fail('HASH_MISMATCH');
    if(touch)await transact(['blockMeta'],'readwrite',async s=>{const os=s('blockMeta'),current=await request(os.get(key));if(current?.hash===result.meta.hash)os.put(withResidentAt({...current,at:Date.now(),hits:current.hits+1}),key);},'relaxed');
    return blob;
   }catch(e){last??=e;}
   // Verified physical backup copies are independent of the LRF locations.
   if(blockSource.recover)try{return await blockSource.recover(result.meta);}catch{}
   if(last)throw last;return undefined;
 }
 async function available(keys){
  return transact(['blockData','blockMeta'],'readonly',async s=>{const data=s('blockData'),meta=s('blockMeta');for(const key of keys){if(await request(data.getKey(key))!==undefined)continue;const row=await request(meta.get(key));if(!physicalLocations(row).length)return false;}return true;});
 }
 async function evict(bytes,{condition,expectedMount,onProgress=()=>{},allowExhausted=false}={}){
  if(!Number.isSafeInteger(bytes)||bytes<0)throw Error('INVALID_CAPACITY');
  // Single connection serializes requests; other tabs recheck the oldest
  // remaining candidate via the indexed residentAt cursor in the publish tx.
  if(evictionJob){await evictionJob;return evict(bytes,{condition,expectedMount,onProgress,allowExhausted});}
  evictionJob=(async()=>{
   let freed=0,moved=[],races=0;lastEviction={status:'running',requested:bytes,freed:0};
   try{
    while(freed<bytes){
     const row=await oldestResident(condition);
     if(!row){if(allowExhausted)break;throw Error('INSUFFICIENT_CACHE_DATA');}if(expectedMount){const current=await get('metadata','local-folder');if(current?.id!==expectedMount.id||(current?.binding??null)!==expectedMount.binding)throw fail('MOUNT_CHANGED');}if(!blockSource)throw Error('MOUNT_REQUIRED');
     const data=await get('blockData',row.key);
     if(!(data instanceof Blob)){if(++races>12)throw Error('CACHE_CONFLICT');continue;}
     if(data.size!==row.size||await sha256(await data.arrayBuffer())!==row.hash)throw Error('HASH_MISMATCH');
     const location=await retryBlockIO(()=>blockSource.write(row,data));
     if(!location?.mountId)throw Error('MOUNT_IDENTITY_MISMATCH');if(expectedMount&&(location.mountId!==expectedMount.id||(location.binding??null)!==expectedMount.binding))throw fail('MOUNT_CHANGED');
     const verified=await retryBlockIO(()=>blockSource.read({...row,location}));
     if(!(verified instanceof Blob)||verified.size!==row.size||await sha256(await verified.arrayBuffer())!==row.hash)throw Error('HASH_MISMATCH');
     const published=await transact(['blockData','blockMeta','metadata'],'readwrite',async s=>{
      if(location.binding!==undefined||expectedMount){const mount=await request(s('metadata').get('local-folder'));if(mount?.id!==location.mountId||(mount?.binding??null)!==(location.binding??null))throw fail('MOUNT_CHANGED');}
      const os=s('blockMeta'),first=await oldestResidentInStore(os,condition),current=await request(os.get(row.key));
      if(first?.key!==row.key||current.at!==row.at||current.hits!==row.hits||current.hash!==row.hash||current.location||await request(s('blockData').getKey(row.key))===undefined)return false;
      const physical=withoutBinding(location);os.put(withResidentAt({...current,location:physical,alternateLocations:alternates(current,physical)}),row.key);s('blockData').delete(row.key);return true;
     });
     if(!published){if(++races>12)throw Error('CACHE_CONFLICT');continue;}races=0;freed+=row.size;moved.push(row.key);lastEviction={status:'running',requested:bytes,freed};try{onProgress({done:freed,total:bytes});}catch{}
    }
    return lastEviction={status:'complete',requested:bytes,freed,moved};
   }catch(e){lastEviction={status:'blocked',requested:bytes,freed,moved,code:e.code??e.message??e.name};throw e;}
  })().finally(()=>{evictionJob=null;});return evictionJob;
 }
 async function cacheStatus(){
  const rows=await ledger(),configured=(await config())?.capacity??null,cand=ordered(rows);
  return {capacity:configured,localBytes:localBytes(rows),evictedBytes:rows.reduce((n,r)=>n+(r.location?r.size:0),0),candidates:cand.length,oldest:cand[0]?.at??null,lastEviction,scope:'split-block-data-bytes'};
 }
 async function cleanIdle(days,{preview=true}={}){
  if(!Number.isFinite(days)||days<0)throw Error('INVALID_IDLE_DAYS');
  const cutoff=Date.now()-days*86_400_000,condition=row=>row.at<cutoff,rows=ordered(await ledger()).filter(condition),bytes=rows.reduce((n,r)=>n+r.size,0);
  if(preview||bytes===0)return {preview,bytes,keys:rows.map(r=>r.key)};
  return evict(bytes,{condition});
 }
 async function setCapacity(capacity){
  if(capacity!==null&&(!Number.isSafeInteger(capacity)||capacity<1))throw Error('INVALID_CAPACITY');
  await transact(['metadata'],'readwrite',s=>{s('metadata').put({capacity},'cache-config');});
  const status=await cacheStatus();if(capacity!==null&&status.localBytes>capacity){try{await evict(status.localBytes-capacity);}catch{}}
  return cacheStatus();
 }
 async function ensureSpace(required){
  const capacity=(await config())?.capacity??null;
  if(capacity!==null&&required>capacity)throw Error('WRITE_EXCEEDS_CACHE_CAPACITY');
  let deficit=0;if(capacity!==null)deficit=Math.max(0,localBytes(await ledger())+required-capacity);
  try{const {usage,quota}=await globalThis.navigator?.storage?.estimate?.()??{};if(Number.isFinite(usage)&&Number.isFinite(quota))deficit=Math.max(deficit,Math.ceil(usage+required-quota));}catch{}
  if(deficit>0)await evict(deficit);
 }

 const storeTree=(value,options)=>readBlockTree(value,loadBlock,options);
 // Lazy, non-destructive V1 conversion. The key/digest and every version
 // pointer remain unchanged. Recheck existence under a write transaction so
 // a concurrent GC never resurrects a retired record.
 async function ensureRecordTree(name,key,{signal}={}){
  if(!['values','blobs'].includes(name))throw Error('INVALID_STORE');
  signal?.throwIfAborted();const raw=await get(name,key);
  if(isTree(raw)){const full=await hydrateManifest(raw);if(name==='blobs')await checkTreeKey(key,full);return full;}
  if(raw===undefined)throw Error('MISSING_DATA');
  const blob=name==='values'?new Blob([JSON.stringify(raw)],{type:'application/json'}):raw;
  if(!(blob instanceof Blob)||await (name==='values'?sha256(JSON.stringify(raw)):blobDigest(blob,{signal}))!==key)throw Error('HASH_MISMATCH');
  const {manifest,blocks}=await prepareBlockTree(blob,{signal});await ensureSpace(blob.size);signal?.throwIfAborted();
  const res=await transact([name,'blockData','blockMeta','treeNodes'],'readwrite',async s=>{
   const os=s(name),tn=s('treeNodes'),current=await request(os.get(key));if(isTree(current))return {existing:current};if(current===undefined)throw Error('MISSING_DATA');
   const heads=new Map([...pieces(manifest.root)].map(p=>[p.head.key,p.head]));
   for(const [id,data] of blocks){s('blockData').add(data,id);s('blockMeta').add(withResidentAt({key:id,size:data.size,hash:heads.get(id).hash,kind:name==='blobs'?'data':'metadata',at:0,hits:0,location:null}),id);}
   const {stub,nodes}=await dehydrateBlockTree(manifest,async h=>await request(tn.getKey(h))!==undefined);
   for(const [h,n] of nodes)if(await request(tn.getKey(h))===undefined)tn.add(n,h);
   os.put(stub,key);return {manifest};
  });
  return res.existing?hydrateManifest(res.existing):res.manifest;
 }
 async function migrateRecords({signal}={}){
  if(await get('metadata','legacy-record-migration')===true)return {migrated:0,complete:true};
  let migrated=0;
  for(const name of ['values','blobs']){
   let after;
   while(true){signal?.throwIfAborted();const rows=await transact([name],'readonly',s=>request(s(name).getAllKeys(after===undefined?undefined:IDBKeyRange.lowerBound(after,true),32)));if(!rows.length)break;
    for(const key of rows){signal?.throwIfAborted();const row=await get(name,key);if(row===undefined||isTree(row))continue;try{await ensureRecordTree(name,key,{signal});migrated++;}catch(e){if(e.message!=='MISSING_DATA')throw e;}}
    after=rows.at(-1);await new Promise(resolve=>setTimeout(resolve,0));
   }
  }
  signal?.throwIfAborted();await transact(['metadata'],'readwrite',s=>s('metadata').put(true,'legacy-record-migration'));return {migrated,complete:true};
 }
 async function legacyMeter(changes,prepared,values){
  const pending=new Map(prepared.map(([n,k,v])=>[n+':'+k,v.manifest])),encoded=new Map(values),manifests=new Map(),records=new Map();
  async function tree(n,k){
   if(!k)return undefined;const id=n+':'+k;if(manifests.has(id))return manifests.get(id);let m=pending.get(id);
   if(!m)try{m=await ensureRecordTree(n,k);}catch(e){if(!['WRITE_EXCEEDS_CACHE_CAPACITY','INSUFFICIENT_CACHE_DATA','MOUNT_REQUIRED','QuotaExceededError'].includes(e.code??(e.name==='QuotaExceededError'?e.name:e.message)))throw e;
    // Legacy raw payload may already exceed a newer configured split cache.
    // Count the same logical tree encoding without publishing a duplicate.
    const raw=await get(n,k),blob=n==='values'?new Blob([JSON.stringify(raw)],{type:'application/json'}):raw;if(!(blob instanceof Blob)||await (n==='values'?sha256(JSON.stringify(raw)):blobDigest(blob))!==k)throw Error('HASH_MISMATCH');m=(await prepareBlockTree(blob)).manifest;
   }manifests.set(id,m);return m;
  }
  async function value(k){if(!k)return null;if(!records.has(k)){const data=encoded.get(k)??await decode('values',await get('values',k),k);if(!data||await sha256(JSON.stringify(data))!==k)throw Error('CORRUPT_VALUE');records.set(k,data);}return records.get(k);}
  function count(data,refs=new Map()){if(!data)return refs;const [tag,v]=data;if(tag==='blob'||tag==='tree-blob')refs.set(v,(refs.get(v)??0)+1);else if(tag==='array')for(const x of v)count(x,refs);else if(tag==='object')for(const [,x] of v)count(x,refs);return refs;}
  let delta=0;
  for(const {before,after} of changes){if(before===after)continue;delta+=measureDelta(await tree('values',before),await tree('values',after)).total;
   const a=count(await value(before)),b=count(await value(after));for(const key of new Set([...a.keys(),...b.keys()])){const diff=(b.get(key)??0)-(a.get(key)??0);if(!diff)continue;const m=await tree('blobs',key);delta+=Math.abs(diff)*(diff>0?measureDelta(undefined,m):measureDelta(m,undefined)).total;}
  }
  return delta;
 }

 async function manifest(key){const value=await get('blobs',key);if(isTree(value)){const full=await hydrateManifest(value);return checkTreeKey(key,full);}throw Error('CORRUPT_BLOB');}
 async function decode(store,value,key){if(!isTree(value)){if(store==='blobs'&&key?.startsWith('tree:')&&value!==undefined)throw Error('CORRUPT_BLOB');return value;}const full=await hydrateManifest(value);if(store==='blobs')await checkTreeKey(key,full);const blob=await storeTree(full);if(store==='blobs'&&value.deferredDigest&&await blobDigest(blob)!==key)throw fail('HASH_MISMATCH');return store==='values'?JSON.parse(await blob.text()):blob;}
 async function readBlob(key,options){
  const value=await get('blobs',key);if(value===undefined)return value;
  if(value instanceof Blob){if(key.startsWith('tree:'))throw Error('CORRUPT_BLOB');if(!options)return value;const {start=0,end=value.size,signal}=options;signal?.throwIfAborted();if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<start||end>value.size)throw Error('INVALID_RANGE');return value.slice(start,end,value.type);}
  if(value.deferredDigest){
   const blob=await decode('blobs',value,key);if(!options)return blob;
   const {start=0,end=blob.size,signal}=options;signal?.throwIfAborted();
   if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<start||end>blob.size)throw fail('INVALID_RANGE');
   return blob.slice(start,end,blob.type);
  }
  if(isNodeStub(value)&&options&&(options.start!==undefined||options.end!==undefined)){
   return readBlockTreeNodes(value,hash=>get('treeNodes',hash),loadBlock,{...options,expectedKey:key});
  }
  const full=await hydrateManifest(value);await checkTreeKey(key,full);return storeTree(full,{...options,expectedKey:key});
 }
 async function entries(store){const rows=await transact([store],'readonly',async s=>{const os=s(store),[keys,values]=await Promise.all([request(os.getAllKeys()),request(os.getAll())]);return keys.map((k,i)=>[k,values[i]]);});if(['values','blobs'].includes(store))for(const row of rows)row[1]=await decode(store,row[1],row[0]);return rows;}
 async function getMany(store,keys){const rows=await transact([store],'readonly',s=>Promise.all(keys.map(key=>request(s(store).get(key)))));if(['values','blobs'].includes(store))for(let i=0;i<rows.length;i++)rows[i]=await decode(store,rows[i],keys[i]);return rows;}
 async function readKeysPage({prefix='',after=null,limit=100,direction='next',signal}={}){
  if(!Number.isInteger(limit)||limit<1||limit>500)throw RangeError('Invalid limit');
  return transact(['objects'],'readonly',s=>new Promise((ok,no)=>{
   signal?.throwIfAborted();
   const low=after!==null&&direction==='next'?after:prefix,high=after!==null&&direction==='prev'?after:prefix+'\uffff';
   const lowerOpen=after!==null&&direction==='next',upperOpen=after!==null&&direction==='prev';
   if(low>high){ok({entries:[],hasMore:false,nextCursor:null});return;}
   const range=IDBKeyRange.bound(low,high,lowerOpen,upperOpen),out=[];
   const r=s('objects').openCursor(range,direction);
   r.onerror=()=>no(r.error);
   r.onsuccess=()=>{
    if(signal?.aborted){no(signal.reason);return;}
    const c=r.result;
    if(!c){ok({entries:out,hasMore:false,nextCursor:null});return;}
    if(out.length>=limit){ok({entries:out,hasMore:true,nextCursor:out.at(-1)[0]});return;}
    out.push([c.key,c.value]);c.continue();
   };
  }));
 }
 async function readRawValues(keys,{signal}={}){
  signal?.throwIfAborted();if(!keys.length)return [];
  const rawRows=await transact(['values'],'readonly',s=>Promise.all(keys.map(k=>request(s('values').get(k)))));
  const out=[];
  for(let i=0;i<rawRows.length;i++){
   signal?.throwIfAborted();const v=rawRows[i];
   if(v===undefined){out.push(undefined);continue;}
   out.push(isTree(v)?await decode('values',v,keys[i]):v);
  }
  return out;
 }
 resolve({
  scope,close:()=>db.close(),
  setBlockSource:source=>{blockSource=source;},cacheStatus,setCapacity,cleanIdle,evict,readKeysPage,readRawValues,
  async planTransfer(keys){return ordered(await ledger()).filter(r=>!keys||keys.has(r.key)).map(({key,size})=>({key,size}));},
  async transferResident(expectedMount,plan,onProgress){const keys=new Set(plan.map(r=>r.key)),total=plan.reduce((n,r)=>n+r.size,0);onProgress?.({done:0,total});return evict(total,{expectedMount,onProgress,condition:r=>keys.has(r.key),allowExhausted:true});},
  // Transfer already-evicted immutable data too. The original physical
  // copy is never deleted; publish the new location only after verified IO.
  async planExternalTransfer(mountId,keys){return (await ledger()).filter(r=>(!keys||keys.has(r.key))&&r.location&&(r.location.mountId!==mountId||r.location.pool==='backup')).map(({key,size,hash,location})=>({key,size,hash,location}));},
  async transferExternal(expectedMount,plan,onProgress=()=>{}){
   let done=0,moved=0;const total=plan.reduce((n,r)=>n+r.size,0);onProgress({done,total});
   for(const row of plan){
    const data=await loadBlock(row.key,{touch:false});if(!(data instanceof Blob)||data.size!==row.size||await sha256(await data.arrayBuffer())!==row.hash)throw fail('HASH_MISMATCH');
    const location=await blockSource.write(row,data);
    if(location.mountId!==expectedMount.id||(location.binding??null)!==expectedMount.binding)throw fail('MOUNT_CHANGED');
    const published=await transact(['blockMeta','metadata'],'readwrite',async s=>{
     const mount=await request(s('metadata').get('local-folder'));if(mount?.id!==expectedMount.id||(mount?.binding??null)!==expectedMount.binding)throw fail('MOUNT_CHANGED');
     const os=s('blockMeta'),current=await request(os.get(row.key));
     if(current?.hash!==row.hash||current.size!==row.size||current.location?.mountId!==row.location.mountId||current.location?.pool!==row.location.pool||current.location?.backupId!==row.location.backupId)return false;
     const physical=withoutBinding(location);os.put(withResidentAt({...current,location:physical,alternateLocations:alternates(current,physical)}),row.key);return true;
    });
    if(published)moved+=row.size;done+=row.size;onProgress({done,total});
   }
   return {moved,total};
  },
  getMount:()=>get('metadata','local-folder'),
  getMountFault:()=>get('metadata','local-folder-fault'),
  async mountRefs(id){return transact(['blockMeta','backups'],'readonly',async s=>({
   blocks:(await request(s('blockMeta').getAll())).filter(r=>r.location?.mountId===id&&r.location.pool!=='backup').map(r=>({key:r.key,size:r.size})),
   backups:(await request(s('backups').getAll())).filter(r=>r.mountId===id&&r.status==='VALID').map(r=>({id:r.id,kind:r.kind,hash:r.hash,dataVerification:r.dataVerification}))
  }));},
  async localDevice(){return transact(['metadata'],'readwrite',async s=>{const os=s('metadata');let id=await request(os.get('local-device'));if(!id){id=crypto.randomUUID();os.add(id,'local-device');}return id;});},
  async managedPins(){return transact(['memberVersions','memberWork','backups'],'readonly',async s=>{const versions=await request(s('memberVersions').getAll()),work=await request(s('memberWork').getAll()),backups=await request(s('backups').getAll());return [...new Set([...versions.filter(v=>!v.metadataOnly),...work].map(v=>v.value).concat(backups.filter(b=>b.status==='WRITING').flatMap(b=>b.pins)))];});},
  async orphanCandidates(){
   const {meta}=await this.state({metadataOnly:true}),referenced=new Set();
   for(const name of ['values','blobs'])for(const value of await transact([name],'readonly',s=>request(s(name).getAll())))if(isTree(value)){await treeBlockKeys(value,hash=>get('treeNodes',hash),referenced);}
   const keys=new Set([...await this.keys('blockData'),...await this.keys('blockMeta')]);return {generation:meta.generation,keys:[...keys].filter(k=>!referenced.has(k))};
  },
  async reserveOrphanBlock(key){
   if(typeof key!=='string'||! /^[a-f0-9-]{36}$/.test(key))throw fail('INVALID_BLOCK_KEY');
   return transact(['metadata','blockData','blockMeta','values','blobs','treeNodes'],'readwrite',async s=>{
    if(await request(s('blockData').getKey(key))!==undefined||await request(s('blockMeta').getKey(key))!==undefined)return false;
    for(const name of ['values','blobs'])for(const value of await request(s(name).getAll()))if(isTree(value)){const keys=await treeBlockKeysInTx(s,value);if(keys.has(key))return false;}
    const os=s('metadata'),pending=new Set(await request(os.get('orphan-deletes'))??[]);pending.add(key);os.put([...pending],'orphan-deletes');return true;
   });
  },
  async finishOrphanBlock(key){return transact(['metadata'],'readwrite',async s=>{const os=s('metadata'),pending=new Set(await request(os.get('orphan-deletes'))??[]);pending.delete(key);os.put([...pending],'orphan-deletes');});},
  async reservedOrphans(){return await get('metadata','orphan-deletes')??[];},
  readBlock:key=>loadBlock(key,{touch:false}),ensureRecordTree,migrateRecords,
  async rawBlock(key){return transact(['blockData','blockMeta'],'readonly',async s=>({data:await request(s('blockData').get(key)),meta:await request(s('blockMeta').get(key))}));},
  async sameHashBlocks(hash,size){return (await ledger()).filter(r=>r.hash===hash&&r.size===size).map(r=>r.key);},
  async recordRecovery(record){return transact(['metadata'],'readwrite',s=>{s('metadata').put(record,'recovery:'+record.id);});},
  async recoveryLogs(){return transact(['metadata'],'readonly',s=>request(s('metadata').getAll(IDBKeyRange.bound('recovery:','recovery:\uffff'))));},
  async recoveryEvidenceStatus(){
   return transact(['metadata'],'readonly',s=>new Promise((ok,no)=>{
    let count=0,bytes=0,oldestAt=null;
    const r=s('metadata').openCursor(IDBKeyRange.bound('recovery-evidence:','recovery-evidence:\uffff'));
    r.onerror=()=>no(r.error);
    r.onsuccess=()=>{const c=r.result;if(!c){ok({count,bytes,oldestAt});return;}const v=c.value;count++;bytes+=Number.isSafeInteger(v?.bytes)&&v.bytes>=0?v.bytes:(v?.data?.size??0);const t=Number.isFinite(v?.createdAt)?v.createdAt:0;oldestAt=oldestAt===null?t:Math.min(oldestAt,t);c.continue();};
   }));
  },
  async cleanRecoveryEvidence({maxAgeDays=30,confirm=false,now=Date.now()}={}){
   const cutoff=now-Math.max(1,maxAgeDays)*86_400_000;
   return transact(['metadata'],confirm?'readwrite':'readonly',async s=>{
    const os=s('metadata'),range=IDBKeyRange.bound('recovery-evidence:','recovery-evidence:\uffff');
    const expired=[];let bytes=0;
    await new Promise((ok,no)=>{
     const r=os.openCursor(range);r.onerror=()=>no(r.error);
     r.onsuccess=()=>{const c=r.result;if(!c){ok();return;}const v=c.value,t=Number.isFinite(v?.createdAt)?v.createdAt:0;if(t<=cutoff){expired.push(c.primaryKey);bytes+=Number.isSafeInteger(v?.bytes)&&v.bytes>=0?v.bytes:(v?.data?.size??0);}c.continue();};
    });
    if(confirm)for(const key of expired)os.delete(key);
    return {confirmed:confirm,count:expired.length,bytes,cutoff};
   });
  },
  async repairBlock(expected,row,data,id){
   if(!(data instanceof Blob)||data.size!==row.size||await sha256(await data.arrayBuffer())!==row.hash)throw Error('HASH_MISMATCH');
   const existing=await get('blockData',row.key);if(!existing)await ensureSpace(row.size);
   // Preserve the corrupt original and ledger before replacing the exact
   // immutable bytes; a quota failure aborts everything, not the evidence.
   return transact(['metadata','blockMeta','blockData'],'readwrite',async s=>{
    const metadata=s('metadata'),state=(await request(metadata.get('state')))??initial();
    if(state.generation!==expected)throw Object.assign(Error('REVISION_CONFLICT'),{code:'REVISION_CONFLICT'});
    const reserved=(await request(metadata.get('orphan-deletes')))??[];
    if(Array.isArray(reserved)?reserved.includes(row.key):Object.hasOwn(reserved,row.key))throw Error('CACHE_CONFLICT');
    const os=s('blockData'),ledger=s('blockMeta'),previous=await request(os.get(row.key)),entry=await request(ledger.get(row.key));
    const key='recovery-evidence:'+id+':'+row.key;
    if(await request(metadata.getKey(key))===undefined)metadata.add({data:previous??null,meta:entry??null,createdAt:Date.now(),bytes:previous?.size??0},key);
    os.put(data,row.key);ledger.put(withResidentAt({...entry,...row,kind:entry?.kind??'data',location:null,alternateLocations:alternates(entry,null),at:entry?.at??0,hits:entry?.hits??0}),row.key);
    metadata.put({...state,generation:expected+1},'state');
   });
  },
  async repairRecord(expected,store,key,value,id){
   // Only exact content-addressed tuples/records, never arbitrary store writes.
   if(store==='memberVersions'){
    if(value?.id!==key||await sha256(JSON.stringify([value.member,value.previous,value.before,value.value,value.sequence,value.time,value.nonce]))!==key)throw Error('HASH_MISMATCH');
   }else if(store==='values'){
    if(!Array.isArray(value)||await sha256(JSON.stringify(value))!==key)throw Error('HASH_MISMATCH');
   }else throw Error('INVALID_RECOVERY_STORE');
   return transact(['metadata',store],'readwrite',async s=>{
    const metadata=s('metadata'),state=(await request(metadata.get('state')))??initial();
    if(state.generation!==expected)throw Object.assign(Error('REVISION_CONFLICT'),{code:'REVISION_CONFLICT'});
    const os=s(store),old=await request(os.get(key)),evidence='recovery-evidence:'+id+':'+store+':'+key;
    if(await request(metadata.getKey(evidence))===undefined)metadata.add({record:old??null},evidence);
    os.put(value,key);metadata.put({...state,generation:expected+1},'state');
   });
  },
  async repairManifest(expected,key,value,id){
   if(!key.startsWith('tree:'))throw Error('EXACT_TREE_NOT_AVAILABLE');await checkTreeKey(key,value);await verifyBlockTree(value);
   return transact(['metadata','blobs'],'readwrite',async s=>{
    const metadata=s('metadata'),state=(await request(metadata.get('state')))??initial();
    if(state.generation!==expected)throw Object.assign(Error('REVISION_CONFLICT'),{code:'REVISION_CONFLICT'});
    const os=s('blobs'),previous=await request(os.get(key)),evidence='recovery-evidence:'+id+':'+key;
    if(await request(metadata.getKey(evidence))===undefined)metadata.add({manifest:previous??null},evidence);
    os.put(value,key);metadata.put({...state,generation:expected+1},'state');
   });
  },
  async managedOverview(){return transact(['managedFiles','memberVersions'],'readonly',async s=>{
   const os=s('managedFiles'),[keys,files]=await Promise.all([request(os.getAllKeys()),request(os.getAll())]),rows=[];
   for(let i=0;i<keys.length;i++){const f=files[i],members=[];if(f.deletedAt)continue;for(const m of f.members.filter(m=>!m.deletedAt)){const v=await request(s('memberVersions').get(m.head));if(!v||v.member!==m.id)throw Error('CORRUPT_MEMBER_VERSION');members.push({id:m.id,value:v.value,head:v.id});}rows.push({path:'cluster/local/'+keys[i],id:f.id,main:f.main,members});}
   return rows;
  });},
  async captureBackup({id,kind,includeDirty=false,automatic=false,time=Date.now(),mountId,binding,latestOnly=false}){
   return transact(['objects','versions','metadata','managedFiles','memberVersions','memberWork','backups'],'readwrite',async s=>{
    const os=s('backups'),records=await request(os.getAll());
    if(binding!==undefined){const current=await request(s('metadata').get('local-folder'));if(current?.id!==mountId||(current?.binding??null)!==binding)throw fail('MOUNT_CHANGED');}
    const active=records.find(b=>b.mountId===mountId&&b.status==='WRITING'&&b.expires>time);if(active)throw Error('BACKUP_BUSY');
    for(const b of records.filter(b=>b.mountId===mountId&&b.status==='WRITING'))os.put({...b,status:'FAILED',code:'INTERRUPTED',pins:[],documentPins:[]},b.id);
    const full=records.filter(b=>b.status==='VALID'&&b.kind==='FULL'&&(mountId===undefined||b.mountId===mountId)&&(!latestOnly||b.scope==='account-latest')).sort((a,b)=>b.time-a.time||b.id.localeCompare(a.id))[0];
    if(kind==='DIFF'&&!full){if(!automatic&&!latestOnly)throw Error('FULL_BACKUP_REQUIRED');kind='FULL';}
    const files=s('managedFiles'),[keys,values]=await Promise.all([request(files.getAllKeys()),request(files.getAll())]);
    const docs=[],pins=new Set(),corruptMeta=[],corruptPaths=new Set();
    for(let i=0;i<keys.length;i++){
     const file=values[i],docPath='cluster/local/'+keys[i],members=[],docPins=[],docFaults=[];if(file.deletedAt)continue;
     for(const m of file.members){
      const history=[],seen=new Set();let cursor=m.head,bad=false;
      while(cursor){
       if(seen.has(cursor)){docFaults.push({path:docPath,member:m.id,kind:'MEMBER_VERSION',code:'CORRUPT_MEMBER_VERSION',id:cursor});bad=true;break;}
       seen.add(cursor);const v=await request(s('memberVersions').get(cursor));
       if(!v||v.member!==m.id){docFaults.push({path:docPath,member:m.id,kind:'MEMBER_VERSION',code:'CORRUPT_MEMBER_VERSION',id:cursor});bad=true;break;}
       history.push(v);docPins.push(v.value);if(latestOnly||cursor===m.boundary?.version)break;cursor=v.previous;
      }
      if(bad)continue;
      const version=history[0];
      if(!version){docFaults.push({path:docPath,member:m.id,kind:'MEMBER_VERSION',code:'CORRUPT_MEMBER_VERSION',id:m.head??null});continue;}
      let source=null;
      if(m.source){
       source=await request(s('memberVersions').get(m.source.version));
       if(!source||source.member!==m.source.member){docFaults.push({path:docPath,member:m.id,kind:'SOURCE_VERSION',code:'CORRUPT_SOURCE_VERSION',id:m.source.version??null});continue;}
       if(!latestOnly)docPins.push(source.value);
      }
      members.push({id:m.id,createdAt:m.createdAt,deletedAt:m.deletedAt??null,version,history,source:m.source,sourceVersion:source,boundary:latestOnly?null:m.boundary??null,meter:m.meter??null,snapshots:latestOnly?[]:(m.snapshots??[]).filter(x=>seen.has(x.version))});
     }
     if(docFaults.length||!members.some(m=>m.id===file.main&&m.deletedAt==null)){
      corruptPaths.add(docPath);
      if(docFaults.length)corruptMeta.push(...docFaults);
      else corruptMeta.push({path:docPath,member:file.main??null,kind:'MAIN_MEMBER',code:'CORRUPT_MEMBER_VERSION',id:null});
      continue;
     }
     for(const p of docPins)pins.add(p);
     docs.push({path:docPath,id:file.id,main:file.main,members});
    }
    const rawDirty=(includeDirty||latestOnly)?(await request(s('memberWork').getAll())).map(w=>({path:'cluster/local/'+w.path,member:w.member,base:w.base,value:w.value,revision:w.revision,time:w.time})):[];
    const dirty=[];
    for(const w of rawDirty){
     if(corruptPaths.has(w.path)){corruptMeta.push({path:w.path,member:w.member,kind:'DIRTY_BASE',code:'CORRUPT_MEMBER_VERSION',id:w.base??null});continue;}
     const base=await request(s('memberVersions').get(w.base));
     if(!base||base.member!==w.member){corruptMeta.push({path:w.path,member:w.member,kind:'DIRTY_BASE',code:'CORRUPT_MEMBER_VERSION',id:w.base??null});continue;}
     w.baseVersion=base;pins.add(w.value);pins.add(base.value);dirty.push(w);
    }
    const meta=(await request(s('metadata').get('state')))??initial(),counter=meta.deltaMeter?.committed??'0';
    const documentPins=[...pins],legacy=await captureLegacy(s,meta,pins,{latestOnly,time});
    const record={id,kind,base:kind==='DIFF'?full.id:null,...(mountId===undefined?{}:{mountId}),...(binding===undefined?{}:{binding}),time,counter,captureHead:meta.head,includeDirty:includeDirty||latestOnly,scope:latestOnly?'account-latest':'account-local',status:'WRITING',expires:time+600_000,pins:[...pins],documentPins,corruptMetaCount:corruptMeta.length};
    os.add(record,id);return {record,docs,dirty,legacy,corruptMeta};
   });
  },
  async touchBackup(id){return transact(['backups'],'readwrite',async s=>{const os=s('backups'),b=await request(os.get(id));if(b?.status!=='WRITING')throw Error('BACKUP_EXPIRED');os.put({...b,expires:Date.now()+600_000},id);});},
  async failBackup(id,code,bytes=0){return transact(['backups'],'readwrite',async s=>{const os=s('backups'),b=await request(os.get(id));if(b?.status==='WRITING')os.put({...b,pins:[],documentPins:[],bytes:Number.isSafeInteger(bytes)&&bytes>=0?bytes:0,failedAt:Date.now(),status:'FAILED',code},id);});},
  async reconcileBackups(mountId,now=Date.now()){
   return transact(['backups'],'readwrite',async s=>{
    const os=s('backups'),records=await request(os.getAll());let count=0;
    for(const b of records)if((mountId===undefined||b.mountId===mountId)&&b.status==='WRITING'&&b.expires<=now){os.put({...b,status:'FAILED',code:'INTERRUPTED',failedAt:now,pins:[],documentPins:[]},b.id);count++;}
    return count;
   });
  },
  async publishBackup(id,published){
   return transact(['metadata','backups'],'readwrite',async s=>{
    const os=s('backups'),b=await request(os.get(id));if(b?.status!=='WRITING'||b.expires<Date.now())throw Error('BACKUP_EXPIRED');
    const metadata=s('metadata');if(b.binding!==undefined){const current=await request(metadata.get('local-folder'));if(current?.id!==b.mountId||(current?.binding??null)!==b.binding||published.mountId!==b.mountId)throw fail('MOUNT_CHANGED');}
    const status=(published.missing?.length||published.corruptMeta?.length)?'PARTIAL':'VALID';
    const localBlockKeys=Array.isArray(published.localBlockKeys)?published.localBlockKeys:undefined;
    const result={...b,...published,...(localBlockKeys?{localBlockKeys}:{}),pins:[],documentPins:[],status};os.put(result,id);return result;
   });
  },
  async findBackupsForBlock(blockKey){
   return transact(['backups','metadata'],'readonly',async s=>{
    const os=s('backups');
    const indexed=os.indexNames.contains('byBlockKey')?await request(os.index('byBlockKey').getAll(blockKey)):[];
    const matched=new Map(indexed.filter(b=>['VALID','PARTIAL'].includes(b.status)).map(b=>[b.id,b]));
    if(!matched.size&&await request(s('metadata').get('backups-legacy-unindexed'))){
     const all=await request(os.getAll());
     for(const b of all)if(['VALID','PARTIAL'].includes(b.status)&&!matched.has(b.id)&&!Array.isArray(b.localBlockKeys))matched.set(b.id,b);
    }
    return [...matched.values()].sort((a,b)=>b.time-a.time);
   });
  },
  async pinBackupRead(ids,token,{release=false}={}){
   return transact(['backups'],'readwrite',async s=>{const os=s('backups'),now=Date.now();for(const id of ids){const b=await request(os.get(id));if(!b||!release&&!['VALID','PARTIAL'].includes(b.status))throw Error('BACKUP_NOT_VALID');const readers=Object.fromEntries(Object.entries(b.readers??{}).filter(([,expires])=>expires>now));if(release)delete readers[token];else readers[token]=now+600_000;os.put({...b,readers},id);}});
  },
  async beginBackupDelete(id,{mountId}={}){
   return transact(['metadata','backups','blockMeta'],'readwrite',async s=>{
    const os=s('backups'),records=(await request(os.getAll())).filter(b=>mountId===undefined||b.mountId===mountId),tasks=await request(s('metadata').getAll(IDBKeyRange.bound('restore-task:','restore-task:\uffff'))),target=records.find(b=>b.id===id),now=Date.now();
    if(!target||!['VALID','PARTIAL','FAILED','DELETING'].includes(target.status))throw Error('BACKUP_NOT_VALID');
    if(target.status==='FAILED'||target.status==='PARTIAL'){
     if(tasks.some(t=>!['COMPLETE','CANCELLED'].includes(t.status)&&(t.backupId===target.id||t.base===target.id)))throw Error('BACKUP_BUSY');
     if(Object.values(target.readers??{}).some(t=>t>now))throw Error('BACKUP_BUSY');
     os.put({...target,status:'DELETING'},target.id);return [target];
    }
    const valid=records.filter(b=>b.status==='VALID').sort((a,b)=>b.time-a.time||b.id.localeCompare(a.id)),full=valid.find(b=>b.kind==='FULL'),latestDiff=valid.find(b=>b.kind==='DIFF'&&b.base===full?.id);
    if(target.status==='VALID'&&(id===full?.id||id===latestDiff?.id))throw Error('MINIMUM_BACKUP_PROTECTED');
    const group=target.kind==='FULL'?[...records.filter(b=>b.base===id&&['VALID','DELETING'].includes(b.status)),target]:[target];
    if(target.status==='VALID'&&records.some(b=>b.status==='PARTIAL'&&group.some(g=>g.id===b.base)))throw fail('PARTIAL_BACKUP_PROTECTED');
    if(tasks.some(t=>!['COMPLETE','CANCELLED'].includes(t.status)&&group.some(g=>g.id===t.backupId||g.id===t.base)))throw Error('BACKUP_BUSY');
    if(records.some(b=>b.status==='WRITING'&&b.expires>now&&group.some(g=>g.id===b.base))||group.some(b=>Object.values(b.readers??{}).some(t=>t>now)))throw Error('BACKUP_BUSY');
    const protectedIds=new Set(group.map(b=>b.id));
    if((await request(s('blockMeta').getAll())).some(row=>physicalLocations(row).some(loc=>loc.pool==='backup'&&protectedIds.has(loc.backupId))))throw fail('BACKUP_LIVE_REFERENCE');
    for(const b of group)os.put({...b,status:'DELETING'},b.id);return group;
   });
  },
  async finishBackupDelete(id){return transact(['backups'],'readwrite',async s=>{const os=s('backups'),b=await request(os.get(id));if(b?.status!=='DELETING')throw Error('BACKUP_NOT_DELETING');os.put({...b,status:'DELETED'},id);});},
  async purgeBackupRecord(id){return transact(['backups'],'readwrite',async s=>{const os=s('backups'),b=await request(os.get(id));if(b?.status==='DELETED')os.delete(id);});},
  async backupRetention(settings){
   const defaults={bytes:500_000_000,days:null,groups:null};
   if(settings===undefined)return {...defaults,...await get('metadata','backup-retention')};
   const next={...defaults,...await get('metadata','backup-retention'),...settings};
   for(const key of ['bytes','days','groups'])if(next[key]!==null&&(!Number.isSafeInteger(next[key])||next[key]<1))throw Error('INVALID_RETENTION');
   await transact(['metadata'],'readwrite',s=>{s('metadata').put(next,'backup-retention');});return next;
  },
  listBackups:()=>transact(['backups'],'readonly',s=>request(s('backups').getAll())),getBackup:id=>get('backups',id),
  async backupMeter(mountId){return transact(['backups','metadata'],'readonly',async s=>{const meta=await request(s('metadata').get('state')),records=await request(s('backups').getAll());return backupMeter(records,mountId,meta?.deltaMeter?.committed);});},
  async listRestoreTasks(){return transact(['metadata'],'readonly',async s=>{
   const os=s('metadata'),range=IDBKeyRange.bound('restore-task:','restore-task:\uffff');return request(os.getAll(range));
  });},
  getRestoreTask:id=>get('metadata','restore-task:'+id),
  async putRestoreTask(expected,task){return transact(['metadata'],'readwrite',async s=>{
   const os=s('metadata'),key='restore-task:'+task.id,current=await request(os.get(key));if((current?.revision??null)!==expected)throw Object.assign(Error('RESTORE_TASK_CONFLICT'),{code:'RESTORE_TASK_CONFLICT'});if(expected===null&&(await request(os.getAll(IDBKeyRange.bound('restore-task:','restore-task:\uffff')))).some(t=>!['COMPLETE','CANCELLED'].includes(t.status)))throw Error('RESTORE_TASK_ACTIVE');os.put(task,key);return task;
  });},
  async importBackupCatalog(records){return transact(['metadata','backups'],'readwrite',async s=>{
   const os=s('backups'),existing=await request(os.getAll());let count=0;
   for(const row of records){const current=existing.find(x=>x.id===row.id);if(current){if(current.status!==row.status||current.hash!==row.hash||current.mountId!==row.mountId)throw Error('BACKUP_CATALOG_CONFLICT');continue;}os.add(row,row.id);count++;}return count;
  });},
  async claimMountPrompt(id){return transact(['metadata'],'readwrite',async s=>{const os=s('metadata'),current=await request(os.get('local-folder'));if(current?.id!==id||current.prompted)return false;os.put({...current,prompted:true},'local-folder');return true;});},
  async clearMountPrompt(id){return transact(['metadata'],'readwrite',async s=>{const os=s('metadata'),current=await request(os.get('local-folder'));if(current?.id===id&&current.prompted)os.put({...current,prompted:false},'local-folder');});},
  async setMount(expected,record,{binding,fault}={}){return transact(['metadata','backups'],'readwrite',async s=>{
   const os=s('metadata'),current=await request(os.get('local-folder'));
   if((current?.id??null)!==expected||binding!==undefined&&(current?.binding??null)!==binding)throw fail('MOUNT_CONFLICT');
   if(record)os.put(record,'local-folder');else os.delete('local-folder');
   if(fault)os.put(fault,'local-folder-fault');else os.delete('local-folder-fault');
   if(current&&(current.id!==record?.id||current.binding!==record?.binding)){
    const backups=s('backups');for(const b of await request(backups.getAll()))if(b.status==='WRITING'&&b.mountId===current.id)backups.put({...b,status:'FAILED',code:'MOUNT_CHANGED',pins:[],documentPins:[]},b.id);
   }
  });},
  has:(store,key)=>transact([store],'readonly',async s=>await request(s(store).getKey(key))!==undefined),
  get:async(store,key)=>['values','blobs'].includes(store)?decode(store,await get(store,key),key):get(store,key),readBlobRange:readBlob,blobManifest:manifest,
  async copyBlob(key,sink,{signal}={}){
   const tree=await manifest(key);await verifyBlockTree(tree);let bytes=0,previous,blob;
   for(const piece of pieces(tree.root)){signal?.throwIfAborted();const h=piece.head;if(previous!==h.key){blob=await loadBlock(h.key);if(!(blob instanceof Blob)||blob.size!==h.length||await sha256(await blob.arrayBuffer())!==h.hash)throw Error('HASH_MISMATCH');previous=h.key;}await sink.write(blob.slice(piece.offset,piece.offset+piece.length,tree.type));bytes+=piece.length;}
   return bytes;
  },
  async verifyBlob(key,{deep=false,signal}={}){
   const tree=await manifest(key);await verifyBlockTree(tree);
   if(deep)return verifyBlockPayloads(tree,loadBlock,{signal});
   const keys=[...new Set([...pieces(tree.root)].map(p=>p.head.key))];
   for(let i=0;i<keys.length;i+=128){signal?.throwIfAborted();if(!await available(keys.slice(i,i+128)))throw Error('MISSING_DATA');}
   return true;
  },entries,getMany,keys:store=>transact([store],'readonly',s=>request(s(store).getAllKeys())),
  async state({keys,prefix,signal,metadataOnly=false,includeSnapshot=false}={}){
   signal?.throwIfAborted();return transact(['objects','metadata'],'readonly',async s=>{
    const os=s('objects'),metadata=request(s('metadata').get('state')),refs=new Map();
    if(!metadataOnly){
      if(keys){const rows=await Promise.all(keys.map(k=>request(os.get(k))));keys.forEach((k,i)=>{if(rows[i]!==undefined)refs.set(k,rows[i]);});}
      else{const range=prefix===undefined?undefined:IDBKeyRange.bound(prefix,prefix+'\uffff');const [ids,values]=await Promise.all([request(os.getAllKeys(range)),request(os.getAll(range))]);ids.forEach((k,i)=>refs.set(k,values[i]));}
    }
    let meta=(await metadata)??initial();
    const legacy=Array.isArray(meta.full?.refs),snapshot=includeSnapshot&&meta.full?(legacy?meta.full:await request(s('metadata').get('full'))):undefined;
    if(legacy)meta={...meta,full:snapshotDescriptor(meta.full)};
    if(includeSnapshot&&meta.full&&(!snapshot||snapshot.hash!==meta.full.hash||snapshot.treeHash!==meta.full.treeHash))throw Error('CORRUPT_SNAPSHOT');
    signal?.throwIfAborted();return {meta,refs,...(includeSnapshot?{snapshot}:{})};
   });
  },
  async measure({signal}={}){
   signal?.throwIfAborted();return transact(['blobs','values'],'readonly',async s=>{
    const sum=(name,size)=>new Promise((resolve,reject)=>{let bytes=0,count=0;const r=s(name).openCursor();r.onerror=()=>reject(r.error);r.onsuccess=()=>{if(signal?.aborted){reject(signal.reason);return;}const c=r.result;if(!c){resolve({bytes,count});return;}try{bytes+=size(c.value);count++;c.continue();}catch(e){reject(e);}};});
    const [blobs,values]=await Promise.all([sum('blobs',b=>b.size),sum('values',v=>isTree(v)?v.size:new TextEncoder().encode(JSON.stringify(v)).length)]);return {blobBytes:blobs.bytes,encodedValueBytes:values.bytes,blobCount:blobs.count,valueCount:values.count};
   });
  },
  async counts(){return transact(stores,'readonly',async s=>Object.fromEntries(await Promise.all(stores.map(async name=>[name,await request(s(name).count())]))));},
  async versionPrefix(prefix){return transact(['versions'],'readonly',s=>request(s('versions').getAll(IDBKeyRange.bound(prefix,prefix+'\uffff'),2)));},
  async versions({limit=100,before=Infinity,signal}={}){
   if(!Number.isInteger(limit)||limit<1||limit>200)throw RangeError('Invalid limit');
   return transact(['versions'],'readonly',s=>new Promise((ok,no)=>{signal?.throwIfAborted();const items=[],cursor=typeof before==='object'&&before!==null?before:null,r=s('versions').index('time').openCursor(cursor?IDBKeyRange.upperBound(cursor.time):Number.isFinite(before)?IDBKeyRange.upperBound(before,true):null,'prev');r.onerror=()=>no(r.error);r.onsuccess=()=>{if(signal?.aborted){no(signal.reason);return;}const c=r.result;if(!c||items.length>=limit){ok(items);return;}if(!cursor||c.key<cursor.time||c.primaryKey<cursor.hash)items.push(c.value);c.continue();};}));
  },
  async apply(expected,{meta,snapshot,changes=[],values=[],blobs=[],versions=[],removeVersions=[],removeValues=[],removeBlobs=[],managed,managedBatch=[],trees=[],orphanBlocks=[],removeOrphanMemberVersions=[],restoreTask,importTrees=[],legacyDelta=[],scopedCAS}){
   // Hash and split outside the IndexedDB write transaction. Deduplication
   // is rechecked inside the actual atomic commit below.
   const prepared=[],retired=new Set(orphanBlocks),managedUpdates=managed?[managed,...managedBatch]:managedBatch,imported=new Set(importTrees.map(t=>t.key));
   for(const [name,items] of [['values',values],['blobs',blobs]])for(const [key,value] of items)if(await get(name,key)===undefined){const blob=name==='values'?new Blob([JSON.stringify(value)],{type:'application/json'}):value;let result;
    if(name==='blobs'&&managed?.patchBase?.next===key){const rawOld=await get('blobs',managed.patchBase.previous);if(isTree(rawOld)){const old=await hydrateManifest(rawOld);result=await patchBlockTree(old,await storeTree(old),blob);}}
    prepared.push([name,key,result??await prepareBlockTree(blob)]);}
   for(const tree of [...trees,...importTrees]){
    const {key,manifest,blocks,lazyBackup}=tree;await verifyBlockTree(manifest);
    const isImport=importTrees.includes(tree);
    if(isImport&&!key.startsWith('tree:')&&!lazyBackup){
     const data=new Map(blocks);if(await blobDigest(await readBlockTree(manifest,k=>data.get(k)))!==key)throw Error('HASH_MISMATCH');
    }else if(key.startsWith('tree:')&&await treeKey(manifest)!==key)throw Error('HASH_MISMATCH');
    else if(!key.startsWith('tree:')&&!isImport)throw Error('HASH_MISMATCH');
    if(isImport&&!lazyBackup){
     const heads=new Map([...pieces(manifest.root)].map(p=>[p.head.key,p.head]));
     const seen=new Set();for(const [id,data] of blocks){const h=heads.get(id);if(seen.has(id)||!h||!(data instanceof Blob)||data.size!==h.length)throw Error('INVALID_DATA');if(await sha256(await data.arrayBuffer())!==h.hash)throw Error('HASH_MISMATCH');seen.add(id);}if(seen.size!==heads.size)throw Error('MISSING_DATA');
    }else if(blocks.length){
     const heads=new Map([...pieces(manifest.root)].map(p=>[p.head.key,p.head]));
     const seen=new Set();for(const [id,data] of blocks){const h=heads.get(id);if(seen.has(id)||!h||!(data instanceof Blob)||data.size!==h.length)throw Error('INVALID_DATA');if(await sha256(await data.arrayBuffer())!==h.hash)throw Error('HASH_MISMATCH');seen.add(id);}
    }
    if(lazyBackup&&(!isImport||blocks.length||!key.startsWith('tree:')&&!/^[a-f0-9]{64}$/.test(key)))throw fail('INVALID_LAZY_RESTORE');
    prepared.push(['blobs',key,{manifest,blocks,isImport,lazyBackup}]);
   }
   for(const [name,keys] of [['values',removeValues],['blobs',removeBlobs]])for(const key of keys){const old=await get(name,key);if(isTree(old))await treeBlockKeys(old,hash=>get('treeNodes',hash),retired);}
   if(retired.size){
    for(const [name,removed] of [['values',removeValues],['blobs',removeBlobs]]){
     const omit=new Set(removed),rows=await transact([name],'readonly',async s=>{const store=s(name),keys=await request(store.getAllKeys()),vals=await request(store.getAll());return keys.map((key,i)=>[key,vals[i]]);});
     for(const [key,value] of rows)if(!omit.has(key)&&isTree(value)){const used=await treeBlockKeys(value,hash=>get('treeNodes',hash));for(const k of used)retired.delete(k);}
    }
    for(const [, ,{manifest}] of prepared)for(const p of pieces(manifest.root))retired.delete(p.head.key);
   }
   const guarded=new Set(meta.managedPaths??[]);if(legacyDelta.length)for(const key of await transact(['managedFiles'],'readonly',s=>request(s('managedFiles').getAllKeys())))guarded.add(key);
   const measured=legacyDelta.filter(c=>!guarded.has(c.key)),legacyAmount=measured.length?await legacyMeter(measured,prepared,values):0;
   // Dehydrate each new tree into immutable content-addressed treeNodes records
   // in a single readonly transaction, stopping at already-persisted hashes (F06).
   const dehydratedPrepared=prepared.length?await transact(['treeNodes'],'readonly',async s=>{
    const tn=s('treeNodes'),out=[];
    const hasNodeInDB=async h=>nodeCache.has(h)||await request(tn.getKey(h))!==undefined;
    for(const [name,key,p] of prepared){
     const {stub,nodes}=await dehydrateBlockTree(p.manifest,hasNodeInDB);
     out.push([name,key,{...p,stub,nodes}]);
    }
    return out;
   }):[];
   let required=0;const charged=new Set(),verifiedExisting=new Set(),corruptExisting=new Set();
   // Imports can share a large number of fixed blocks with both current and
   // historical trees. Reserve only genuinely missing Data, and preserve any
   // corrupt resident source before replacing it with an exact verified copy.
   for(const [name,key,p] of dehydratedPrepared)for(const [id,b] of p.blocks)if(!charged.has(id)){
    charged.add(id);const existing=await get('blockData',id);
    if(name==='blobs'&&imported.has(key)){
     try{const current=existing??await loadBlock(id,{touch:false});if(current instanceof Blob&&current.size===b.size&&await sha256(await current.arrayBuffer())===await sha256(await b.arrayBuffer()))verifiedExisting.add(id);else if(existing)corruptExisting.add(id);}catch{if(existing)corruptExisting.add(id);}
    }
    if(!existing&&!verifiedExisting.has(id))required+=b.size;
   }await ensureSpace(required);
   // F05: Lock only the object stores actually needed by this mutation.
   const txSet=new Set(['metadata','managedFiles']);
   if(changes.length||managedUpdates.length||scopedCAS)txSet.add('objects');
   if(versions.length||removeVersions.length)txSet.add('versions');
   if(dehydratedPrepared.some(([n])=>n==='values')||removeValues.length||managedUpdates.length)txSet.add('values');
   if(dehydratedPrepared.some(([n])=>n==='blobs')||removeBlobs.length||trees.length||importTrees.length)txSet.add('blobs');
   if(dehydratedPrepared.length||trees.length||importTrees.length)txSet.add('treeNodes');
   if(dehydratedPrepared.length||retired.size||trees.length||importTrees.length){txSet.add('blockData');txSet.add('blockMeta');}
   if(managedUpdates.length||removeOrphanMemberVersions.length||removeValues.length){txSet.add('memberVersions');txSet.add('memberWork');}
   if(removeValues.length||importTrees.some(t=>t.lazyBackup))txSet.add('backups');
   const txStores=[...txSet];
   const publish=()=>transact(txStores,'readwrite',async s=>{
    const old=(await request(s('metadata').get('state')))??initial();
    const isScopedWorkOnly=scopedCAS&&old.generation!==expected&&!changes.length&&!versions.length&&!removeVersions.length&&!removeValues.length&&!removeBlobs.length&&!restoreTask&&managedUpdates.length===1&&managedUpdates[0].path===scopedCAS.path&&!legacyAmount&&!snapshot;
    let bumpedGeneration=expected+1;
    if(old.generation!==expected){
     if(!isScopedWorkOnly)throw Object.assign(Error('Local version changed'),{code:'REVISION_CONFLICT'});
     const currentFile=await request(s('managedFiles').get(scopedCAS.path));
     const currentProj=await request(s('objects').get(scopedCAS.path));
     if((currentFile?.revision??0)!==scopedCAS.expectedFileRevision||currentProj!==scopedCAS.expectedProjection){
      throw Object.assign(Error('Local version changed'),{code:'REVISION_CONFLICT'});
     }
     bumpedGeneration=old.generation+1;
    }
    if(restoreTask){const key='restore-task:'+restoreTask.id,os=s('metadata'),current=await request(os.get(key));if(current?.revision!==restoreTask.expected||current.runner!==restoreTask.task.runner)throw Object.assign(Error('RESTORE_TASK_CONFLICT'),{code:'RESTORE_TASK_CONFLICT'});os.put(restoreTask.task,key);}
    // Managed paths remain fenced after permanent deletion. Their global
    // revision records are structural projection history, not member history.
    const managedPaths=new Set([...(old.managedPaths??[]),...await request(s('managedFiles').getAllKeys())]);
    const owners=new Set(managedUpdates.map(m=>m.path));
    for(const [key] of changes)if(managedPaths.has(key)&&!owners.has(key))throw fail('MANAGED_FILE_IDENTITY_REQUIRED');
    for(const update of managedUpdates){
     const {path,file,versions:memberVersions=[],removeVersions:removeMemberVersions=[],deleteFile=false,putWork=[],removeWork=[]}=update;
     managedPaths.add(path);
     for(const v of memberVersions){if(update.restoreImport){const existing=await request(s('memberVersions').get(v.id));if(existing){const tuple=x=>[x.id,x.member,x.previous,x.before,x.value,x.sequence,x.time,x.nonce];if(JSON.stringify(tuple(existing))!==JSON.stringify(tuple(v)))throw Error('CORRUPT_MEMBER_VERSION');if(existing.metadataOnly&&!v.metadataOnly)s('memberVersions').put(v,v.id);continue;}}s('memberVersions').add(v,v.id);}
     for(const key of removeMemberVersions)s('memberVersions').delete(key);
     for(const [key,row] of putWork)s('memberWork').put(row,key);
     for(const key of removeWork)s('memberWork').delete(key);
     if(deleteFile)s('managedFiles').delete(path);else s('managedFiles').put(file,path);
    }
    for(const key of removeOrphanMemberVersions)s('memberVersions').delete(key);
    // Backup capture and pin updates do not always change generation. Recheck
    // pins at the same transaction as orphan payload deletion.
    if(removeValues.length){const removed=new Set(removeValues),captures=await request(s('backups').getAll());
     if(captures.some(b=>b.status==='WRITING'&&b.pins?.some(v=>removed.has(v))))throw fail('BACKUP_BUSY');
     for(const v of [...await request(s('memberVersions').getAll()),...await request(s('memberWork').getAll())])if(removed.has(v.value))throw fail('REFERENCED_VALUE');
    }
    const deletingBlocks=new Set(await request(s('metadata').get('orphan-deletes'))??[]);
    // Immutable content-addressed records: do not clone/write existing payloads.
    const installed=new Set();
    for(const [name,key,{manifest,stub,nodes,blocks,lazyBackup}] of dehydratedPrepared)if(name==='blobs'&&imported.has(key)||await request(s(name).getKey(key))===undefined){
     const restoring=name==='blobs'&&imported.has(key),heads=new Map();
     for(const [id] of blocks){if(!heads.size)for(const p of pieces(manifest.root))heads.set(p.head.key,p.head);break;}
     for(const [id,data] of blocks){
      if(deletingBlocks.has(id))throw fail('BLOCK_DELETE_IN_PROGRESS');
      const os=s('blockData'),ledger=s('blockMeta'),existing=await request(ledger.get(id)),resident=await request(os.getKey(id))!==undefined;
      if(existing){
       if(existing.size!==data.size||existing.hash!==heads.get(id).hash)throw Error('HASH_MISMATCH');
       if(restoring&&!installed.has(id)&&(!verifiedExisting.has(id)||!resident&&!existing.location)){
        if(corruptExisting.has(id)&&resident){const evidence='recovery-evidence:restore:'+crypto.randomUUID()+':'+id;s('metadata').add({data:await request(os.get(id)),meta:existing,createdAt:Date.now(),bytes:(await request(os.get(id)))?.size??0},evidence);}
        os.put(data,id);ledger.put(withResidentAt({...existing,location:null,alternateLocations:alternates(existing,null)}),id);
       }else if(!resident&&!existing.location)throw Error('MISSING_DATA');
       installed.add(id);continue;
      }
      os.add(data,id);ledger.add(withResidentAt({key:id,size:data.size,hash:heads.get(id).hash,kind:name==='blobs'?'data':'metadata',at:Date.now(),hits:0,location:null}),id);installed.add(id);
     }
     if(lazyBackup){
      const backed=await request(s('backups').get(lazyBackup.backupId)),mount=await request(s('metadata').get('local-folder'));
      if(backed?.status!=='VALID'||backed.mountId!==lazyBackup.mountId||backed.hash!==lazyBackup.hash||mount?.id!==lazyBackup.mountId||mount.binding!==lazyBackup.binding)throw fail('MOUNT_CHANGED');
      const covered=new Set(backed.availableBlocks),ledger=s('blockMeta'),os=s('blockData');
      for(const [id,h] of new Map([...pieces(manifest.root)].map(p=>[p.head.key,p.head]))){
       if(!covered.has(id)||deletingBlocks.has(id))throw fail('MISSING_BACKUP_DATA');
       const existing=await request(ledger.get(id));
       if(existing&&(existing.hash!==h.hash||existing.size!==h.length))throw fail('HASH_MISMATCH');
       if(await request(os.getKey(id))!==undefined)continue;
       const location={mountId:backed.mountId,pool:'backup',backupId:backed.id};
       ledger.put(withResidentAt({...existing,key:id,size:h.length,hash:h.hash,kind:'data',at:0,hits:0,location,alternateLocations:alternates(existing,location)}),id);
      }
     }
     const tn=s('treeNodes');
     for(const [h,n] of nodes)if(await request(tn.getKey(h))===undefined)tn.add(n,h);
     const restoredStub=lazyBackup&&!key.startsWith('tree:')?{...stub,deferredDigest:true}:stub;
     restoring?s(name).put(restoredStub,key):s(name).add(restoredStub,key);
    }
    for(const tree of [...trees,...importTrees]){
     const isImp=importTrees.includes(tree);
     const checkList=isImp?[...pieces(tree.manifest.root)].map(p=>[p.head.key,p.head]):tree.blocks.map(([id])=>[id,null]);
     let headMap;
     for(const [id,hRef] of checkList){
      const h=hRef??(headMap??=new Map([...pieces(tree.manifest.root)].map(p=>[p.head.key,p.head]))).get(id);
      const stored=await request(s('blockMeta').get(id));
      if(!stored||stored.hash!==h.hash||stored.size!==h.length)throw Error('HASH_MISMATCH');
      if(await request(s('blockData').getKey(id))===undefined&&!physicalLocations(stored).length)throw Error('MISSING_DATA');
     }
    }
    for(const [key,value] of changes)value===null?s('objects').delete(key):s('objects').put(value,key);
    for(const node of versions)s('versions').put(node,node.hash);
    for(const key of removeVersions)s('versions').delete(key);
    for(const key of removeValues)s('values').delete(key);
    for(const key of removeBlobs)s('blobs').delete(key);
    for(const key of retired){s('blockData').delete(key);s('blockMeta').delete(key);}
    for(const {path,file,deleteFile} of managedUpdates){
     const value=await request(s('objects').get(path));
     if(deleteFile||file.deletedAt!=null){if(value!==undefined)throw fail('INVALID_MAIN_PROJECTION');continue;}
     const main=file.members.find(m=>m.id===file.main&&m.deletedAt==null),version=main&&await request(s('memberVersions').get(main.head));
     if(!version||version.member!==main.id||typeof value!=='string'||version.value!==value||await request(s('values').getKey(value))===undefined)throw fail('INVALID_MAIN_PROJECTION');
    }
    const baseMeta=isScopedWorkOnly?old:meta;
    const next={...baseMeta,managedPaths:[...managedPaths],generation:bumpedGeneration};
    const extraDelta=legacyAmount+(isScopedWorkOnly&&scopedCAS?.meterDelta>0?scopedCAS.meterDelta:0);
    if(extraDelta)next.deltaMeter={...next.deltaMeter,committed:addCounter(next.deltaMeter?.committed,extraDelta),...(legacyAmount?{legacyCommitted:addCounter(next.deltaMeter?.legacyCommitted,legacyAmount)}:{})};
    const full=snapshot??(Array.isArray(old.full?.refs)?old.full:undefined);
    if(full){s('metadata').put(full,'full');next.full=snapshotDescriptor(full);}
    s('metadata').put(next,'state');
   });
   try{return await publish();}catch(e){if(e.name!=='QuotaExceededError')throw e;await evict(Math.max(required,1_000_000));return publish();}
  }
 });
 };
 });
}
