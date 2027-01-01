import {openFolderStore} from '../data/folder-store.mjs';
import {sha256} from '../data/stream.mjs';

const fail=code=>Object.assign(Error(code),{code});
// DOMException.code is a legacy number (often 0), not a diagnostic identifier.
const folderError=e=>typeof e?.code==='string'?e.code:({NotAllowedError:'FOLDER_PERMISSION_DENIED',SecurityError:'FOLDER_PICKER_BLOCKED',NotSupportedError:'FOLDER_UNSUPPORTED',TypeError:'FOLDER_UNSUPPORTED',DataCloneError:'FOLDER_HANDLE_UNSUPPORTED',NotFoundError:'FOLDER_NOT_FOUND'}[e?.name]??'FOLDER_IO_ERROR');
const pickDirectory=(mode='readwrite')=>{
  if(typeof globalThis.showDirectoryPicker!=='function')throw fail('FOLDER_UNSUPPORTED');
  return globalThis.showDirectoryPicker({id:'clustercode-storage',mode,startIn:'documents'});
};
// Same local record and file-level branch model as cloud sync. The folder has
// its own immutable revision IDs and never mutates the cloud ledger/pointers.
export function createFolderSync(account,local,{onState=()=>{},onEvent=()=>{},onMountChanged=()=>{},policy=()=>({}),pick=pickDirectory}={}){
  let mount=null,state='unmounted',errorCode=null,active=null,timer=null,closed=false,dirty=false,prompted=false;
  const controller=new AbortController(),signal=controller.signal;
    const emit=(next,code)=>{if(state===next&&errorCode===(code??null))return;state=next;errorCode=code??null;onState({state,code,name:mount?.handle?.name??null,needsPrompt:next==='permission'&&!prompted});};
  async function persist(){await local.storagePreferencesPatch({folder:mount});onMountChanged();}
  async function restore(){
    clearTimeout(timer);timer=null;
    if(active)await active.catch(()=>{});
    if(closed)return;
    const prefs=await local.storagePreferencesGet()??{};
    mount=prefs.folder??null;
    if(!mount){emit('unmounted');return;}
    await validate();
  }
  async function validate(){
    if(!mount||closed)return false;
    try{
      if(await mount.handle.queryPermission({mode:'readwrite'})!=='granted'){
        emit('permission');prompted=true;return false;
      }
      const store=await openFolderStore(mount.handle,account,{create:!mount.storageId,expectedId:mount.storageId,signal});
      if(!mount.storageId){mount={...mount,storageId:store.storageId};await persist();}
      prompted=false;emit('mounted');return true;
    }catch(e){emit(e.name==='NotAllowedError'?'permission':'error',folderError(e));if(state==='permission')prompted=true;return false;}
  }
  async function attach(){
    // Picker must be called synchronously from the user's click.
    try{
      const handle=await pick(errorCode==='FOLDER_PERMISSION_DENIED'&&!mount?'read':'readwrite');
      signal.throwIfAborted();
      if(!handle||handle.kind!=='directory'||typeof handle.queryPermission!=='function'||typeof handle.requestPermission!=='function')throw fail('FOLDER_UNSUPPORTED');
      if(active)await active;
      signal.throwIfAborted();
      if(await handle.queryPermission({mode:'readwrite'})!=='granted'){
        // The picker may grant read access first. Keep the chosen handle and
        // let the user authorize write in a separate direct gesture.
        mount={handle,storageId:null};await persist();prompted=false;emit('permission');prompted=true;return;
      }
      const store=await openFolderStore(handle,account,{create:true,signal});
      mount={handle,storageId:store.storageId};
      await persist();prompted=false;emit('mounted');schedule();
    }catch(e){
      if(e.name==='AbortError')throw e;
      const code=folderError(e);emit('error',code);throw fail(code);
    }
  }
  async function authorize(){
    if(!mount)return;
    try{
      const result=await mount.handle.requestPermission({mode:'readwrite'});
      if(result==='granted'&&await validate())schedule();
      else {emit('permission');prompted=true;}
    }catch(e){if(e.name==='AbortError')throw e;const code=folderError(e);emit('permission',code);prompted=true;throw fail(code);}
  }
  async function detach(){
    clearTimeout(timer);timer=null;
    if(active)await active.catch(()=>{});
    mount=null;
    await persist();emit('unmounted');
  }
  async function merge(path,store,{pull=false,hash=null}={}){
    if(await local.folderPathErased(path))return;
    const remote=await store.manifest(path);
    if(remote?.erased){if(hash!==null)throw fail('FOLDER_PATH_ERASED');return;}
    const row={hash};
    const dag=await local.folderVersions(path,{signal});
    const remoteHead=remote?.versions.find(v=>v.id===remote.head);
    // A known tombstone is not an unmaterialized file.
    const known=row.hash!==null||dag.head!==null;
    if(!known&&!pull)return;
    if(!known&&remoteHead){
      if(remoteHead.hash!==null)await local.importRecord(path,await store.value(remoteHead),{expectedHash:null});
      // Preserve historical versions at file granularity (not whole-room forks).
      for(const v of remote.versions){
        if(v.id===remote.head&&v.hash!==null)continue;
        await local.preserveFileConflict(path,{revisionId:v.id,branchId:'folder-'+v.id,source:'folder',parentRevisionId:v.parent,contentHash:v.hash,tombstone:v.hash===null,value:await store.value(v)},{signal});
      }
      return;
    }
    const id=dag.head??await sha256(JSON.stringify([path,row.hash]));
    const versions=new Map((remote?.versions??[]).map(v=>[v.id,v]));
    // Preserve divergent Folder versions before publishing IndexedDB Main.
    // Each revision is immutable; replaying a mount cannot grow duplicate branches.
    const already=new Set(dag.nodes.map(v=>v.revisionId));
    for(const v of remote?.versions??[]){
      if(already.has(v.id)||v.hash===row.hash)continue;
      await local.preserveFileConflict(path,{revisionId:v.id,branchId:'folder-'+v.id,source:'folder',parentRevisionId:v.parent,contentHash:v.hash,tombstone:v.hash===null,value:await store.value(v)},{signal});
    }
    for(const node of dag.nodes){
      if(versions.has(node.revisionId))continue;
      const val=node.valueHash===null?null:await local.folderValue(node.valueHash,signal);
      versions.set(node.revisionId,await store.prepare(node.revisionId,val,node.valueHash,node.parentRevisionId));
    }
    if(!versions.has(id)){
      const current=await local.readRecord(path);
      if(current.hash!==row.hash){dirty=true;return;}
      versions.set(id,await store.prepare(id,current.value,current.hash));
    }
    if(remote?.head===id&&versions.size===remote.versions.length)return;
    if(((await local.readIndex({keys:[path],signal})).get(path)??null)!==row.hash){dirty=true;return;}
    await store.save({format:1,path,head:id,versions:[...versions.values()]});
  }
  async function sync({prefix=null,pull=false}={}){
    if(closed||!mount||state!=='mounted')return;
    if(active){await active;if(closed||!mount||state!=='mounted')return;return sync({prefix,pull});}
    const started=Date.now();
    const work=async()=>{
      if(!await validate())return;
      const store=await openFolderStore(mount.handle,account,{expectedId:mount.storageId,signal});
      await local.flush();
      const refs=await local.folderIndex({signal});
      const keys=new Set([...refs.keys()].filter(k=>prefix===null||k.startsWith(prefix)));
      let erased=false;
      for await(const path of store.paths()){
        if(await local.folderPathErased(path)){
          const current=await store.manifest(path);
          if(!current?.erased){await store.erase(path);erased=true;}
        }else if(pull&&path.startsWith(prefix??''))keys.add(path);
      }
      // Files before messages to satisfy attachment dependencies.
      const sorted=[...keys].sort((a,b)=>Number(b.includes('/files/'))-Number(a.includes('/files/'))||a.localeCompare(b));
      for(const key of sorted){signal.throwIfAborted();await merge(key,store,{pull,hash:refs.get(key)??null});}
      if(erased||await store.gcPending())await store.collectGarbage();
      onEvent('storage.folder.sync',{outcome:'ok',durationMs:Date.now()-started});
    };
    active=(globalThis.navigator?.locks?navigator.locks.request('cc-folder:'+mount.storageId,{signal},work):work()).catch(e=>{
      if(!closed){emit(e.name==='NotAllowedError'?'permission':'error',folderError(e));if(state==='permission')prompted=true;}
      onEvent('storage.folder.sync',{outcome:'failed',durationMs:Date.now()-started});
    }).finally(()=>{active=null;if(dirty){dirty=false;schedule();}});
    return active;
  }
  function schedule(){
    if(closed||!mount||state!=='mounted')return;
    if(active){dirty=true;return;}
    if(timer)return;
    timer=setTimeout(()=>{timer=null;void sync();},policy().localFlushMs??250);
  }
  const focus=()=>{if(mount&&!closed)void validate().then(ok=>{if(ok)schedule();});};
  globalThis.addEventListener?.('focus',focus);
  return {restore,attach,authorize,detach,schedule,sync,
    status:()=>({state,code:errorCode,name:mount?.handle?.name??null,supported:typeof globalThis.showDirectoryPicker==='function'}),
    async close(){closed=true;clearTimeout(timer);controller.abort();globalThis.removeEventListener?.('focus',focus);await active?.catch(()=>{});}
  };
}
