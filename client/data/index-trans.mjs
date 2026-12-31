// One private browser database per verified application principal. No network.
const stores=['objects','values','blobs','versions','metadata'];
const request=r=>new Promise((resolve,reject)=>{r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
const completed=tx=>new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error??Error('Transaction aborted'));tx.onerror=()=>{};});
const snapshotDescriptor=s=>({hash:s.hash,treeHash:s.treeHash,files:s.refs.length,size:new TextEncoder().encode(JSON.stringify(s)).length});
const initial=()=>({generation:0,head:null,main:'main',branches:{main:{head:null,state:'MAIN'}},full:null,depth:0});
export function openIndexTrans(scope,{indexedDB=globalThis.indexedDB}={}){
 if(typeof scope!=='string'||!scope||scope.length>256||!indexedDB)throw Error('Local persistence unavailable');
 const opening=indexedDB.open('cluster-code.local.v1.'+encodeURIComponent(scope),1);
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
 const entries=store=>transact([store],'readonly',async s=>{const os=s(store),[keys,values]=await Promise.all([request(os.getAllKeys()),request(os.getAll())]);return keys.map((k,i)=>[k,values[i]]);});
 resolve({
  close:()=>db.close(),
  get,entries,getMany:(store,keys)=>transact([store],'readonly',s=>Promise.all(keys.map(key=>request(s(store).get(key))))),keys:store=>transact([store],'readonly',s=>request(s(store).getAllKeys())),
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
  async page({prefix='',after=null,limit=50,generation,metadataOnly=false,signal}={}){
   if(typeof prefix!=='string'||after!==null&&(typeof after!=='string'||!after.startsWith(prefix))||!Number.isInteger(limit)||limit<1||limit>200)throw Error('Invalid page arguments');
   signal?.throwIfAborted();return transact(['objects','metadata','values'],'readonly',async s=>{
    const meta=(await request(s('metadata').get('state')))??initial();
    if(generation!==undefined&&generation!==meta.generation)throw Object.assign(Error('Local page changed'),{code:'REVISION_CONFLICT'});
    const range=IDBKeyRange.bound(after??prefix,prefix+'\uffff',after!==null);
    const rows=await new Promise((resolve,reject)=>{const items=[],r=s('objects').openCursor(range);r.onerror=()=>reject(r.error);r.onsuccess=()=>{if(signal?.aborted){reject(signal.reason);return;}const c=r.result;if(!c||items.length>=limit+1){resolve(items);return;}items.push([c.key,c.value]);c.continue();};});
    const selected=rows.slice(0,limit),values=metadataOnly?null:await Promise.all(selected.map(([,hash])=>request(s('values').get(hash))));
    if(values?.some(v=>v===undefined))throw Error('CORRUPT_VALUE');
    return {generation:meta.generation,head:meta.head,rows:selected.map(([path,hash],i)=>({path,hash,...(values?{value:values[i]}:{})})),nextCursor:rows.length>limit?selected.at(-1)[0]:null};
   });
  },
  // Separate per-block CAS; writing sync metadata never changes the workspace version.
  syncGet:path=>get('metadata','sync:'+path),
  async syncCAS(path,expected,next){
   return transact(['metadata'],'readwrite',async s=>{
    const store=s('metadata'),key='sync:'+path,old=await request(store.get(key));
    if((old?.generation??0)!==expected)throw Object.assign(Error('Sync record changed'),{code:'REVISION_CONFLICT'});
    const row={...next,generation:expected+1};store.put(row,key);return row;
   });
  },
  async measure({signal}={}){
   signal?.throwIfAborted();return transact(['blobs','values','metadata'],'readonly',async s=>{
    const sum=(name,size,range)=>new Promise((resolve,reject)=>{let bytes=0,count=0;const r=s(name).openCursor(range);r.onerror=()=>reject(r.error);r.onsuccess=()=>{if(signal?.aborted){reject(signal.reason);return;}const c=r.result;if(!c){resolve({bytes,count});return;}try{bytes+=size(c.value);count++;c.continue();}catch(e){reject(e);}};});
    const [blobs,values,sync]=await Promise.all([sum('blobs',b=>b.size),sum('values',v=>new TextEncoder().encode(JSON.stringify(v)).length),sum('metadata',v=>(v.local?.bytes?.length??0)+(v.pending?.bytes?.length??0),IDBKeyRange.bound('sync:','sync:\uffff'))]);return {blobBytes:blobs.bytes,encodedValueBytes:values.bytes,blobCount:blobs.count,valueCount:values.count,syncBlockBytes:sync.bytes,syncBlockCount:sync.count};
   });
  },
  async counts(){return transact(stores,'readonly',async s=>Object.fromEntries(await Promise.all(stores.map(async name=>[name,await request(s(name).count())]))));},
  async versionPrefix(prefix){return transact(['versions'],'readonly',s=>request(s('versions').getAll(IDBKeyRange.bound(prefix,prefix+'\uffff'),2)));},
  async versions({limit=100,before=Infinity,signal}={}){
   if(!Number.isInteger(limit)||limit<1||limit>200)throw RangeError('Invalid limit');
   return transact(['versions'],'readonly',s=>new Promise((ok,no)=>{signal?.throwIfAborted();const items=[],cursor=typeof before==='object'&&before!==null?before:null,r=s('versions').index('time').openCursor(cursor?IDBKeyRange.upperBound(cursor.time):Number.isFinite(before)?IDBKeyRange.upperBound(before,true):null,'prev');r.onerror=()=>no(r.error);r.onsuccess=()=>{if(signal?.aborted){no(signal.reason);return;}const c=r.result;if(!c||items.length>=limit){ok(items);return;}if(!cursor||c.key<cursor.time||c.primaryKey<cursor.hash)items.push(c.value);c.continue();};}));
  },
  async apply(expected,{meta,snapshot,changes=[],values=[],blobs=[],versions=[],removeVersions=[],removeValues=[],removeBlobs=[]}){
   return transact(stores,'readwrite',async s=>{
    const old=(await request(s('metadata').get('state')))??initial();
    if(old.generation!==expected)throw Object.assign(Error('Local version changed'),{code:'REVISION_CONFLICT'});
    // Immutable content-addressed records: do not clone/write existing payloads.
    for(const [name,items] of [['values',values],['blobs',blobs]]){
     const store=s(name);for(let i=0;i<items.length;i+=64)await Promise.all(items.slice(i,i+64).map(async ([key,value])=>{if(await request(store.getKey(key))===undefined)store.add(value,key);}));
    }
    for(const [key,value] of changes)value===null?s('objects').delete(key):s('objects').put(value,key);
    for(const node of versions)s('versions').put(node,node.hash);
    for(const key of removeVersions)s('versions').delete(key);
    for(const key of removeValues)s('values').delete(key);
    for(const key of removeBlobs)s('blobs').delete(key);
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
