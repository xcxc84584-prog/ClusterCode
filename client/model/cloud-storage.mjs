import {storagePath,storageProtocol,syncState,aggregateSyncState} from '../../contracts/public/storage-apis.mjs';

async function sha256Hex(bytes){
  const digest=await crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(digest),v=>v.toString(16).padStart(2,'0')).join('');
}

// Shared across clients in this document, bounded and keyed by verified account.
const cooldowns=new Map();
const deviceTokens=new Map();
// Across all storage clients for the account in this document: at most two
// bulk requests and one control request. Leave room for the server's reserved
// lane; never start a queued operation after cancellation.
const lanes=new Map();
function enterLane(key,limit,signal){
  signal?.throwIfAborted?.();
  let lane=lanes.get(key);
  if(!lane){lane={active:0,queue:[]};lanes.set(key,lane);}
  const release=()=>{
    lane.active--;
    const next=lane.queue.shift();
    if(next){lane.active++;next();}
    else if(!lane.active)lanes.delete(key);
  };
  if(lane.active<limit){lane.active++;return Promise.resolve(release);}
  if(lane.queue.length>=64)throw Object.assign(Error('BACKPRESSURE'),{code:'BACKPRESSURE',retryAfterMs:1000});
  return new Promise((resolve,reject)=>{
    const ready=()=>{signal?.removeEventListener('abort',cancel);resolve(release);};
    const cancel=()=>{const index=lane.queue.indexOf(ready);if(index>=0)lane.queue.splice(index,1);reject(signal.reason??new DOMException('Cancelled','AbortError'));};
    lane.queue.push(ready);signal?.addEventListener('abort',cancel,{once:true});
  });
}
function retryMs(response){
  const value=response.headers?.get?.('retry-after');
  const seconds=Number(value);
  return value&&Number.isFinite(seconds)?Math.min(60000,Math.max(1000,seconds*1000)):5000;
}
function rememberDeviceToken(identityId,devId,token){
  if(!devId||typeof token!=='string'||!/^[A-Za-z0-9_-]{32,128}$/.test(token))return;
  const key=(identityId??'anonymous')+':'+devId;
  if(!deviceTokens.has(key)&&deviceTokens.size>=128)deviceTokens.delete(deviceTokens.keys().next().value);
  deviceTokens.set(key,token);
}
function recallDeviceToken(identityId,devId){
  if(!devId)return null;
  return deviceTokens.get((identityId??'anonymous')+':'+devId)??null;
}
export function createCloudStorageClient({fetcher=globalThis.fetch,identityId,deviceId:defaultDeviceId=null,deviceToken:initialDeviceToken=null}={}){
  const identityHeaders=identityId?{'X-CC-Identity':identityId}:{};
  if(defaultDeviceId&&initialDeviceToken)rememberDeviceToken(identityId,defaultDeviceId,initialDeviceToken);
  const deviceHeaders=(devId,explicitToken=null)=>{
    const id=devId??defaultDeviceId;
    const tok=explicitToken??recallDeviceToken(identityId,id);
    return tok?{'X-CC-Device-Token':tok}:{};
  };
  async function request(route,options,decode,{readOnly=false}={}){
    const lane=/^(jobs(?:\?|$)|usage$|file\/delete(?:\/ack)?$|device\/|pointer\/)/.test(route)?'control':'bulk';
    const key=(identityId??'anonymous')+':'+lane;
    const leave=await enterLane(key,lane==='control'?1:2,options.signal);
    try{
    const time=Date.now();
    const blocked=cooldowns.get(key)??0;
    if(blocked>time)throw Object.assign(Error('BACKPRESSURE'),{code:'BACKPRESSURE',retryAfterMs:blocked-time});
    if(blocked)cooldowns.delete(key);
    const controller=new AbortController(),signal=options.signal;
    const abort=()=>controller.abort(signal?.reason);signal?.throwIfAborted?.();
    signal?.addEventListener('abort',abort,{once:true});
    const timer=setTimeout(()=>controller.abort(),30000);
    try{
      const response=await fetcher('/api/storage/'+route,{...options,signal:controller.signal});
      if(!response.ok){
        let value;try{value=await response.json();}catch{}
        const code=value?.code??(response.status===429?'BACKPRESSURE':'STORAGE_UNAVAILABLE');
        const trace=response.headers?.get?.('x-cc-trace-id');
        const error=Object.assign(Error(code),{code,...(/^[a-f0-9-]{36}$/i.test(trace??'')?{trace}:{})});
        if(code==='BACKPRESSURE'){
          const ms=retryMs(response);error.retryAfterMs=ms;
          if(!cooldowns.has(key)&&cooldowns.size>=128)cooldowns.delete(cooldowns.keys().next().value);
          cooldowns.set(key,Date.now()+ms);
        }
        throw error;
      }
      return await decode(response);
    }catch(error){
      if(controller.signal.aborted){if(readOnly&&signal?.aborted)throw signal.reason??new DOMException('Cancelled','AbortError');throw Object.assign(Error(readOnly?'TIMEOUT':'OUTCOME_UNKNOWN'),{code:readOnly?'TIMEOUT':'OUTCOME_UNKNOWN'});}
      if(!error.code)throw Object.assign(Error(readOnly?'STORAGE_UNAVAILABLE':'OUTCOME_UNKNOWN'),{code:readOnly?'STORAGE_UNAVAILABLE':'OUTCOME_UNKNOWN'});
      throw error;
    }finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);}
    }finally{leave();}
  }


  async function json(route,body,signal,{deviceId=null,deviceToken=null}={}){
    return request(route,{
      method:body===undefined?'GET':'POST',credentials:'same-origin',cache:'no-store',signal,
      headers:{...identityHeaders,...deviceHeaders(deviceId,deviceToken),...(body===undefined?{}:{'Content-Type':'application/json'})},
      ...(body===undefined?{}:{body:JSON.stringify(body)})
    },response=>response.json(),{readOnly:body===undefined||route==='file/delete/ack'&&body?.paths?.length===0||route==='pointer/ack'&&body?.ops?.length===0||['index','head','manifest/read','lru/plan','file/download','file/branches','file/latest','pointer/get','device/list','pointer/op'].includes(route)});
  }

  return {
    setDeviceToken:(devId,token)=>rememberDeviceToken(identityId,devId??defaultDeviceId,token),
    getDeviceToken:devId=>recallDeviceToken(identityId,devId??defaultDeviceId),

    usage:({signal}={})=>json('usage',undefined,signal),

    page:(prefix='virtual path/',{after=null,limit=storageProtocol.defaultPage,generation=null,chronological=false,signal}={})=>{
      storagePath(prefix,{root:true});
      return json('index',{prefix,after,limit,generation,chronological},signal);
    },

    head:(path,{branchId=null,deviceId=null,signal}={})=>{
      storagePath(path);
      return json('head',{path,...(branchId?{branchId}:{}),...(deviceId?{deviceId}:{})},signal,{deviceId});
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

    async registerDevice(deviceId,{deviceToken=null,cookieOnly=false,signal}={}){
      const tok=cookieOnly?null:deviceToken??recallDeviceToken(identityId,deviceId);
      const res=await json('device/register',{deviceId,...(tok?{deviceToken:tok}:{})},signal,{deviceId,deviceToken:cookieOnly?false:tok});
      if(res?.deviceToken)rememberDeviceToken(identityId,deviceId,res.deviceToken);
      return res;
    },
    revokeDevice:(deviceId,{accountId=null,signal}={})=>json('device/revoke',{deviceId,...(accountId?{accountId}:{})},signal),
    listDevices:({accountId=null,signal}={})=>json('device/list',{...(accountId?{accountId}:{})},signal),

    prepareForce:(deviceId,generation,entries,{signal}={})=>json('force/prepare',{deviceId,generation,entries},signal,{deviceId}),
    commitForce:(deviceId,plan,{signal}={})=>json('force/commit',{deviceId,plan},signal,{deviceId}),
    abortForce:(deviceId,plan,{signal}={})=>json('force/abort',{deviceId,plan},signal,{deviceId}),

    listBranches:(path,{includeArchived=false,accountId=null,signal}={})=>{
      storagePath(path,{allowTimestamp:true});
      return json('file/branches',{path,includeArchived,...(accountId?{accountId}:{})},signal);
    },
    archiveBranch:(path,branchId,action='archive',{accountId=null,signal}={})=>{
      storagePath(path,{allowTimestamp:true});
      return json('file/branch/archive',{path,branchId,action,...(accountId?{accountId}:{})},signal);
    },
    latestRevision:(path,{accountId=null,signal}={})=>{
      storagePath(path,{allowTimestamp:true});
      return json('file/latest',{path,...(accountId?{accountId}:{})},signal);
    },

    getPointer:(path,{scope='device',deviceId=null,accountId=null,signal}={})=>{
      storagePath(path,{allowTimestamp:true});
      return json('pointer/get',{path,scope,...(deviceId?{deviceId}:{}),...(accountId?{accountId}:{})},signal,{deviceId});
    },
    selectPointer:({path,branchId,revision=null,scope='device',deviceId=null,accountId=null,plan=null,confirm=false,idempotencyKey=null,signal})=>{
      storagePath(path,{allowTimestamp:true});
      return json('pointer/select',{path,branchId,revision,scope,...(deviceId?{deviceId}:{}),...(accountId?{accountId}:{}),...(plan?{plan}:{}),confirm,...(idempotencyKey?{idempotencyKey}:{})},signal,{deviceId});
    },
    resetPointer:({path,scope='device',deviceId=null,accountId=null,plan=null,confirm=false,idempotencyKey=null,signal})=>{
      storagePath(path,{allowTimestamp:true});
      return json('pointer/reset',{path,scope,...(deviceId?{deviceId}:{}),...(accountId?{accountId}:{}),...(plan?{plan}:{}),confirm,...(idempotencyKey?{idempotencyKey}:{})},signal,{deviceId});
    },
    ackPointerOps:(deviceId,ops=[],{signal}={})=>json('pointer/ack',{deviceId,ops},signal,{deviceId}),
    pointerOpStatus:(id,{accountId=null,signal}={})=>json(accountId?'pointer/op':'pointer/op?id='+encodeURIComponent(id),accountId?{id,accountId}:undefined,signal),
    pointerOpCancel:(id,{accountId=null,signal}={})=>json('pointer/op/cancel',{id,...(accountId?{accountId}:{})},signal),

    downloadBackup:(paths,{signal}={})=>json('file/download',{paths},signal),

    previewDelete:(paths,{deviceId=null,signal}={})=>json('file/delete',{paths,confirm:false,deviceId},signal,{deviceId}),

    confirmDelete:(paths,{plan,deviceId=null,signal}={})=>json('file/delete',{paths,plan,confirm:true,deviceId},signal,{deviceId}),

    ackDelete:(deviceId,paths=[],{signal}={})=>json('file/delete/ack',{deviceId,paths},signal,{deviceId}),

    uploadRecover:({target='virtual path/',backup,plan=null,confirm=false,signal})=>
      json('file/uploadrecover',{target,backup,plan,confirm},signal),

    jobStatus:(id,{signal}={})=>json('jobs?id='+encodeURIComponent(id),undefined,signal),
    jobList:(limit=20,{signal}={})=>json('jobs?limit='+encodeURIComponent(String(limit)),undefined,signal),
    jobCancel:(id,{signal}={})=>json('jobs/cancel',{id},signal),

    async commit(path,bytes,{expected=null,id=crypto.randomUUID(),recordOrder=null,branchId=null,deviceId=null,tombstone=false,contentHash=null,dependencyRefs=null,crudOp=null,forcePlan=null,signal}={}){
      storagePath(path);
      if(!(bytes instanceof Uint8Array)||bytes.byteLength>storageProtocol.blockBytes||!bytes.byteLength){
        throw Error('Invalid block');
      }
      const hash=await sha256Hex(bytes);
      const headers={
        ...identityHeaders,
        ...deviceHeaders(deviceId),
        'Content-Type':'application/octet-stream',
        'X-CC-Path':encodeURIComponent(path),
        'X-CC-Expected':expected??'',
        'X-CC-Operation':id,
        'X-CC-Hash':hash,
        ...(recordOrder===null?{}:{'X-CC-Order':String(recordOrder)}),
        ...(branchId?{'X-CC-Branch':branchId}:{}),
        ...(deviceId?{'X-CC-Device':deviceId}:{}),
        ...(tombstone?{'X-CC-Tombstone':'1'}:{}),
        ...(contentHash?{'X-CC-Content-Hash':contentHash}:{}),
        ...(dependencyRefs?.length?{'X-CC-Dependencies':JSON.stringify(dependencyRefs)}:{}),
        ...(crudOp?{'X-CC-Crud-Op':crudOp}:{}),
        ...(forcePlan?{'X-CC-Force-Plan':forcePlan}:{})
      };
      return request('block',{
        method:'POST',credentials:'same-origin',cache:'no-store',headers,body:bytes,signal
      },response=>response.json());
    },

    async read(path,{revision,branchId=null,signal,onProgress}={}){
      storagePath(path);
      const query=new URLSearchParams({path,...(revision?{revision}:{}),...(branchId?{branch:branchId}:{})});
      return request('block?'+query,{credentials:'same-origin',cache:'no-store',headers:identityHeaders,signal},async response=>{
        const data=new Uint8Array(await response.arrayBuffer());
        if(typeof onProgress==='function')onProgress(data.byteLength,data.byteLength);
        const hash=await sha256Hex(data);
        if(data.byteLength>storageProtocol.blockBytes||hash!==response.headers.get('X-CC-Hash')||revision&&revision!==response.headers.get('X-CC-Revision'))throw Error('CORRUPT_BLOCK');
        return data;
      },{readOnly:true});
    }
  };
}
