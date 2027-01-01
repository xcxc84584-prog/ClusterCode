import {prepareBlockTree,readBlockTree,pieces,verifyBlockTree} from './block-tree.mjs';
// One private browser database per verified application principal. No network.
const stores=['objects','values','blobs','versions','metadata','blockData'];
const request=r=>new Promise((resolve,reject)=>{r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
const completed=tx=>new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error??Error('Transaction aborted'));tx.onerror=()=>{};});
const snapshotDescriptor=s=>({hash:s.hash,treeHash:s.treeHash,files:s.refs.length,size:new TextEncoder().encode(JSON.stringify(s)).length});
const initial=()=>({generation:0,head:null,main:'main',branches:{main:{head:null,state:'MAIN'}},full:null,depth:0});
export function openIndexTrans(scope,{indexedDB=globalThis.indexedDB}={}){
 if(typeof scope!=='string'||!scope||scope.length>256||!indexedDB)throw Error('Local persistence unavailable');
 const opening=indexedDB.open('cluster-code.local.v1.'+encodeURIComponent(scope),2);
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
 const storeTree=(value,options)=>readBlockTree(value,key=>get('blockData',key),options);
 async function decode(store,value){if(!isTree(value))return value;const blob=await storeTree(value);return store==='values'?JSON.parse(await blob.text()):blob;}
 async function readBlob(key,options){const value=await get('blobs',key);if(value===undefined)return value;if(value instanceof Blob){if(!options)return value;const {start=0,end=value.size,signal}=options;signal?.throwIfAborted();if(!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start<0||end<start||end>value.size)throw Error('INVALID_RANGE');return value.slice(start,end,value.type);}return storeTree(value,options);}
 async function entries(store){const rows=await transact([store],'readonly',async s=>{const os=s(store),[keys,values]=await Promise.all([request(os.getAllKeys()),request(os.getAll())]);return keys.map((k,i)=>[k,values[i]]);});if(['values','blobs'].includes(store))for(const row of rows)row[1]=await decode(store,row[1]);return rows;}
 async function getMany(store,keys){const rows=await transact([store],'readonly',s=>Promise.all(keys.map(key=>request(s(store).get(key)))));if(['values','blobs'].includes(store))for(let i=0;i<rows.length;i++)rows[i]=await decode(store,rows[i]);return rows;}
 resolve({
  close:()=>db.close(),
  getMount:()=>get('metadata','local-folder'),
  async claimMountPrompt(id){return transact(['metadata'],'readwrite',async s=>{const os=s('metadata'),current=await request(os.get('local-folder'));if(current?.id!==id||current.prompted)return false;os.put({...current,prompted:true},'local-folder');return true;});},
  async clearMountPrompt(id){return transact(['metadata'],'readwrite',async s=>{const os=s('metadata'),current=await request(os.get('local-folder'));if(current?.id===id&&current.prompted)os.put({...current,prompted:false},'local-folder');});},
  async setMount(expected,record){return transact(['metadata'],'readwrite',async s=>{const os=s('metadata'),current=await request(os.get('local-folder'));if((current?.id??null)!==expected)throw Object.assign(Error('MOUNT_CONFLICT'),{code:'MOUNT_CONFLICT'});os.put(record,'local-folder');});},
  get:async(store,key)=>['values','blobs'].includes(store)?decode(store,await get(store,key)):get(store,key),readBlobRange:readBlob,entries,getMany,keys:store=>transact([store],'readonly',s=>request(s(store).getAllKeys())),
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
  async apply(expected,{meta,snapshot,changes=[],values=[],blobs=[],versions=[],removeVersions=[],removeValues=[],removeBlobs=[]}){
   // Hash and split outside the IndexedDB write transaction. Deduplication
   // is rechecked inside the actual atomic commit below.
   const prepared=[],retired=[];
   for(const [name,items] of [['values',values],['blobs',blobs]])for(const [key,value] of items)if(await get(name,key)===undefined){const blob=name==='values'?new Blob([JSON.stringify(value)],{type:'application/json'}):value;prepared.push([name,key,await prepareBlockTree(blob)]);}
   for(const [name,keys] of [['values',removeValues],['blobs',removeBlobs]])for(const key of keys){const old=await get(name,key);if(isTree(old)){await verifyBlockTree(old);for(const piece of pieces(old.root))retired.push(piece.head.key);}}
   return transact(stores,'readwrite',async s=>{
    const old=(await request(s('metadata').get('state')))??initial();
    if(old.generation!==expected)throw Object.assign(Error('Local version changed'),{code:'REVISION_CONFLICT'});
    // Immutable content-addressed records: do not clone/write existing payloads.
    for(const [name,key,{manifest,blocks}] of prepared)if(await request(s(name).getKey(key))===undefined){for(const [id,data] of blocks)s('blockData').add(data,id);s(name).add(manifest,key);}
    for(const [key,value] of changes)value===null?s('objects').delete(key):s('objects').put(value,key);
    for(const node of versions)s('versions').put(node,node.hash);
    for(const key of removeVersions)s('versions').delete(key);
    for(const key of removeValues)s('values').delete(key);
    for(const key of removeBlobs)s('blobs').delete(key);
    for(const key of retired)s('blockData').delete(key);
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
