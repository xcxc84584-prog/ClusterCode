import {createCloudStorageClient} from './cloud-storage.mjs';
import {createRecordSync,storageDeviceId} from './record-sync.mjs';
import {createFolderSync} from './folder-sync.mjs';
import {previewForceSync,confirmForceSync,settleForceSync} from './force-sync-plan.mjs';
import {createLocalStorageModel} from './local-storage.mjs';
import {createVirtualPathResolver} from '../../contracts/public/storage-apis.mjs';
import {runtimePolicyDefaults} from '../../contracts/public/iam-policy.mjs';

const part=v=>encodeURIComponent(v===null?'~draft':v);
const roomPath=id=>'chat/'+part(id);

export async function createChatStorage(scope,options={}){
  let recordSync=null,folder=null,closed=false,transition=Promise.resolve();
  const forceLifecycle=new AbortController();
  const forceSignal=signal=>signal?AbortSignal.any([signal,forceLifecycle.signal]):forceLifecycle.signal;
  const cloudEligible=options.cloudEnabled===true&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(scope);
  // Journaling stays enabled while automatic cloud activity is paused.
  const local=await createLocalStorageModel(scope,{...options,cloudEnabled:cloudEligible,
    onStatus:status=>{options.onStatus?.(status);if(status.state==='SAVED')folder?.schedule();},
    onCloudDirty:()=>{recordSync?.schedule();folder?.schedule();},
    onEvent:(event,details)=>{options.onEvent?.(event,details);if(event==='storage.delete.committed')folder?.schedule();}});
  const prefs=await local.storagePreferencesGet()??{};
  let cloudEnabled=cloudEligible&&prefs.cloudEnabled!==false;
  async function startCloud(){
    if(!cloudEnabled||closed||recordSync)return;
    try{
      const saved=await local.deviceIdentityGet();
      const deviceId=options.deviceId??saved?.deviceId??storageDeviceId(scope);
      recordSync=await createRecordSync(scope,local,{...options,deviceId,
        deviceToken:saved?.deviceId===deviceId?saved.deviceToken:options.deviceToken});
    }
    catch{options.onEvent?.('storage.index.sync',{outcome:'failed',durationMs:0});}
  }
  const settingsChannel=typeof BroadcastChannel==='function'?new BroadcastChannel('cc-storage-settings:'+scope):null;
  function setCloudEnabled(enabled,{persist=true}={}){
    if(!cloudEligible||closed)return Promise.reject(Error('CAPABILITY_UNAVAILABLE'));
    const task=transition.catch(()=>{}).then(async()=>{
      if(closed)throw Error('STORAGE_CLOSED');
      if(persist)await local.storagePreferencesPatch({cloudEnabled:Boolean(enabled)});
      cloudEnabled=Boolean(enabled);
      if(!cloudEnabled){const old=recordSync;recordSync=null;await old?.close();options.onSyncStatus?.({state:'idle'});}
      else await startCloud();
      if(persist)settingsChannel?.postMessage({kind:'cloud',enabled:cloudEnabled});
      options.onCloudPreference?.(cloudEnabled);
      return cloudEnabled;
    });
    transition=task;return task;
  }
  if(cloudEligible){
    folder=createFolderSync(scope,local,{...options,onState:options.onFolderState,onMountChanged:()=>settingsChannel?.postMessage({kind:'folder'})});
    // Restore without delaying initial IndexedDB rendering.
    void folder.restore().then(()=>folder.schedule()).catch(()=>{});
  }
  if(settingsChannel)settingsChannel.onmessage=({data})=>{
    if(closed)return;
    if(data?.kind==='cloud')void setCloudEnabled(data.enabled,{persist:false}).catch(()=>{});
    if(data?.kind==='folder')void folder?.restore().then(()=>folder.schedule()).catch(()=>{});
  };
  await startCloud();
  async function forceClient(signal){
    const saved=await local.deviceIdentityGet();
    const deviceId=options.deviceId??saved?.deviceId??storageDeviceId(scope);
    if(!deviceId)throw Error('DEVICE_UNAUTHORIZED');
    if(saved?.revoked)throw Error('DEVICE_REVOKED');
    const cloud=createCloudStorageClient({identityId:scope,fetcher:options.fetcher,deviceId,deviceToken:saved?.deviceId===deviceId?saved.deviceToken:null});
    const registration=await cloud.registerDevice(deviceId,{deviceToken:saved?.deviceId===deviceId?saved.deviceToken:null,signal});
    const deviceToken=registration.deviceToken??saved?.deviceToken;
    if(!deviceToken)throw Error('DEVICE_UNAUTHORIZED');
    await local.deviceIdentityPut({deviceId,deviceToken,registeredSeq:registration.registeredSeq??0,revoked:false});
    return {cloud,deviceId};
  }
  const stage=local.stage;
  let cachedAgents=[];

  function agent(id,value){
    if(value===null){
      cachedAgents=cachedAgents.filter(a=>a.id!==id);
      stage('agents/'+part(id),null);
      return;
    }
    const {status,busy,completed,reviewedCompletion,...saved}=value;
    const idx=cachedAgents.findIndex(a=>a.id===id);
    if(idx>=0)cachedAgents[idx]=saved;else cachedAgents.push(saved);
    stage('agents/'+part(id),saved);
  }

  function room(id,message,value,previous){
    const path=roomPath(id);
    if(message===null){
      stage(path+'/draft',value?.draft||value?.attachments?.length?value:null);
      return;
    }
    const key=path+'/messages/'+part(message);
    const oldFiles=previous?.files??[];
    const newFiles=value?.files??[];
    const nextIds=new Set(newFiles.map(f=>f.id));
    for(const old of oldFiles){
      if(!nextIds.has(old.id))stage(path+'/files/'+part(old.id),null);
    }
    const oldById=new Map(oldFiles.map(f=>[f.id,f]));
    for(const f of newFiles){
      if(oldById.get(f.id)!==f)stage(path+'/files/'+part(f.id),f);
    }
    stage(key,value?{...value,files:newFiles.map(f=>f.id)}:null);
  }

  function decode(objects,owners){
    const agents=[],messages=new Map(),drafts=[];
    for(const [path,value] of objects){
      const [kind,roomKey,type]=path.split('/');
      if(kind==='agents'){agents.push({...value,status:'idle',busy:false});continue;}
      if(kind!=='chat')continue;
      const roomId=decodeURIComponent(roomKey)==='~draft'?null:decodeURIComponent(roomKey);
      if(roomId!==null&&!owners.has('agents/'+roomKey)){
        throw Object.assign(Error('CORRUPT_ROOM_OWNER'),{code:'CORRUPT_ROOM_OWNER'});
      }
      if(type==='draft'){drafts.push([roomId,value]);continue;}
      if(type==='messages'){
        if(!messages.has(roomId))messages.set(roomId,[]);
        const files=(value.files??[]).map(f=>objects.get('chat/'+roomKey+'/files/'+part(f)));
        if(files.some(f=>!f)){
          throw Object.assign(Error('CORRUPT_ATTACHMENT'),{code:'CORRUPT_ATTACHMENT'});
        }
        messages.get(roomId).push({...value,files});
      }
    }
    for(const items of messages.values())items.sort((a,b)=>(a.timestamp??a.persistOrder)-(b.timestamp??b.persistOrder)||String(a.id).localeCompare(String(b.id)));
    return {agents,messages,drafts};
  }

  async function hydrate(){
    const objects=new Map(await local.readAll());
    const result=decode(objects,objects);
    cachedAgents=result.agents;
    return result;
  }

  async function hydrateIndex({signal}={}){
    const objects=new Map(await local.readAll({prefix:'agents/',requireBase:true,signal}));
    const index=await local.readIndex({prefix:'chat/',requireBase:true,signal});
    const roomIndex=new Map();
    for(const path of index.keys()){
      const [,roomKey,type]=path.split('/');
      const id=decodeURIComponent(roomKey)==='~draft'?null:decodeURIComponent(roomKey);
      if(id!==null&&!objects.has('agents/'+roomKey)){
        throw Object.assign(Error('CORRUPT_ROOM_OWNER'),{code:'CORRUPT_ROOM_OWNER'});
      }
      const row=roomIndex.get(id)??{messages:0,draft:false};
      if(type==='messages')row.messages++;
      if(type==='draft')row.draft=true;
      roomIndex.set(id,row);
    }
    const agents=decode(objects,objects).agents;
    cachedAgents=agents;
    return {agents,roomIndex};
  }

  async function hydrateRoom(id,{signal}={}){
    const objects=new Map(await local.readAll({prefix:roomPath(id)+'/',requireBase:true,signal}));
    return decode(objects,new Set(id===null?[]:['agents/'+part(id)]));
  }

  // Chronological message window loading (O(limit) keyset pagination).
  // Lazily builds secondary metadata index for legacy stores on first access.
  async function hydrateRoomWindow(id,{
    limit=options.policy?.()?.chatWindowSize??runtimePolicyDefaults.chatWindowSize,
    before=null,
    localOnly=false,
    signal
  }={}){
    const started=Date.now();
    let cloudMore=false;
    if(folder&&!localOnly)await folder.sync({prefix:roomPath(id)+'/',pull:true});
    if(recordSync&&cloudEnabled&&!localOnly){
      try{cloudMore=(await recordSync.window(id,{limit,before})).hasMore;}
      catch(error){
        options.onEvent?.('storage.window.load',{outcome:'failed',durationMs:Date.now()-started});
        if(!(await local.readIndex({prefix:roomPath(id)+'/',signal})).size&&globalThis.navigator?.onLine!==false)throw error;
      }
    }
    const roomKey=part(id);
    const prefix='idx:msg:'+roomKey+':';
    let page=await local.indexPage({prefix,before,direction:'prev',limit,signal});
    if(!page.rows.length&&before===null){
      const existing=await local.readIndex({prefix:roomPath(id)+'/messages/',signal});
      if(existing.size>0){
        await local.rebuildRoomIndex(roomPath(id)+'/',{signal});
        page=await local.indexPage({prefix,before:null,direction:'prev',limit,signal});
      }
    }
    const msgKeys=[];
    const fileKeys=new Set();
    for(const row of page.rows){
      msgKeys.push(row.value.path);
      for(const fid of row.value.fileIds??[]){
        fileKeys.add(roomPath(id)+'/files/'+part(fid));
      }
    }
    const keysToLoad=[...msgKeys,...fileKeys];
    if(before===null)keysToLoad.push(roomPath(id)+'/draft');
    const objects=keysToLoad.length
      ?new Map(await local.readAll({keys:keysToLoad,signal}))
      :new Map();
    const decoded=decode(objects,new Set(id===null?[]:['agents/'+roomKey]));
    const messages=(decoded.messages.get(id)??[]).sort((a,b)=>(a.timestamp??a.persistOrder)-(b.timestamp??b.persistOrder)||String(a.id).localeCompare(String(b.id)));
    options.onEvent?.('storage.window.load',{outcome:'ok',durationMs:Date.now()-started});
    return {
      messages,
      drafts:decoded.drafts,
      oldestCursor:page.hasMore?page.nextCursor:cloudMore?page.rows.at(-1)?.key??null:null,
      hasMore:page.hasMore||cloudMore,
      generation:page.generation
    };
  }

  // On-demand library query over metadata index without decoding non-matching Blobs.
  async function queryLibrary(id,{kind='images',query='',cursor=null,limit=50,signal}={}){
    const roomKey=part(id);
    const prefix='idx:file:'+roomKey+':';
    const q=String(query??'').normalize('NFKC').trim().toLowerCase();
    const matched=[],maxPages=25;
    let pageCursor=cursor,totalScanned=0,nextCursor=null,exhausted=true,pages=0;
    while(pages<maxPages){
      signal?.throwIfAborted();
      let page=await local.indexPage({prefix,after:pageCursor,direction:'next',limit:200,signal});
      if(pages===0&&cursor===null&&!page.rows.length){
        const existing=await local.readIndex({prefix:roomPath(id)+'/files/',signal});
        if(existing.size>0){
          await local.rebuildRoomIndex(roomPath(id)+'/',{signal});
          page=await local.indexPage({prefix,after:null,direction:'next',limit:200,signal});
        }
      }
      pages++;
      totalScanned+=page.rows.length;
      for(let i=0;i<page.rows.length;i++){
        const r=page.rows[i];
        const mime=String(r.value.mime??'');
        const isImg=mime.startsWith('image/');
        if(kind==='images'&&!isImg)continue;
        if(kind==='documents'&&isImg)continue;
        if(q&&!String(r.value.searchText??'').includes(q))continue;
        matched.push(r);
        if(matched.length>=limit){
          if(i<page.rows.length-1||page.hasMore){nextCursor=r.key;exhausted=false;}
          break;
        }
      }
      if(!exhausted||matched.length>=limit)break;
      if(!page.hasMore)break;
      pageCursor=page.nextCursor;
      if(pages===maxPages){nextCursor=page.nextCursor;exhausted=false;}
    }
    const keys=matched.map(r=>r.value.path);
    const objects=keys.length?new Map(await local.readAll({keys,signal})):new Map();
    return {
      items:keys.map(k=>objects.get(k)).filter(Boolean),
      nextCursor,
      totalScanned,
      scope:nextCursor?'partial-index':'full-room-index'
    };
  }

  async function queryFavorites(id,{query='',cursor=null,limit=50,signal}={}){
    const roomKey=part(id);
    const prefix='idx:msg:'+roomKey+':';
    const q=String(query??'').normalize('NFKC').trim().toLowerCase();
    const matched=[],maxPages=25;
    let pageCursor=cursor,nextCursor=null,exhausted=true,pages=0;
    while(pages<maxPages){
      signal?.throwIfAborted();
      let page=await local.indexPage({prefix,before:pageCursor,direction:'prev',limit:200,signal});
      if(pages===0&&cursor===null&&!page.rows.length){
        const existing=await local.readIndex({prefix:roomPath(id)+'/messages/',signal});
        if(existing.size>0){
          await local.rebuildRoomIndex(roomPath(id)+'/',{signal});
          page=await local.indexPage({prefix,before:null,direction:'prev',limit:200,signal});
        }
      }
      pages++;
      for(let i=0;i<page.rows.length;i++){
        const r=page.rows[i];
        if(!r.value.favorite)continue;
        if(q&&!String(r.value.searchText??'').includes(q))continue;
        matched.push(r);
        if(matched.length>=limit){
          if(i<page.rows.length-1||page.hasMore){nextCursor=r.key;exhausted=false;}
          break;
        }
      }
      if(!exhausted||matched.length>=limit)break;
      if(!page.hasMore)break;
      pageCursor=page.nextCursor;
      if(pages===maxPages){nextCursor=page.nextCursor;exhausted=false;}
    }
    const keys=new Set();
    for(const r of matched){
      keys.add(r.value.path);
      for(const fid of r.value.fileIds??[])keys.add(roomPath(id)+'/files/'+part(fid));
    }
    const objects=keys.size?new Map(await local.readAll({keys:[...keys],signal})):new Map();
    const decoded=decode(objects,new Set(id===null?[]:['agents/'+roomKey]));
    return {
      items:decoded.messages.get(id)??[],
      nextCursor,
      scope:nextCursor?'partial-index':'full-room-index'
    };
  }

  // Cold-device directory discovery: fetches only lightweight virtual path index
  // pages without downloading any message bodies or attachment payloads.
  async function syncDirectoryFromCloud(cloudClient,{signal,onProgress}={}){
    const start=Date.now();
    if(folder)await folder.sync({prefix:'agents/',pull:true});
    if(!cloudEnabled||recordSync){
      let pages=0;
      if(recordSync&&globalThis.navigator?.onLine!==false){
        try{({pages}=await recordSync.directory({onProgress}));}
        catch(error){if(folder?.status().state!=='mounted')throw error;
          options.onSyncStatus?.({state:'paused',code:error.code??'STORAGE_UNAVAILABLE'});
        }
      }
      const recovered=await hydrateIndex({signal});
      options.onEvent?.('storage.index.sync',{outcome:'ok',durationMs:Date.now()-start});
      return {...recovered,pages,rooms:recovered.agents.map(a=>({id:a.id,cloudOnly:!recovered.roomIndex.has(a.id)}))};
    }
    const rooms=new Map();
    let cursor=null,pages=0;
    do{
      signal?.throwIfAborted();
      const page=await cloudClient.page('virtual path/chat/',{after:cursor,signal});
      for(const item of page.items??[]){
        const parts=String(item.path??'').split('/');
        if(parts[0]==='chat'&&parts[1]){
          const roomId=decodeURIComponent(parts[1])==='~draft'?null:decodeURIComponent(parts[1]);
          const row=rooms.get(roomId)??{id:roomId,blocks:0,cloudOnly:true,loaded:false};
          row.blocks++;
          rooms.set(roomId,row);
        }
      }
      cursor=page.nextCursor??null;
      pages++;
      onProgress?.(pages);
    }while(cursor&&pages<20);
    options.onEvent?.('storage.index.sync',{outcome:'ok',durationMs:Date.now()-start});
    return {rooms:[...rooms.values()],pages,nextCursor:cursor};
  }

  function resolver(){
    return createVirtualPathResolver(cachedAgents.map(a=>({id:a.id,name:a.name,domain:'chat'})));
  }

  // Plan against the model's current base, but do not stage until the UI has
  // rechecked its identity generation. No historical payloads are decoded.
  async function planRoomDeletion(ids,{signal}={}){
    await local.flush();
    const keys=[];
    for(const id of new Set(ids)){
      signal?.throwIfAborted();
      const refs=await local.readIndex({prefix:roomPath(id)+'/',requireBase:true,signal});
      for(const key of refs.keys())keys.push(key);
    }
    return keys;
  }

  return {
    ...local,
    async isRoomErased(id,{checkCloud=false}={}){
      if(id===null)return false;
      if(await local.roomRetired(id))return true;
      if(!checkCloud||!cloudEnabled||globalThis.navigator?.onLine===false)return false;
      // Legacy complete deletions may have left a directory entry behind.
      // A folder probe uses the existing scoped head API, never a data scan.
      try{return (await createCloudStorageClient({identityId:scope,fetcher:options.fetcher}).head('virtual path/'+roomPath(id)+'/')).erased===true;}catch{return false;}
    },
    permanentErase:async(...args)=>{const result=await local.permanentErase(...args);folder?.schedule();return result;},
    previewForceSync:async({signal}={})=>{
      if(!cloudEligible||closed)throw Error('CAPABILITY_UNAVAILABLE');
      signal=forceSignal(signal);
      const {cloud,deviceId}=await forceClient(signal);
      return previewForceSync(local,cloud,{deviceId,signal,policy:options.policy?.()??runtimePolicyDefaults});
    },
    confirmForceSync:(plan,{signal,onProgress}={})=>{
      if(!cloudEligible||closed)throw Error('CAPABILITY_UNAVAILABLE');
      signal=forceSignal(signal);
      const task=transition.catch(()=>{}).then(async()=>{
        signal.throwIfAborted();
        const old=recordSync;recordSync=null;await old?.close();
        try{
          const {cloud,deviceId}=await forceClient(signal);
          const started=Date.now();
          try{
            const result=await confirmForceSync(local,cloud,plan,{deviceId,signal,onProgress,policy:options.policy?.()??runtimePolicyDefaults});
            options.onEvent?.('storage.force.commit',{outcome:'ok',durationMs:Date.now()-started});
            return await settleForceSync(local,cloud,plan,result,deviceId).catch(()=>({...result,localPending:true}));
          }catch(e){
            // Abort is idempotent; if the final response was lost it reports the committed result.
            const result=closed?null:await cloud.abortForce(deviceId,plan.serverPlan).catch(()=>null);
            if(result?.state==='committed')return await settleForceSync(local,cloud,plan,result,deviceId).catch(()=>({...result,localPending:true}));
            options.onEvent?.('storage.force.commit',{outcome:'failed',durationMs:Date.now()-started});
            throw e;
          }
        }finally{await startCloud();}
      });
      transition=task;return task;
    },
    cloudEnabled:()=>cloudEnabled,
    setCloudEnabled,
    folderStatus:()=>folder?.status()??{state:'unmounted',supported:false},
    mountFolder:()=>folder?.attach(),
    restoreFolderPermission:()=>folder?.authorize(),
    unmountFolder:()=>folder?.detach(),
    close:async()=>{closed=true;forceLifecycle.abort();settingsChannel?.close();await transition.catch(()=>{});await recordSync?.close();await folder?.close();await local.close();},
    agent,
    room,
    hydrate,
    hydrateIndex,
    hydrateRoom,
    hydrateRoomWindow,
    queryLibrary,
    queryFavorites,
    syncDirectoryFromCloud,
    resolveVirtualPath:(p,opts)=>resolver().resolve(p,opts),
    displayVirtualPath:p=>resolver().display(p),
    planRoomDeletion,
    async syncRoom(id,{limit,onRecord}={}){
      if(id===null||await local.roomLogicallyDeleted(id))return {hasMore:false};
      if(folder?.status().state==='mounted'){
        await folder.sync({prefix:roomPath(id)+'/',pull:true});
        const window=await hydrateRoomWindow(id,{limit,localOnly:true});
        for(const message of window.messages)await onRecord?.(message,message.id);
      }
      return recordSync?recordSync.window(id,{limit,onRecord}):{hasMore:false};
    }
  };
}
