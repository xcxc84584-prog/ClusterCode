import {storagePath,storageProtocol,syncState,aggregateSyncState} from '../../contracts/public/storage-apis.mjs';

async function sha256Hex(bytes){
  const digest=await crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(digest),v=>v.toString(16).padStart(2,'0')).join('');
}

export function createCloudStorageClient({fetcher=globalThis.fetch,identityId}={}){
  const identityHeaders=identityId?{'X-CC-Identity':identityId}:{};

  async function json(route,body,signal){
    const response=await fetcher('/api/storage/'+route,{
      method:body===undefined?'GET':'POST',
      credentials:'same-origin',
      cache:'no-store',
      signal,
      headers:{
        ...identityHeaders,
        ...(body===undefined?{}:{'Content-Type':'application/json'})
      },
      ...(body===undefined?{}:{body:JSON.stringify(body)})
    });
    const value=await response.json();
    if(!response.ok){
      throw Object.assign(Error(value.code??'STORAGE_UNAVAILABLE'),{code:value.code??'STORAGE_UNAVAILABLE'});
    }
    return value;
  }

  return {
    usage:({signal}={})=>json('usage',undefined,signal),

    page:(prefix='virtual path/',{after=null,limit=storageProtocol.defaultPage,generation=null,chronological=false,signal}={})=>{
      storagePath(prefix,{root:true});
      return json('index',{prefix,after,limit,generation,chronological},signal);
    },

    head:(path,{signal}={})=>{
      storagePath(path);
      return json('head',{path},signal);
    },

    state:syncState,
    aggregateState:aggregateSyncState,

    setLru:(enabled,{signal}={})=>json('lru',{enabled},signal),
    planLru:(neededBytes=0,{signal}={})=>json('lru/plan',{neededBytes},signal),
    reclaimLru:(neededBytes=0,{signal}={})=>json('lru/reclaim',{neededBytes},signal),

    publishManifest:({manifest,id=crypto.randomUUID(),expected=null,branch='main',displayPath=null,pinned=false,signal})=>
      json('manifest/publish',{manifest,id,expected,branch,displayPath,pinned},signal),

    readManifest:(path,{manifestId=null,signal}={})=>{
      storagePath(path);
      return json('manifest/read',{path,manifestId},signal);
    },

    authorizeDirect:({path,hash,size,signal})=>{
      storagePath(path);
      return json('direct/authorize',{path,hash,size},signal);
    },

    finalizeDirect:(uploadId,{signal}={})=>json('direct/finalize',{uploadId},signal),

    downloadBackup:(paths,{signal}={})=>json('file/download',{paths},signal),

    previewDelete:(paths,{deviceId=null,signal}={})=>json('file/delete',{paths,confirm:false,deviceId},signal),

    confirmDelete:(paths,{plan,deviceId=null,signal}={})=>json('file/delete',{paths,plan,confirm:true,deviceId},signal),

    ackDelete:(deviceId,paths=[],{signal}={})=>json('file/delete/ack',{deviceId,paths},signal),

    uploadRecover:({target='virtual path/',backup,plan=null,confirm=false,signal})=>
      json('file/uploadrecover',{target,backup,plan,confirm},signal),

    jobStatus:(id,{signal}={})=>json('jobs?id='+encodeURIComponent(id),undefined,signal),
    jobList:(limit=20,{signal}={})=>json('jobs?limit='+encodeURIComponent(String(limit)),undefined,signal),
    jobCancel:(id,{signal}={})=>json('jobs/cancel',{id},signal),

    async commit(path,bytes,{expected=null,id=crypto.randomUUID(),recordOrder=null,signal}={}){
      storagePath(path);
      if(!(bytes instanceof Uint8Array)||bytes.byteLength>storageProtocol.blockBytes||!bytes.byteLength){
        throw Error('Invalid block');
      }
      const hash=await sha256Hex(bytes);
      const headers={
        ...identityHeaders,
        'Content-Type':'application/octet-stream',
        'X-CC-Path':encodeURIComponent(path),
        'X-CC-Expected':expected??'',
        'X-CC-Operation':id,
        'X-CC-Hash':hash,
        ...(recordOrder===null?{}:{'X-CC-Order':String(recordOrder)})
      };
      const response=await fetcher('/api/storage/block',{
        method:'POST',
        credentials:'same-origin',
        cache:'no-store',
        headers,
        body:bytes,
        signal
      });
      const value=await response.json();
      if(!response.ok){
        throw Object.assign(Error(value.code??'STORAGE_UNAVAILABLE'),{code:value.code??'STORAGE_UNAVAILABLE'});
      }
      return value;
    },

    async read(path,{revision,signal,onProgress}={}){
      storagePath(path);
      const query=new URLSearchParams({path,...(revision?{revision}:{})});
      const response=await fetcher('/api/storage/block?'+query,{
        credentials:'same-origin',
        cache:'no-store',
        headers:identityHeaders,
        signal
      });
      if(!response.ok){
        throw Object.assign(Error('STORAGE_UNAVAILABLE'),{code:(await response.json()).code??'STORAGE_UNAVAILABLE'});
      }
      const data=new Uint8Array(await response.arrayBuffer());
      if(typeof onProgress==='function')onProgress(data.byteLength,data.byteLength);
      const hash=await sha256Hex(data);
      if(
        data.byteLength>storageProtocol.blockBytes||
        hash!==response.headers.get('X-CC-Hash')||
        revision&&revision!==response.headers.get('X-CC-Revision')
      ){
        throw Error('CORRUPT_BLOCK');
      }
      return data;
    }
  };
}
