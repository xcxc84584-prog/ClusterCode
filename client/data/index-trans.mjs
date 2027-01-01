// One private browser database per verified application principal. No network.
// Schema remains version 1 with 5 stores; secondary chronological message and file
// indexes live under metadata keys ('idx:msg:...', 'idx:file:...') and durable
// outbox items live under 'outbox:...' so objects counts stay exact.
const stores=['objects','values','blobs','versions','metadata'];
const request=r=>new Promise((resolve,reject)=>{r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error);});
const completed=tx=>new Promise((resolve,reject)=>{
  tx.oncomplete=resolve;
  tx.onabort=()=>reject(tx.error??Error('Transaction aborted'));
  tx.onerror=()=>{};
});
const snapshotDescriptor=s=>({
  hash:s.hash,
  treeHash:s.treeHash,
  files:s.refs.length,
  size:new TextEncoder().encode(JSON.stringify(s)).length
});
const initial=()=>({
  generation:0,
  head:null,
  main:'main',
  branches:{main:{head:null,state:'MAIN'}},
  full:null,
  depth:0
});
const padOrder=n=>String(Math.max(0,Number.isSafeInteger(n)?n:0)).padStart(16,'0');

function unwrapTag(data,tag){
  if(!Array.isArray(data)||data[0]!=='object'||!Array.isArray(data[1]))return null;
  const row=data[1].find(([k])=>k===tag);
  return row?row[1]:null;
}

function readScalar(node){
  if(!Array.isArray(node))return undefined;
  if(node[0]==='scalar')return node[1];
  return undefined;
}

function readStringArray(node){
  if(!Array.isArray(node)||node[0]!=='array'||!Array.isArray(node[1]))return [];
  return node[1].map(readScalar).filter(v=>typeof v==='string');
}

function buildMetaIndex(key,encodedValue,hash){
  const parts=key.split('/');
  if(parts[0]!=='chat'||parts.length!==4)return null;
  const [,room,kind,rawId]=parts;
  if(kind==='messages'){
    const order=readScalar(unwrapTag(encodedValue,'timestamp'))??readScalar(unwrapTag(encodedValue,'persistOrder'));
    const id=readScalar(unwrapTag(encodedValue,'id'))??decodeURIComponent(rawId);
    const favorite=Boolean(readScalar(unwrapTag(encodedValue,'favorite')));
    const text=String(readScalar(unwrapTag(encodedValue,'text'))??'');
    const fileIds=readStringArray(unwrapTag(encodedValue,'files'));
    return {
      idxKey:'idx:msg:'+room+':'+padOrder(order)+'~'+rawId,
      mapKey:'idxmap:'+key,
      record:{
        path:key,
        hash,
        id,
        room:decodeURIComponent(room)==='~draft'?null:decodeURIComponent(room),
        order:Number.isSafeInteger(order)?order:0,
        favorite,
        hasFiles:fileIds.length>0,
        fileIds,
        searchText:text.slice(0,240).toLowerCase()
      }
    };
  }
  if(kind==='files'){
    const id=readScalar(unwrapTag(encodedValue,'id'))??decodeURIComponent(rawId);
    const name=String(readScalar(unwrapTag(encodedValue,'name'))??id);
    const favorite=Boolean(readScalar(unwrapTag(encodedValue,'favorite')));
    const blobNode=unwrapTag(encodedValue,'file');
    const mime=Array.isArray(blobNode)&&blobNode[0]==='blob'?String(blobNode[2]??''):'';
    return {
      idxKey:'idx:file:'+room+':'+rawId,
      mapKey:'idxmap:'+key,
      record:{
        path:key,
        hash,
        id,
        room:decodeURIComponent(room)==='~draft'?null:decodeURIComponent(room),
        name,
        mime,
        favorite,
        searchText:name.toLowerCase()
      }
    };
  }
  return null;
}

export function openIndexTrans(scope,{indexedDB=globalThis.indexedDB}={}){
  if(typeof scope!=='string'||!scope||scope.length>256||!indexedDB){
    throw Error('Local persistence unavailable');
  }
  const opening=indexedDB.open('cluster-code.local.v1.'+encodeURIComponent(scope),1);
  opening.onupgradeneeded=()=>{
    const db=opening.result;
    for(const name of stores){
      if(!db.objectStoreNames.contains(name)){
        const store=db.createObjectStore(name);
        if(name==='versions')store.createIndex('time','time');
      }
    }
  };
  return new Promise((resolve,reject)=>{
    opening.onerror=()=>reject(opening.error);
    opening.onblocked=()=>reject(Error('Local database upgrade blocked'));
    opening.onsuccess=()=>{
      const db=opening.result;
      db.onversionchange=()=>db.close();

      async function transact(names,mode,work){
        const tx=mode==='readwrite'?db.transaction(names,mode,{durability:'strict'}):db.transaction(names,mode);
        const done=completed(tx);
        try{
          const result=await work(name=>tx.objectStore(name));
          await done;
          return result;
        }catch(e){
          try{tx.abort();}catch{}
          await done.catch(()=>{});
          throw e;
        }
      }

      const get=(store,key)=>transact([store],'readonly',s=>request(s(store).get(key)));
      const entries=store=>transact([store],'readonly',async s=>{
        const os=s(store);
        const [keys,vals]=await Promise.all([request(os.getAllKeys()),request(os.getAll())]);
        return keys.map((k,i)=>[k,vals[i]]);
      });

      resolve({
        storagePreferencesGet:()=>get('metadata','storage:preferences'),
        storagePreferencesPatch:patch=>transact(['metadata'],'readwrite',async s=>{
          const store=s('metadata'),key='storage:preferences';
          const next={...await request(store.get(key)),...patch};
          await request(store.put(next,key));return next;
        }),
        close:()=>db.close(),
        get,
        entries,
        getMany:(store,keys)=>transact([store],'readonly',s=>Promise.all(keys.map(key=>request(s(store).get(key))))),
        keys:store=>transact([store],'readonly',s=>request(s(store).getAllKeys())),

        async state({keys,prefix,signal,metadataOnly=false,includeSnapshot=false}={}){
          signal?.throwIfAborted();
          return transact(['objects','metadata'],'readonly',async s=>{
            const os=s('objects');
            const metadata=request(s('metadata').get('state'));
            const refs=new Map();
            if(!metadataOnly){
              if(keys){
                const rows=await Promise.all(keys.map(k=>request(os.get(k))));
                keys.forEach((k,i)=>{if(rows[i]!==undefined)refs.set(k,rows[i]);});
              }else{
                const range=prefix===undefined?undefined:IDBKeyRange.bound(prefix,prefix+'\uffff');
                const [ids,vals]=await Promise.all([request(os.getAllKeys(range)),request(os.getAll(range))]);
                ids.forEach((k,i)=>refs.set(k,vals[i]));
              }
            }
            let meta=(await metadata)??initial();
            const legacy=Array.isArray(meta.full?.refs);
            const snapshot=includeSnapshot&&meta.full?(legacy?meta.full:await request(s('metadata').get('full'))):undefined;
            if(legacy)meta={...meta,full:snapshotDescriptor(meta.full)};
            if(includeSnapshot&&meta.full&&(!snapshot||snapshot.hash!==meta.full.hash||snapshot.treeHash!==meta.full.treeHash)){
              throw Error('CORRUPT_SNAPSHOT');
            }
            signal?.throwIfAborted();
            return {meta,refs,...(includeSnapshot?{snapshot}:{})};
          });
        },

        async page({prefix='',after=null,before=null,direction='next',limit=50,generation,metadataOnly=false,signal}={}){
          if(typeof prefix!=='string'||after!==null&&(typeof after!=='string'||!after.startsWith(prefix))||before!==null&&(typeof before!=='string'||!before.startsWith(prefix))||!['next','prev'].includes(direction)||!Number.isInteger(limit)||limit<1||limit>200){
            throw Error('Invalid page arguments');
          }
          signal?.throwIfAborted();
          return transact(['objects','metadata','values'],'readonly',async s=>{
            const meta=(await request(s('metadata').get('state')))??initial();
            if(generation!==undefined&&generation!==meta.generation){
              throw Object.assign(Error('Local page changed'),{code:'REVISION_CONFLICT'});
            }
            const lower=after??prefix;
            const upper=before??(prefix+'\uffff');
            const range=IDBKeyRange.bound(lower,upper,after!==null,before!==null);
            const rows=await new Promise((resolvePage,rejectPage)=>{
              const items=[];
              const r=s('objects').openCursor(range,direction);
              r.onerror=()=>rejectPage(r.error);
              r.onsuccess=()=>{
                if(signal?.aborted){rejectPage(signal.reason);return;}
                const c=r.result;
                if(!c||items.length>=limit+1){resolvePage(items);return;}
                items.push([c.key,c.value]);
                c.continue();
              };
            });
            const selected=rows.slice(0,limit);
            const values=metadataOnly?null:await Promise.all(selected.map(([,hash])=>request(s('values').get(hash))));
            if(values?.some(v=>v===undefined))throw Error('CORRUPT_VALUE');
            return {
              generation:meta.generation,
              head:meta.head,
              rows:selected.map(([path,hash],i)=>({path,hash,...(values?{value:values[i]}:{})})),
              nextCursor:rows.length>limit?selected.at(-1)[0]:null
            };
          });
        },

        // Keyset pagination over secondary metadata indexes (zero Blob reads).
        async indexPage({prefix='',after=null,before=null,direction='prev',limit=30,generation,signal}={}){
          if(!['next','prev'].includes(direction)||!Number.isInteger(limit)||limit<1||limit>200){
            throw Error('Invalid index page arguments');
          }
          signal?.throwIfAborted();
          return transact(['metadata'],'readonly',async s=>{
            const meta=(await request(s('metadata').get('state')))??initial();
            if(generation!==undefined&&generation!==meta.generation){
              throw Object.assign(Error('Local index changed'),{code:'REVISION_CONFLICT'});
            }
            const lower=after??prefix;
            const upper=before??(prefix+'\uffff');
            const range=IDBKeyRange.bound(lower,upper,after!==null,before!==null);
            const rows=await new Promise((ok,no)=>{
              const items=[];
              const r=s('metadata').openCursor(range,direction);
              r.onerror=()=>no(r.error);
              r.onsuccess=()=>{
                if(signal?.aborted){no(signal.reason);return;}
                const c=r.result;
                if(!c||items.length>=limit+1){ok(items);return;}
                items.push({key:c.key,value:c.value});
                c.continue();
              };
            });
            const selected=rows.slice(0,limit);
            return {
              generation:meta.generation,
              head:meta.head,
              rows:selected,
              hasMore:rows.length>limit,
              nextCursor:rows.length>limit?selected.at(-1).key:null
            };
          });
        },

        async rebuildRoomIndex(roomPrefix,{signal}={}){
          signal?.throwIfAborted();
          return transact(['objects','values','metadata'],'readwrite',async s=>{
            const os=s('objects'),vs=s('values'),ms=s('metadata');
            const range=IDBKeyRange.bound(roomPrefix,roomPrefix+'\uffff');
            const [keys,hashes]=await Promise.all([request(os.getAllKeys(range)),request(os.getAll(range))]);
            let indexed=0;
            for(let i=0;i<keys.length;i++){
              signal?.throwIfAborted();
              const encoded=await request(vs.get(hashes[i]));
              const entry=encoded?buildMetaIndex(keys[i],encoded,hashes[i]):null;
              if(!entry)continue;
              ms.put(entry.record,entry.idxKey);
              ms.put(entry.idxKey,entry.mapKey);
              indexed++;
            }
            return indexed;
          });
        },

        // Separate per-block CAS; writing sync metadata never changes the workspace version.
        syncGet:path=>get('metadata','sync:'+path),
        async syncCAS(path,expected,next){
          return transact(['metadata'],'readwrite',async s=>{
            const store=s('metadata');
            const key='sync:'+path;
            const old=await request(store.get(key));
            if((old?.generation??0)!==expected){
              throw Object.assign(Error('Sync record changed'),{code:'REVISION_CONFLICT'});
            }
            const row={...next,generation:expected+1};
            store.put(row,key);
            return row;
          });
        },
        async syncList({prefix='',limit=200,signal}={}){
          signal?.throwIfAborted();
          const base='sync:'+prefix;
          return transact(['metadata'],'readonly',s=>new Promise((ok,no)=>{
            const items=[];
            const r=s('metadata').openCursor(IDBKeyRange.bound(base,base+'\uffff'));
            r.onerror=()=>no(r.error);
            r.onsuccess=()=>{
              if(signal?.aborted){no(signal.reason);return;}
              const c=r.result;
              if(!c||items.length>=limit){ok(items);return;}
              items.push({path:c.key.slice(5),record:c.value});
              c.continue();
            };
          }));
        },
        syncDelete:path=>transact(['metadata'],'readwrite',s=>s('metadata').delete('sync:'+path)),

        // Durable client outbox persisted in metadata store under 'outbox:<id>'.
        async outboxList({signal}={}){
          signal?.throwIfAborted();
          return transact(['metadata'],'readonly',s=>new Promise((ok,no)=>{
            const items=[];
            const r=s('metadata').openCursor(IDBKeyRange.bound('outbox:','outbox:\uffff'));
            r.onerror=()=>no(r.error);
            r.onsuccess=()=>{
              if(signal?.aborted){no(signal.reason);return;}
              const c=r.result;
              if(!c){ok(items);return;}
              items.push(c.value);
              c.continue();
            };
          }));
        },
        outboxPut:entry=>transact(['metadata'],'readwrite',s=>s('metadata').put(entry,'outbox:'+entry.id)),

        // File-level immutable version DAG, sparse Device Pointer, and account-scoped Device ID.
        fileDagGet:path=>get('metadata','filedag:'+path),
        async fileDagList({prefix='',after=null,limit=200,signal}={}){
          signal?.throwIfAborted();
          const base='filedag:'+prefix;
          const range=after!==null&&after!==undefined
            ?IDBKeyRange.bound('filedag:'+after,base+'\uffff',true,false)
            :IDBKeyRange.bound(base,base+'\uffff');
          return transact(['metadata'],'readonly',s=>new Promise((ok,no)=>{
            const items=[];
            const r=s('metadata').openCursor(range);
            r.onerror=()=>no(r.error);
            r.onsuccess=()=>{
              if(signal?.aborted){no(signal.reason);return;}
              const c=r.result;
              if(!c||items.length>=limit){ok(items);return;}
              items.push({path:c.key.slice(8),dag:c.value});
              c.continue();
            };
          }));
        },
        devicePointerGet:path=>get('metadata','devptr:'+path),
        async devicePointerList({prefix='',after=null,limit=200,signal}={}){
          signal?.throwIfAborted();
          const base='devptr:'+prefix;
          const range=after!==null&&after!==undefined
            ?IDBKeyRange.bound('devptr:'+after,base+'\uffff',true,false)
            :IDBKeyRange.bound(base,base+'\uffff');
          return transact(['metadata'],'readonly',s=>new Promise((ok,no)=>{
            const items=[];
            const r=s('metadata').openCursor(range);
            r.onerror=()=>no(r.error);
            r.onsuccess=()=>{
              if(signal?.aborted){no(signal.reason);return;}
              const c=r.result;
              if(!c||items.length>=limit){ok(items);return;}
              items.push({path:c.key.slice(7),pointer:c.value});
              c.continue();
            };
          }));
        },
        devicePointerPut:(path,pointer)=>transact(['metadata'],'readwrite',s=>s('metadata').put(pointer,'devptr:'+path)),
        devicePointerDelete:path=>transact(['metadata'],'readwrite',s=>s('metadata').delete('devptr:'+path)),
        deviceIdentityGet:()=>get('metadata','device:identity'),
        deviceIdentityPut:info=>transact(['metadata'],'readwrite',s=>s('metadata').put(info,'device:identity')),
        outboxDelete:id=>transact(['metadata'],'readwrite',s=>s('metadata').delete('outbox:'+id)),
        // Attempt metadata is attached to the exact journal token. An old
        // retry cannot replace a newer edit or resurrect an erased record.
        async recordDefer(entry,patch){
          return transact(['metadata'],'readwrite',async s=>{
            const store=s('metadata'),key='outbox:'+entry.id,old=await request(store.get(key));
            if(old?.token!==entry.token)return false;
            store.put({...old,...patch},key);return true;
          });
        },
        async recordAcknowledge(entry){
          return transact(['metadata'],'readwrite',async s=>{
            const store=s('metadata'),key='outbox:'+entry.id,old=await request(store.get(key));
            if(old?.token!==entry.token)return false;
            store.delete(key);return true;
          });
        },

        // A rejected deletion descriptor is not a new cloud write. Retire
        // precisely that journal token only if the local record is still absent.
        async recordRetireErased(entry){
          if(entry.kind!=='record'||entry.hash!==null||!entry.path.startsWith('virtual path/')||entry.id!=='record:'+entry.path.slice(13))return false;
          return transact(['metadata','objects'],'readwrite',async s=>{
            const store=s('metadata'),key='outbox:'+entry.id,old=await request(store.get(key));
            if(old?.token!==entry.token||old.hash!==null||await request(s('objects').getKey(entry.path.slice(13)))!==undefined)return false;
            store.delete(key);store.delete('sync:'+entry.path);return true;
          });
        },

        async measure({signal}={}){
          signal?.throwIfAborted();
          return transact(['blobs','values','metadata'],'readonly',async s=>{
            const sum=(name,size,range)=>new Promise((ok,no)=>{
              let bytes=0,count=0;
              const r=s(name).openCursor(range);
              r.onerror=()=>no(r.error);
              r.onsuccess=()=>{
                if(signal?.aborted){no(signal.reason);return;}
                const c=r.result;
                if(!c){ok({bytes,count});return;}
                try{bytes+=size(c.value);count++;c.continue();}
                catch(e){no(e);}
              };
            });
            const [blobs,values,sync,outbox,idx]=await Promise.all([
              sum('blobs',b=>b.size),
              sum('values',v=>new TextEncoder().encode(JSON.stringify(v)).length),
              sum('metadata',v=>(v.local?.bytes?.length??0)+(v.pending?.bytes?.length??0),IDBKeyRange.bound('sync:','sync:\uffff')),
              sum('metadata',v=>(v.bytes?.length??0),IDBKeyRange.bound('outbox:','outbox:\uffff')),
              sum('metadata',v=>new TextEncoder().encode(JSON.stringify(v)).length,IDBKeyRange.bound('idx:','idx:\uffff'))
            ]);
            return {
              blobBytes:blobs.bytes,
              encodedValueBytes:values.bytes,
              blobCount:blobs.count,
              valueCount:values.count,
              syncBlockBytes:sync.bytes,
              syncBlockCount:sync.count,
              outboxBytes:outbox.bytes,
              outboxCount:outbox.count,
              indexBytes:idx.bytes,
              indexCount:idx.count
            };
          });
        },

        async counts(){
          return transact(stores,'readonly',async s=>
            Object.fromEntries(await Promise.all(stores.map(async name=>[name,await request(s(name).count())])))
          );
        },

        async versionPrefix(prefix){
          return transact(['versions'],'readonly',s=>request(s('versions').getAll(IDBKeyRange.bound(prefix,prefix+'\uffff'),2)));
        },

        async versions({limit=100,before=Infinity,signal}={}){
          if(!Number.isInteger(limit)||limit<1||limit>200)throw RangeError('Invalid limit');
          return transact(['versions'],'readonly',s=>new Promise((ok,no)=>{
            signal?.throwIfAborted();
            const items=[];
            const cursor=typeof before==='object'&&before!==null?before:null;
            const r=s('versions').index('time').openCursor(
              cursor?IDBKeyRange.upperBound(cursor.time):Number.isFinite(before)?IDBKeyRange.upperBound(before,true):null,
              'prev'
            );
            r.onerror=()=>no(r.error);
            r.onsuccess=()=>{
              if(signal?.aborted){no(signal.reason);return;}
              const c=r.result;
              if(!c||items.length>=limit){ok(items);return;}
              if(!cursor||c.key<cursor.time||c.primaryKey<cursor.hash)items.push(c.value);
              c.continue();
            };
          }));
        },

        async apply(expected,{meta,snapshot,clearFull=false,changes=[],values=[],blobs=[],versions=[],removeVersions=[],removeValues=[],removeBlobs=[],recordChanges=[],eraseRecords=[],eraseRecordSelectors=[],erasedRooms=[],fileUpdates=[],eraseFileMeta=[],ackRecord=null}){
          return transact(stores,'readwrite',async s=>{
            const old=(await request(s('metadata').get('state')))??initial();
            if(old.generation!==expected){
              throw Object.assign(Error('Local version changed'),{code:'REVISION_CONFLICT'});
            }
            const metaStore=s('metadata');
            // A same-device permanent room fence is atomic with its erasure.
            // Reject stale tabs/imports before any object or journal is written;
            // the caller retains its pending data and can allocate a fresh room.
            const checkedRooms=new Set();
            for(const [key,value] of changes){
              if(value===null)continue;
              const parts=key.split('/');
              const [kind,room]=parts;
              if((kind==='chat'||kind==='agents')&&room&&!checkedRooms.has(room)){
                checkedRooms.add(room);
                if(await request(metaStore.get('erased-room:'+room)))throw Object.assign(Error('Room was permanently erased'),{code:'ROOM_ERASED'});
              }
              if(await request(metaStore.get('erased-path:'+key)))throw Object.assign(Error('Path was permanently erased'),{code:'PATH_ERASED'});
              for(let i=1;i<parts.length;i++){
                if(await request(metaStore.get('erased-path:'+parts.slice(0,i).join('/')+'/')))throw Object.assign(Error('Path was permanently erased'),{code:'PATH_ERASED'});
              }
            }
            for(const [key,value] of changes){
              if(/^agents\/[^/]+$/.test(key)){
                const marker='deleted-room:'+key.split('/')[1];
                if(value===null)metaStore.put(true,marker);else metaStore.delete(marker);
              }
            }
            const valueMap=new Map(values);
            // Immutable content-addressed records: do not clone/write existing payloads.
            for(const [name,items] of [['values',values],['blobs',blobs]]){
              const store=s(name);
              for(let i=0;i<items.length;i+=64){
                await Promise.all(items.slice(i,i+64).map(async([key,value])=>{
                  if(await request(store.getKey(key))===undefined)store.add(value,key);
                }));
              }
            }
            for(const [key,value] of changes){
              const mapKey='idxmap:'+key;
              const prevIdx=await request(metaStore.get(mapKey));
              if(value===null){
                s('objects').delete(key);
                if(prevIdx){metaStore.delete(prevIdx);metaStore.delete(mapKey);}
              }else{
                s('objects').put(value,key);
                if(key.startsWith('chat/')){
                  const encoded=valueMap.get(value)??await request(s('values').get(value));
                  const idx=encoded?buildMetaIndex(key,encoded,value):null;
                  if(idx){
                    if(prevIdx&&prevIdx!==idx.idxKey)metaStore.delete(prevIdx);
                    metaStore.put(idx.record,idx.idxKey);
                    metaStore.put(idx.idxKey,mapKey);
                  }
                }
              }
            }
            // Durable record journal and the local revision share one IDB transaction.
            for(const [key,hash] of recordChanges){
              const id='record:'+key;
              metaStore.put({id,kind:'record',path:'virtual path/'+key,hash,token:crypto.randomUUID(),state:'queued',createdAt:Date.now()},'outbox:'+id);
            }
            for(const [relPath,update] of fileUpdates){
              if(update.dag!==undefined){
                if(update.dag===null)metaStore.delete('filedag:'+relPath);
                else metaStore.put(update.dag,'filedag:'+relPath);
              }
              if(update.pointer!==undefined){
                if(update.pointer===null)metaStore.delete('devptr:'+relPath);
                else metaStore.put(update.pointer,'devptr:'+relPath);
              }
            }
            for(const selector of eraseFileMeta){
              for(const pfx of ['filedag:','devptr:']){
                const target=pfx+selector;
                if(!selector.endsWith('/'))metaStore.delete(target);
                else await new Promise((ok,no)=>{
                  const r=metaStore.openKeyCursor(IDBKeyRange.lowerBound(target));
                  r.onerror=()=>no(r.error);
                  r.onsuccess=()=>{const c=r.result;if(!c||!String(c.key).startsWith(target)){ok();return;}metaStore.delete(c.key);c.continue();};
                });
              }
            }
            if(ackRecord){
              const oKey='outbox:'+ackRecord.id;
              const oldOutbox=await request(metaStore.get(oKey));
              if(oldOutbox?.token===ackRecord.token)metaStore.delete(oKey);
            }
            for(const key of eraseRecords)metaStore.delete('outbox:record:'+key);
            for(const room of erasedRooms)metaStore.put(true,'erased-room:'+room);
            // Tombstones also cover already-absent records (hash=null in the
            // journal). Delete by the authorized key range in this same transaction.
            for(const selector of eraseRecordSelectors){
              metaStore.put(true,'erased-path:'+selector);
              const prefix='outbox:record:'+selector;
              if(!selector.endsWith('/'))metaStore.delete(prefix);
              else await new Promise((ok,no)=>{
                const r=metaStore.openKeyCursor(IDBKeyRange.lowerBound(prefix));
                r.onerror=()=>no(r.error);
                r.onsuccess=()=>{const c=r.result;if(!c||!String(c.key).startsWith(prefix)){ok();return;}metaStore.delete(c.key);c.continue();};
              });
            }
            for(const node of versions)s('versions').put(node,node.hash);
            for(const key of removeVersions)s('versions').delete(key);
            for(const key of removeValues)s('values').delete(key);
            for(const key of removeBlobs)s('blobs').delete(key);
            const next={...meta,generation:expected+1};
            if(clearFull){
              metaStore.delete('full');
              next.full=null;
            }else{
              const full=snapshot??(Array.isArray(old.full?.refs)?old.full:undefined);
              if(full){
                metaStore.put(full,'full');
                next.full=snapshotDescriptor(full);
              }
            }
            metaStore.put(next,'state');
          });
        }
      });
    };
  });
}
