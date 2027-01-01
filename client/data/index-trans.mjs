import {sha256} from './stream.mjs';
import {prepareBlockTree,readBlockTree,pieces,verifyBlockTree,patchBlockTree,checkTreeKey,treeKey,verifyBlockPayloads} from './block-tree.mjs';
// One private browser database per verified application principal. No network.
const stores=['objects','values','blobs','versions','metadata','blockData','managedFiles','memberVersions','memberWork','blockMeta','backups'];
const request=r=>new Promise((resolve,reject)=>{r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
const completed=tx=>new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error??Error('Transaction aborted'));tx.onerror=()=>{};});
const snapshotDescriptor=s=>({hash:s.hash,treeHash:s.treeHash,files:s.refs.length,size:new TextEncoder().encode(JSON.stringify(s)).length});
const initial=()=>({generation:0,head:null,main:'main',branches:{main:{head:null,state:'MAIN'}},full:null,depth:0});
export function openIndexTrans(scope,{indexedDB=globalThis.indexedDB}={}){
 if(typeof scope!=='string'||!scope||scope.length>256||!indexedDB)throw Error('Local persistence unavailable');
 const opening=indexedDB.open('cluster-code.local.v1.'+encodeURIComponent(scope),4);
 opening.onupgradeneeded=event=>{
  const db=opening.result,tx=opening.transaction;for(const name of stores)if(!db.objectStoreNames.contains(name)){const store=db.createObjectStore(name);if(name==='versions')store.createIndex('time','time');}
  // V3 Data had no access ledger. Unknown historical access time is zero;
  // identity is inherited from immutable Heads, not an invented payload.
  if(event.oldVersion<4){
   const ledger=tx.objectStore('blockMeta');
   for(const name of ['values','blobs']){const cursor=tx.objectStore(name).openCursor();cursor.onsuccess=()=>{const row=cursor.result;if(!row)return;
    if(row.value?.schemaVersion===2)for(const p of pieces(row.value.root)){const h=p.head;ledger.put({key:h.key,hash:h.hash,size:h.length,kind:name==='blobs'?'data':'metadata',at:0,hits:0,location:null},h.key);}row.continue();};}
  }
 };
 return new Promise((resolve,reject)=>{
 opening.onerror=()=>reject(opening.error);opening.onblocked=()=>reject(Error('Local database upgrade blocked'));
 opening.onsuccess=()=>{const db=opening.result;db.onversionchange=()=>db.close();
 async function transact(names,mode,work,durability='strict'){
  const tx=mode==='readwrite'?db.transaction(names,mode,{durability}):db.transaction(names,mode),done=completed(tx);
  try{const result=await work(name=>tx.objectStore(name));await done;return result;}
  catch(e){try{tx.abort();}catch{}await done.catch(()=>{});throw e;}
 }
 const get=(store,key)=>transact([store],'readonly',s=>request(s(store).get(key)));
 const isTree=value=>value?.schemaVersion===2;
 let blockSource,evictionJob,lastEviction=null;
 const localBytes=rows=>rows.reduce((n,r)=>n+(r.location?0:r.size),0);
 const ordered=rows=>rows.filter(x=>x.kind==='data'&&!x.location).sort((a,b)=>a.at-b.at||a.key.localeCompare(b.key));
 const ledger=()=>transact(['blockMeta'],'readonly',s=>request(s('blockMeta').getAll()));
 const config=()=>get('metadata','cache-config');
 async function loadBlock(key,{touch=true}={}){
  const result=await transact(['blockData','blockMeta'],touch?'readwrite':'readonly',async s=>{
   const data=await request(s('blockData').get(key)),meta=await request(s('blockMeta').get(key));
   if(data&&touch&&meta?.kind==='data')s('blockMeta').put({...meta,at:Date.now(),hits:meta.hits+1},key);
   return {data,meta};
  },'relaxed');
  if(result.data)return result.data;
  if(!result.meta?.location)return undefined;
  if(!blockSource)throw Error('MOUNT_REQUIRED');
  const blob=await blockSource.read(result.meta);
  if(!(blob instanceof Blob)||blob.size!==result.meta.size||await sha256(await blob.arrayBuffer())!==result.meta.hash)throw Error('HASH_MISMATCH');
  if(touch)await transact(['blockMeta'],'readwrite',async s=>{const os=s('blockMeta'),current=await request(os.get(key));if(current?.location?.mountId===result.meta.location.mountId)os.put({...current,at:Date.now(),hits:current.hits+1},key);},'relaxed');
  return blob;
 }
 async function available(keys){
  return transact(['blockData','blockMeta'],'readonly',async s=>{const data=s('blockData'),meta=s('blockMeta');for(const key of keys){if(await request(data.getKey(key))!==undefined)continue;const row=await request(meta.get(key));if(!row?.location)return false;}return true;});
 }
 async function evict(bytes,{condition}={}){
  if(!Number.isSafeInteger(bytes)||bytes<0)throw Error('INVALID_CAPACITY');
  // Single connection serializes requests; other tabs recheck the oldest
  // remaining candidate and access generation in the publish transaction.
  if(evictionJob){await evictionJob;return evict(bytes,{condition});}
  evictionJob=(async()=>{
   let freed=0,moved=[],races=0;lastEviction={status:'running',requested:bytes,freed:0};
   try{
    while(freed<bytes){
     const candidates=ordered(await ledger()).filter(r=>!condition||condition(r));const row=candidates[0];
     if(!row)throw Error('INSUFFICIENT_CACHE_DATA');if(!blockSource)throw Error('MOUNT_REQUIRED');
     const data=await get('blockData',row.key);
     if(!(data instanceof Blob)){if(++races>12)throw Error('CACHE_CONFLICT');continue;}
     if(data.size!==row.size||await sha256(await data.arrayBuffer())!==row.hash)throw Error('HASH_MISMATCH');
     const location=await blockSource.write(row,data);
     if(!location?.mountId)throw Error('MOUNT_IDENTITY_MISMATCH');
     const verified=await blockSource.read({...row,location});
     if(!(verified instanceof Blob)||verified.size!==row.size||await sha256(await verified.arrayBuffer())!==row.hash)throw Error('HASH_MISMATCH');
     const published=await transact(['blockData','blockMeta'],'readwrite',async s=>{
      const os=s('blockMeta'),rows=await request(os.getAll()),first=ordered(rows).find(r=>!condition||condition(r)),current=await request(os.get(row.key));
      if(first?.key!==row.key||current.at!==row.at||current.hits!==row.hits||current.hash!==row.hash||current.location||await request(s('blockData').getKey(row.key))===undefined)return false;
      os.put({...current,location},row.key);s('blockData').delete(row.key);return true;
     });
     if(!published){if(++races>12)throw Error('CACHE_CONFLICT');continue;}races=0;freed+=row.size;moved.push(row.key);lastEviction={status:'running',requested:bytes,freed};
    }
    return lastEviction={status:'complete',requested:bytes,freed,moved};
   }catch(e){lastEviction={status:'blocked',requested:bytes,freed,moved,code:e.code??e.message??e.name};throw e;}
  })().finally(()=>{evictionJob=null;});return evictionJob;
 }
 async function cacheStatus(){
  const rows=await ledger(),configured=(await config())?.capacity??null;
  return {capacity:configured,localBytes:localBytes(rows),evictedBytes:rows.reduce((n,r)=>n+(r.location?r.size:0),0),candidates:ordered(rows).length,oldest:ordered(rows)[0]?.at??null,lastEviction,scope:'split-block-data-bytes'};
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
 async function manifest(key){const value=await get('blobs',key);if(isTree(value))return checkTreeKey(key,value);throw Error('CORRUPT_BLOB');}
 async function decode(store,value,key){if(!isTree(value)){if(store==='blobs'&&key?.startsWith('tree:')&&value!==undefined)throw Error('CORRUPT_BLOB');return value;}if(store==='blobs')await checkTreeKey(key,value);const blob=await storeTree(value);return store==='values'?JSON.parse(await blob.text()):blob;}
 async function readBlob(key,options){const value=await get('blobs',key);if(value===undefined)return value;if(value instanceof Blob){if(key.startsWith('tree:'))throw Error('CORRUPT_BLOB');if(!options)return value;const {start=0,end=value.size,signal}=options;signal?.throwIfAborted();if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<start||end>value.size)throw Error('INVALID_RANGE');return value.slice(start,end,value.type);}await checkTreeKey(key,value);return storeTree(value,options);}
 async function entries(store){const rows=await transact([store],'readonly',async s=>{const os=s(store),[keys,values]=await Promise.all([request(os.getAllKeys()),request(os.getAll())]);return keys.map((k,i)=>[k,values[i]]);});if(['values','blobs'].includes(store))for(const row of rows)row[1]=await decode(store,row[1],row[0]);return rows;}
 async function getMany(store,keys){const rows=await transact([store],'readonly',s=>Promise.all(keys.map(key=>request(s(store).get(key)))));if(['values','blobs'].includes(store))for(let i=0;i<rows.length;i++)rows[i]=await decode(store,rows[i],keys[i]);return rows;}
 resolve({
  close:()=>db.close(),
  setBlockSource:source=>{blockSource=source;},cacheStatus,setCapacity,cleanIdle,evict,
  getMount:()=>get('metadata','local-folder'),
  async localDevice(){return transact(['metadata'],'readwrite',async s=>{const os=s('metadata');let id=await request(os.get('local-device'));if(!id){id=crypto.randomUUID();os.add(id,'local-device');}return id;});},
  async managedPins(){return transact(['memberVersions','memberWork','backups'],'readonly',async s=>{const versions=await request(s('memberVersions').getAll()),work=await request(s('memberWork').getAll()),backups=await request(s('backups').getAll());return [...new Set([...versions,...work].map(v=>v.value).concat(backups.filter(b=>b.status==='WRITING').flatMap(b=>b.pins)))];});},
  readBlock:key=>loadBlock(key,{touch:false}),
  async managedOverview(){return transact(['managedFiles','memberVersions'],'readonly',async s=>{
   const os=s('managedFiles'),[keys,files]=await Promise.all([request(os.getAllKeys()),request(os.getAll())]),rows=[];
   for(let i=0;i<keys.length;i++){const f=files[i],members=[];for(const m of f.members){const v=await request(s('memberVersions').get(m.head));if(!v||v.member!==m.id)throw Error('CORRUPT_MEMBER_VERSION');members.push({id:m.id,value:v.value,head:v.id});}rows.push({path:'cluster/local/'+keys[i],id:f.id,main:f.main,members});}
   return rows;
  });},
  async captureBackup({id,kind,includeDirty=false,automatic=false,time=Date.now()}){
   return transact(['metadata','managedFiles','memberVersions','memberWork','backups'],'readwrite',async s=>{
    const os=s('backups'),records=await request(os.getAll());
    const active=records.find(b=>b.status==='WRITING'&&b.expires>time);if(active)throw Error('BACKUP_BUSY');
    for(const b of records.filter(b=>b.status==='WRITING'))os.put({...b,status:'FAILED',code:'INTERRUPTED',pins:[]},b.id);
    const full=records.filter(b=>b.status==='VALID'&&b.kind==='FULL').sort((a,b)=>b.time-a.time||b.id.localeCompare(a.id))[0];
    if(kind==='DIFF'&&!full){if(!automatic)throw Error('FULL_BACKUP_REQUIRED');kind='FULL';}
    const files=s('managedFiles'),[keys,values]=await Promise.all([request(files.getAllKeys()),request(files.getAll())]),docs=[],pins=new Set();
    for(let i=0;i<keys.length;i++){
     const file=values[i],members=[];
     for(const m of file.members){const version=await request(s('memberVersions').get(m.head));if(!version||version.member!==m.id)throw Error('CORRUPT_MEMBER_VERSION');pins.add(version.value);
      let source=null;if(m.source){source=await request(s('memberVersions').get(m.source.version));if(!source||source.member!==m.source.member)throw Error('CORRUPT_SOURCE_VERSION');pins.add(source.value);}
      members.push({id:m.id,createdAt:m.createdAt,version,source:m.source,sourceVersion:source});
     }
     docs.push({path:'cluster/local/'+keys[i],id:file.id,main:file.main,members});
    }
    const dirty=includeDirty?(await request(s('memberWork').getAll())).map(w=>({path:'cluster/local/'+w.path,member:w.member,base:w.base,value:w.value,revision:w.revision,time:w.time})):[];for(const w of dirty){pins.add(w.value);const base=await request(s('memberVersions').get(w.base));if(!base||base.member!==w.member)throw Error('CORRUPT_MEMBER_VERSION');w.baseVersion=base;pins.add(base.value);}
    const meta=(await request(s('metadata').get('state')))??initial(),counter=meta.deltaMeter?.committed??'0';
    const record={id,kind,base:kind==='DIFF'?full.id:null,time,counter,includeDirty,scope:'managed-documents',status:'WRITING',expires:time+600_000,pins:[...pins]};
    os.add(record,id);return {record,docs,dirty};
   });
  },
  async touchBackup(id){return transact(['backups'],'readwrite',async s=>{const os=s('backups'),b=await request(os.get(id));if(b?.status!=='WRITING')throw Error('BACKUP_EXPIRED');os.put({...b,expires:Date.now()+600_000},id);});},
  async failBackup(id,code){return transact(['backups'],'readwrite',async s=>{const os=s('backups'),b=await request(os.get(id));if(b?.status==='WRITING')os.put({...b,pins:[],status:'FAILED',code},id);});},
  async publishBackup(id,published){
   return transact(['metadata','backups'],'readwrite',async s=>{
    const os=s('backups'),b=await request(os.get(id));if(b?.status!=='WRITING'||b.expires<Date.now())throw Error('BACKUP_EXPIRED');
    const metadata=s('metadata'),meta=(await request(metadata.get('state')))??initial(),meter={...meta.deltaMeter};
    if(b.kind==='FULL'||b.base)meter.diffBaseline=b.counter;if(b.kind==='FULL')meter.fullBaseline=b.counter;
    const result={...b,...published,pins:[],status:'VALID'};os.put(result,id);metadata.put({...meta,deltaMeter:meter,generation:meta.generation+1},'state');return result;
   });
  },
  async pinBackupRead(ids,token,{release=false}={}){
   return transact(['backups'],'readwrite',async s=>{const os=s('backups'),now=Date.now();for(const id of ids){const b=await request(os.get(id));if(!b||!release&&b.status!=='VALID')throw Error('BACKUP_NOT_VALID');const readers=Object.fromEntries(Object.entries(b.readers??{}).filter(([,expires])=>expires>now));if(release)delete readers[token];else readers[token]=now+600_000;os.put({...b,readers},id);}});
  },
  async beginBackupDelete(id){
   return transact(['backups'],'readwrite',async s=>{
    const os=s('backups'),records=await request(os.getAll()),target=records.find(b=>b.id===id),now=Date.now();if(!target||!['VALID','DELETING'].includes(target.status))throw Error('BACKUP_NOT_VALID');
    const valid=records.filter(b=>b.status==='VALID').sort((a,b)=>b.time-a.time||b.id.localeCompare(a.id)),full=valid.find(b=>b.kind==='FULL'),latestDiff=valid.find(b=>b.kind==='DIFF'&&b.base===full?.id);
    if(id===full?.id||id===latestDiff?.id)throw Error('MINIMUM_BACKUP_PROTECTED');
    const group=target.kind==='FULL'?[...records.filter(b=>b.base===id&&['VALID','DELETING'].includes(b.status)),target]:[target];
    if(records.some(b=>b.status==='WRITING'&&b.expires>now&&group.some(g=>g.id===b.base))||group.some(b=>Object.values(b.readers??{}).some(t=>t>now)))throw Error('BACKUP_BUSY');
    for(const b of group)os.put({...b,status:'DELETING'},b.id);return group;
   });
  },
  async finishBackupDelete(id){return transact(['backups'],'readwrite',async s=>{const os=s('backups'),b=await request(os.get(id));if(b?.status!=='DELETING')throw Error('BACKUP_NOT_DELETING');os.put({...b,status:'DELETED'},id);});},
  async backupRetention(settings){
   const defaults={bytes:500_000_000,days:null,groups:null};
   if(settings===undefined)return {...defaults,...await get('metadata','backup-retention')};
   const next={...defaults,...await get('metadata','backup-retention'),...settings};
   for(const key of ['bytes','days','groups'])if(next[key]!==null&&(!Number.isSafeInteger(next[key])||next[key]<1))throw Error('INVALID_RETENTION');
   await transact(['metadata'],'readwrite',s=>{s('metadata').put(next,'backup-retention');});return next;
  },
  listBackups:()=>transact(['backups'],'readonly',s=>request(s('backups').getAll())),getBackup:id=>get('backups',id),
  async claimMountPrompt(id){return transact(['metadata'],'readwrite',async s=>{const os=s('metadata'),current=await request(os.get('local-folder'));if(current?.id!==id||current.prompted)return false;os.put({...current,prompted:true},'local-folder');return true;});},
  async clearMountPrompt(id){return transact(['metadata'],'readwrite',async s=>{const os=s('metadata'),current=await request(os.get('local-folder'));if(current?.id===id&&current.prompted)os.put({...current,prompted:false},'local-folder');});},
  async setMount(expected,record){return transact(['metadata'],'readwrite',async s=>{const os=s('metadata'),current=await request(os.get('local-folder'));if((current?.id??null)!==expected)throw Object.assign(Error('MOUNT_CONFLICT'),{code:'MOUNT_CONFLICT'});os.put(record,'local-folder');});},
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
  async apply(expected,{meta,snapshot,changes=[],values=[],blobs=[],versions=[],removeVersions=[],removeValues=[],removeBlobs=[],managed,trees=[]}){
   // Hash and split outside the IndexedDB write transaction. Deduplication
   // is rechecked inside the actual atomic commit below.
   const prepared=[],retired=new Set();
   for(const [name,items] of [['values',values],['blobs',blobs]])for(const [key,value] of items)if(await get(name,key)===undefined){const blob=name==='values'?new Blob([JSON.stringify(value)],{type:'application/json'}):value;let result;
    if(name==='blobs'&&managed?.patchBase?.next===key){const old=await get('blobs',managed.patchBase.previous);if(isTree(old))result=await patchBlockTree(old,await storeTree(old),blob);}
    prepared.push([name,key,result??await prepareBlockTree(blob)]);}
   for(const tree of trees){
    const {key,manifest,blocks}=tree;await verifyBlockTree(manifest);if(await treeKey(manifest)!==key)throw Error('HASH_MISMATCH');
    const heads=new Map([...pieces(manifest.root)].map(p=>[p.head.key,p.head]));
    const seen=new Set();for(const [id,data] of blocks){const h=heads.get(id);if(seen.has(id)||!h||!(data instanceof Blob)||data.size!==h.length)throw Error('INVALID_DATA');if(await sha256(await data.arrayBuffer())!==h.hash)throw Error('HASH_MISMATCH');seen.add(id);}
    // New Data is hashed again before publication; immutable inherited Data
    // is validated when accessed, and existence rechecked in the transaction.
    prepared.push(['blobs',key,{manifest,blocks}]);
   }
   for(const [name,keys] of [['values',removeValues],['blobs',removeBlobs]])for(const key of keys){const old=await get(name,key);if(isTree(old)){await verifyBlockTree(old);for(const piece of pieces(old.root))retired.add(piece.head.key);}}
   if(retired.size){
    for(const [name,removed] of [['values',removeValues],['blobs',removeBlobs]]){
     const omit=new Set(removed),rows=await transact([name],'readonly',async s=>{const store=s(name),keys=await request(store.getAllKeys()),values=await request(store.getAll());return keys.map((key,i)=>[key,values[i]]);});
     for(const [key,value] of rows)if(!omit.has(key)&&isTree(value)){await verifyBlockTree(value);for(const p of pieces(value.root))retired.delete(p.head.key);}
    }
    for(const [, ,{manifest}] of prepared)for(const p of pieces(manifest.root))retired.delete(p.head.key);
   }
   const required=prepared.reduce((n,[,,p])=>n+p.blocks.reduce((m,[,b])=>m+b.size,0),0);await ensureSpace(required);
   const publish=()=>transact(stores,'readwrite',async s=>{
    const old=(await request(s('metadata').get('state')))??initial();
    if(old.generation!==expected)throw Object.assign(Error('Local version changed'),{code:'REVISION_CONFLICT'});
    // Managed MAIN projections may not be altered by legacy stage/restore/
    // branch operations. All member metadata shares this generation CAS.
    for(const [key] of changes)if(await request(s('managedFiles').getKey(key))!==undefined&&managed?.path!==key)throw Object.assign(Error('MANAGED_FILE_IDENTITY_REQUIRED'),{code:'MANAGED_FILE_IDENTITY_REQUIRED'});
    if(managed){
     const {path,file,versions:memberVersions=[],putWork=[],removeWork=[]}=managed;
     for(const v of memberVersions)s('memberVersions').add(v,v.id);
     for(const [key,row] of putWork)s('memberWork').put(row,key);
     for(const key of removeWork)s('memberWork').delete(key);
     s('managedFiles').put(file,path);
    }
    // Immutable content-addressed records: do not clone/write existing payloads.
    for(const [name,key,{manifest,blocks}] of prepared)if(await request(s(name).getKey(key))===undefined){
     const heads=new Map([...pieces(manifest.root)].map(p=>[p.head.key,p.head]));
     for(const [id,data] of blocks){s('blockData').add(data,id);s('blockMeta').add({key:id,size:data.size,hash:heads.get(id).hash,kind:name==='blobs'?'data':'metadata',at:Date.now(),hits:0,location:null},id);}
     s(name).add(manifest,key);
    }
    for(const {manifest} of trees){const heads=new Map([...pieces(manifest.root)].map(p=>[p.head.key,p.head]));for(const [id,h] of heads){const stored=await request(s('blockMeta').get(id));if(!stored||stored.hash!==h.hash||stored.size!==h.length)throw Error('HASH_MISMATCH');if(await request(s('blockData').getKey(id))===undefined&&!stored.location)throw Error('MISSING_DATA');}}
    for(const [key,value] of changes)value===null?s('objects').delete(key):s('objects').put(value,key);
    for(const node of versions)s('versions').put(node,node.hash);
    for(const key of removeVersions)s('versions').delete(key);
    for(const key of removeValues)s('values').delete(key);
    for(const key of removeBlobs)s('blobs').delete(key);
    for(const key of retired){s('blockData').delete(key);s('blockMeta').delete(key);}
    if(managed){const {path,file}=managed,main=file.members.find(m=>m.id===file.main),version=main&&await request(s('memberVersions').get(main.head)),value=await request(s('objects').get(path));if(!version||version.member!==main.id||typeof value!=='string'||version.value!==value||await request(s('values').getKey(value))===undefined)throw Object.assign(Error('INVALID_MAIN_PROJECTION'),{code:'INVALID_MAIN_PROJECTION'});}
    const next={...meta,generation:expected+1};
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
