// One private browser database per verified application principal. No network.
const stores=['objects','values','blobs','versions','metadata'];
const request=r=>new Promise((resolve,reject)=>{r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
const completed=tx=>new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error??Error('Transaction aborted'));tx.onerror=()=>{};});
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
  get,entries,keys:store=>transact([store],'readonly',s=>request(s(store).getAllKeys())),
  async state(){return transact(['objects','metadata'],'readonly',async s=>{
   const os=s('objects'),[keys,values,meta]=await Promise.all([request(os.getAllKeys()),request(os.getAll()),request(s('metadata').get('state'))]);
   return {meta:meta??initial(),refs:new Map(keys.map((k,i)=>[k,values[i]]))};
  });},
  async versions({limit=100,before=Infinity}={}){
   if(!Number.isInteger(limit)||limit<1||limit>200)throw RangeError('Invalid limit');
   return transact(['versions'],'readonly',s=>new Promise((ok,no)=>{const items=[],r=s('versions').index('time').openCursor(Number.isFinite(before)?IDBKeyRange.upperBound(before,true):null,'prev');r.onerror=()=>no(r.error);r.onsuccess=()=>{const c=r.result;if(!c||items.length>=limit){ok(items);return;}items.push(c.value);c.continue();};}));
  },
  async apply(expected,{meta,changes=[],values=[],blobs=[],versions=[],removeVersions=[],removeValues=[],removeBlobs=[]}){
   return transact(stores,'readwrite',async s=>{
    const old=(await request(s('metadata').get('state')))??initial();
    if(old.generation!==expected)throw Object.assign(Error('Local version changed'),{code:'REVISION_CONFLICT'});
    for(const [key,value] of values)s('values').put(value,key);
    for(const [key,value] of blobs)s('blobs').put(value,key);
    for(const [key,value] of changes)value===null?s('objects').delete(key):s('objects').put(value,key);
    for(const node of versions)s('versions').put(node,node.hash);
    for(const key of removeVersions)s('versions').delete(key);
    for(const key of removeValues)s('values').delete(key);
    for(const key of removeBlobs)s('blobs').delete(key);
    s('metadata').put({...meta,generation:expected+1},'state');
   });
  }
 });
 };
 });
}
