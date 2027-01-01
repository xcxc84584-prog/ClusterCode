import {sha256} from './stream.mjs';
import {prepareBlockTree,readBlockTree,pieces,verifyBlockTree,patchBlockTree,checkTreeKey,treeKey,verifyBlockPayloads} from './block-tree.mjs';
// One private browser database per verified application principal. No network.
const stores=['objects','values','blobs','versions','metadata','blockData','managedFiles','memberVersions','memberWork'];
const request=r=>new Promise((resolve,reject)=>{r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
const completed=tx=>new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error??Error('Transaction aborted'));tx.onerror=()=>{};});
const snapshotDescriptor=s=>({hash:s.hash,treeHash:s.treeHash,files:s.refs.length,size:new TextEncoder().encode(JSON.stringify(s)).length});
const initial=()=>({generation:0,head:null,main:'main',branches:{main:{head:null,state:'MAIN'}},full:null,depth:0});
export function openIndexTrans(scope,{indexedDB=globalThis.indexedDB}={}){
 if(typeof scope!=='string'||!scope||scope.length>256||!indexedDB)throw Error('Local persistence unavailable');
 const opening=indexedDB.open('cluster-code.local.v1.'+encodeURIComponent(scope),3);
 opening.onupgradeneeded=()=>{const db=opening.result;for(const name of stores)if(!db.objectStoreNames.contains(name)){const store=db.createObjectStore(name);if(name==='versions')store.createIndex('time','time');}};
 return new Promise((resolve,reject)=>{
 opening.onerror=()=>reject(opening.error);opening.onblocked=()=>reject(Error('Local database upgrade blocked'));
 opening.onsuccess=()=>{const db=opening.result;db.onversionchange=()=>db.close();
 async function transact(names,mode,work){
  const tx=mode==='readwrite'?db.transaction(names,mode,{durability:'strict'}):db.transaction(names,mode),done=completed(tx);
  try{const result=await work(name=>tx.objectStore(name));await done;return result;}
  catch(e){try{tx.abort();}catch{}await done.catch(()=>{});throw e;}
 }
 const get=(store,key)=>transact([store],'readonly',s=>request(s(store).get(key)));
 const isTree=value=>value?.schemaVersion===2;
 const loadBlock=key=>get('blockData',key);
 const storeTree=(value,options)=>readBlockTree(value,loadBlock,options);
 async function manifest(key){const value=await get('blobs',key);if(isTree(value))return checkTreeKey(key,value);throw Error('CORRUPT_BLOB');}
 async function decode(store,value,key){if(!isTree(value)){if(store==='blobs'&&key?.startsWith('tree:')&&value!==undefined)throw Error('CORRUPT_BLOB');return value;}if(store==='blobs')await checkTreeKey(key,value);const blob=await storeTree(value);return store==='values'?JSON.parse(await blob.text()):blob;}
 async function readBlob(key,options){const value=await get('blobs',key);if(value===undefined)return value;if(value instanceof Blob){if(key.startsWith('tree:'))throw Error('CORRUPT_BLOB');if(!options)return value;const {start=0,end=value.size,signal}=options;signal?.throwIfAborted();if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<start||end>value.size)throw Error('INVALID_RANGE');return value.slice(start,end,value.type);}await checkTreeKey(key,value);return storeTree(value,options);}
 async function entries(store){const rows=await transact([store],'readonly',async s=>{const os=s(store),[keys,values]=await Promise.all([request(os.getAllKeys()),request(os.getAll())]);return keys.map((k,i)=>[k,values[i]]);});if(['values','blobs'].includes(store))for(const row of rows)row[1]=await decode(store,row[1],row[0]);return rows;}
 async function getMany(store,keys){const rows=await transact([store],'readonly',s=>Promise.all(keys.map(key=>request(s(store).get(key)))));if(['values','blobs'].includes(store))for(let i=0;i<rows.length;i++)rows[i]=await decode(store,rows[i],keys[i]);return rows;}
 resolve({
  close:()=>db.close(),
  getMount:()=>get('metadata','local-folder'),
  async localDevice(){return transact(['metadata'],'readwrite',async s=>{const os=s('metadata');let id=await request(os.get('local-device'));if(!id){id=crypto.randomUUID();os.add(id,'local-device');}return id;});},
  async managedPins(){return transact(['memberVersions','memberWork'],'readonly',async s=>{const versions=await request(s('memberVersions').getAll()),work=await request(s('memberWork').getAll());return [...new Set([...versions,...work].map(v=>v.value))];});},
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
   for(let i=0;i<keys.length;i+=128){signal?.throwIfAborted();const rows=await transact(['blockData'],'readonly',s=>Promise.all(keys.slice(i,i+128).map(k=>request(s('blockData').getKey(k)))));if(rows.some(k=>k===undefined))throw Error('MISSING_DATA');}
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
   return transact(stores,'readwrite',async s=>{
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
    for(const [name,key,{manifest,blocks}] of prepared)if(await request(s(name).getKey(key))===undefined){for(const [id,data] of blocks)s('blockData').add(data,id);s(name).add(manifest,key);}
    for(const {manifest} of trees)for(const id of new Set([...pieces(manifest.root)].map(p=>p.head.key)))if(await request(s('blockData').getKey(id))===undefined)throw Error('MISSING_DATA');
    for(const [key,value] of changes)value===null?s('objects').delete(key):s('objects').put(value,key);
    for(const node of versions)s('versions').put(node,node.hash);
    for(const key of removeVersions)s('versions').delete(key);
    for(const key of removeValues)s('values').delete(key);
    for(const key of removeBlobs)s('blobs').delete(key);
    for(const key of retired)s('blockData').delete(key);
    if(managed){const {path,file}=managed,main=file.members.find(m=>m.id===file.main),version=main&&await request(s('memberVersions').get(main.head)),value=await request(s('objects').get(path));if(!version||version.member!==main.id||typeof value!=='string'||version.value!==value||await request(s('values').getKey(value))===undefined)throw Object.assign(Error('INVALID_MAIN_PROJECTION'),{code:'INVALID_MAIN_PROJECTION'});}
    const next={...meta,generation:expected+1};
    const full=snapshot??(Array.isArray(old.full?.refs)?old.full:undefined);
    if(full){s('metadata').put(full,'full');next.full=snapshotDescriptor(full);}
    s('metadata').put(next,'state');
   });
  }
 });
 };
 });
}
