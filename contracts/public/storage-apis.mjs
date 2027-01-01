import {apiContract,localApi} from './api-contract.mjs';

export const storageProtocol=Object.freeze({
  blockBytes:1048576,
  maxPage:200,
  defaultPage:50,
  maxManifestBlocks:16384,
  directUploadTtlSeconds:900,
  maxBulkPaths:256,
  maxBackupRecords:256,
  maxBackupBytes:4*1048576,
  maxBackupJsonBytes:8*1048576,
  maxPathLength:2048
});

export const storageQuotaDefaults=Object.freeze({
  visitor:0,
  user:5_000_000_000,
  member1:10_000_000_000
});

export const storageDomains=Object.freeze(['chat','agent','file','draft']);
export const storageScopes=Object.freeze(['storage.read','storage.write']);
export const externalBackupsNotice='External user-exported backup copies (.ccb) are outside system control and cannot be remotely erased.';

const hashPattern=/^[a-f0-9]{64}$/;
export const isStorageHash=value=>typeof value==='string'&&hashPattern.test(value);

const pathErr=(code,message='Invalid virtual path')=>Object.assign(Error(message),{code});

export function storageQuota(identity,policy={}){
  if(!identity||identity.type==='blacklist'||identity.type==='visitor')return 0;
  if(identity.type==='user'){
    return policy.storageUserQuotaGB===undefined
      ?storageQuotaDefaults.user
      :policy.storageUserQuotaGB*1_000_000_000;
  }
  if(identity.type==='member'&&identity.memberLevel===1){
    return policy.storageMember1QuotaGB===undefined
      ?storageQuotaDefaults.member1
      :policy.storageMember1QuotaGB*1_000_000_000;
  }
  // Unconfigured membership must not inherit an unlimited quota.
  return null;
}

export function storagePath(path,{root=false}={}){
  if(typeof path!=='string'||path.length>storageProtocol.maxPathLength||!path.startsWith('virtual path/')){
    throw pathErr('INVALID_PATH');
  }
  const relative=path.slice(13).replace(/\/$/,'');
  if(!relative){
    if(root)return '';
    throw pathErr('INVALID_PATH','Root is not a file');
  }
  const parts=relative.split('/');
  for(const part of parts){
    if(!part||part==='.'||part==='..'||/[\\\x00-\x1f\x7f]/.test(part)||/%(?:2f|5c|00|2e)/i.test(part)){
      throw pathErr('INVALID_PATH','Invalid virtual path component');
    }
  }
  return relative;
}

function cleanDisplaySegment(value){
  const text=String(value??'').trim().replace(/[\\\x00-\x1f\x7f]/g,'').replaceAll('/','_');
  if(!text||text==='.'||text==='..')return 'untitled';
  return text.slice(0,120);
}

// Display paths map chat rooms to virtual path/chat/<displayName>/... while
// keeping underlying storage keyed by stable internal room IDs so renames
// never move data blocks or create orphan copies.
export function createVirtualPathResolver(entries=[]){
  const byId=new Map();
  const baseNameCounts=new Map();
  for(const entry of entries){
    if(!entry||typeof entry.id!=='string'||!entry.id)continue;
    const domain=entry.domain??'chat';
    const rawName=cleanDisplaySegment(entry.name??entry.id);
    const key=domain+':'+rawName.toLowerCase();
    baseNameCounts.set(key,(baseNameCounts.get(key)??0)+1);
    byId.set(domain+':'+entry.id,{id:entry.id,name:rawName,domain});
  }
  const byDisplay=new Map();
  const byQualified=new Map();
  const shortId=id=>id.slice(0,8);
  for(const entry of byId.values()){
    const key=entry.domain+':'+entry.name.toLowerCase();
    const duplicated=(baseNameCounts.get(key)??0)>1;
    const qualified=entry.name+'#'+shortId(entry.id);
    entry.displayName=duplicated?qualified:entry.name;
    entry.qualifiedName=qualified;
    byQualified.set(entry.domain+':'+qualified.toLowerCase(),entry);
    const list=byDisplay.get(key)??[];
    list.push(entry);
    byDisplay.set(key,list);
  }
  function resolve(input,{root=false}={}){
    const rel=storagePath(input,{root});
    if(!rel)return '';
    const trailing=input.endsWith('/')?'/':'';
    const parts=rel.split('/');
    if(parts[0]!=='chat'||parts.length<2)return rel+trailing;
    const segment=parts[1];
    if(segment==='~draft')return rel+trailing;
    // 1. Exact stable ID
    const direct=byId.get('chat:'+segment);
    if(direct){
      parts[1]=direct.id;
      return parts.join('/')+trailing;
    }
    // 2. Exact disambiguated name#shortId
    let decoded=segment;
    try{decoded=decodeURIComponent(segment);}catch{}
    const qualified=byQualified.get('chat:'+decoded.toLowerCase());
    if(qualified){
      parts[1]=qualified.id;
      return parts.join('/')+trailing;
    }
    // 3. Unique display name (fail explicitly on collision)
    const matches=byDisplay.get('chat:'+decoded.toLowerCase())??[];
    if(matches.length>1){
      const candidates=matches.map(m=>'virtual path/chat/'+m.qualifiedName+'/');
      throw Object.assign(Error('Ambiguous virtual path display name'),{code:'AMBIGUOUS_PATH',candidates});
    }
    if(matches.length===1){
      parts[1]=matches[0].id;
      return parts.join('/')+trailing;
    }
    return rel+trailing;
  }
  function display(internalPath){
    const normalized=String(internalPath??'').startsWith('virtual path/')
      ?storagePath(internalPath,{root:true})
      :String(internalPath??'').replace(/^\/+/,'');
    if(!normalized)return 'virtual path/';
    const trailing=String(internalPath).endsWith('/')?'/':'';
    const parts=normalized.split('/');
    if(parts[0]==='chat'&&parts.length>=2){
      const entry=byId.get('chat:'+parts[1]);
      if(entry)parts[1]=entry.displayName;
    }
    return 'virtual path/'+parts.join('/').replace(/\/$/,'')+trailing;
  }
  function listChatRooms(){
    return [...byId.values()].filter(e=>e.domain==='chat').map(e=>({
      id:e.id,
      name:e.name,
      displayName:e.displayName,
      virtualPath:'virtual path/chat/'+e.displayName+'/',
      internalPath:'chat/'+e.id+'/'
    }));
  }
  return {resolve,display,listChatRooms};
}

export function validateManifest(manifest){
  if(!manifest||typeof manifest!=='object'||Array.isArray(manifest)){
    throw pathErr('INVALID_MANIFEST','Manifest object required');
  }
  if(!storageDomains.includes(manifest.domain)){
    throw pathErr('INVALID_MANIFEST','Unsupported manifest domain');
  }
  const rel=storagePath(
    String(manifest.path??'').startsWith('virtual path/')?manifest.path:'virtual path/'+manifest.path
  );
  if(!Array.isArray(manifest.entries)||manifest.entries.length>storageProtocol.maxManifestBlocks){
    throw pathErr('INVALID_MANIFEST','Invalid manifest entries');
  }
  let logicalBytes=0;
  const seen=new Set();
  for(const entry of manifest.entries){
    if(!entry||typeof entry!=='object')throw pathErr('INVALID_MANIFEST','Malformed manifest entry');
    if(!Number.isInteger(entry.index)||entry.index<0||seen.has(entry.index)){
      throw pathErr('INVALID_MANIFEST','Invalid or duplicate manifest entry index');
    }
    if(!isStorageHash(entry.hash)||!Number.isSafeInteger(entry.size)||entry.size<0){
      throw pathErr('INVALID_MANIFEST','Invalid manifest entry hash or size');
    }
    if(entry.kind!==undefined&&!['block','blob','message','file','draft','agent'].includes(entry.kind)){
      throw pathErr('INVALID_MANIFEST','Invalid manifest entry kind');
    }
    seen.add(entry.index);
    logicalBytes+=entry.size;
  }
  const dependencies=Array.isArray(manifest.dependencies)?manifest.dependencies:[];
  if(dependencies.some(d=>typeof d!=='string'||!d||d.length>storageProtocol.maxPathLength)){
    throw pathErr('INVALID_MANIFEST','Invalid manifest dependency');
  }
  if(manifest.version!==undefined&&(!Number.isSafeInteger(manifest.version)||manifest.version<1)){
    throw pathErr('INVALID_MANIFEST','Invalid manifest version');
  }
  return {
    domain:manifest.domain,
    path:rel,
    version:manifest.version??1,
    displayName:typeof manifest.displayName==='string'?manifest.displayName.slice(0,256):null,
    entries:[...manifest.entries].sort((a,b)=>a.index-b.index),
    dependencies:[...new Set(dependencies)],
    logicalBytes:Number.isSafeInteger(manifest.logicalBytes)&&manifest.logicalBytes>=0?manifest.logicalBytes:logicalBytes
  };
}

export function syncState({
  localHead=null,
  cloudHead=null,
  base=null,
  baseLocalHead=base,
  baseCloudHead=base,
  baseKnown=false,
  cloudKnown=false,
  pending=false,
  loaded=false,
  localKnown=loaded||localHead!==null||baseLocalHead===null
}={}){
  const localChanged=!!pending||(baseKnown&&localKnown&&localHead!==baseLocalHead);
  const cloudChanged=cloudKnown&&baseKnown&&cloudHead!==baseCloudHead;
  const synced=baseKnown&&cloudKnown&&localKnown&&!localChanged&&!cloudChanged;
  return {
    code:''+Number(localChanged)+Number(cloudChanged)+Number(synced),
    localChanged,
    cloudChanged,
    synced,
    baseKnown,
    cloudKnown,
    localKnown,
    loaded
  };
}

// Aggregates child 3-bit LCS states into one canonical 3-bit state without
// adding a fourth bit or ternary digit. Any unknown/uncached child prevents 001.
export function aggregateSyncState(childStates=[]){
  if(!Array.isArray(childStates)||!childStates.length){
    return {
      code:'000',localChanged:false,cloudChanged:false,synced:false,
      baseKnown:false,cloudKnown:false,localKnown:false,loaded:false,
      unknownCount:0,conflictCount:0,total:0
    };
  }
  let localChanged=false,cloudChanged=false,allSynced=true;
  let baseKnown=true,cloudKnown=true,localKnown=true,loaded=true;
  let unknownCount=0,conflictCount=0;
  for(const s of childStates){
    if(!s)continue;
    if(s.localChanged)localChanged=true;
    if(s.cloudChanged)cloudChanged=true;
    if(s.localChanged&&s.cloudChanged)conflictCount++;
    if(!s.synced)allSynced=false;
    if(!s.baseKnown)baseKnown=false;
    if(!s.cloudKnown)cloudKnown=false;
    if(!s.localKnown)localKnown=false;
    if(!s.loaded)loaded=false;
    if(s.code==='000')unknownCount++;
  }
  const synced=allSynced&&!localChanged&&!cloudChanged;
  return {
    code:''+Number(localChanged)+Number(cloudChanged)+Number(synced),
    localChanged,cloudChanged,synced,
    baseKnown,cloudKnown,localKnown,loaded,
    unknownCount,conflictCount,total:childStates.length
  };
}

const c=(id,description,request,response,example,options={})=>
  apiContract(id,description,request,response,{request:example,response:null},options);

const sm={allowedIdentities:['sapi','mapi'],defaultIdentity:'sapi'};

export const storageContracts=[
  c('storage.account.usage','Read authoritative account cloud quota and byte breakdown.',{},'usage',{},{transport:'http',...sm}),
  c('storage.index.page','Read a bounded cloud virtual path index page with snapshot generation.',{prefix:'virtual path/...',after:'string?',limit:'integer?',generation:'integer?',chronological:'boolean?'},{items:'head[]',nextCursor:'string|null',generation:'integer'},{prefix:'virtual path/chat/',limit:50},{transport:'http',...sm}),
  c('storage.scope.head','Read a current cloud block head or an exact full chat erasure fence without reading payload.',{path:'virtual path/...'},{head:'revision|null',erased:'boolean for full chat folder'},{path:'virtual path/chat/id/block/1'},{transport:'http',...sm}),
  c('storage.block.commit','Commit a verified bounded data block using expected cloud head.',{path:'virtual path/...',expected:'revision|null',id:'uuid',hash:'SHA256',bytes:'binary',recordOrder:'integer?'},{revision:'hash',state:'committed'},{path:'virtual path/chat/id/block/1',expected:null},{transport:'stream'}),
  c('storage.block.read','Download a verified current or historical owned block.',{path:'virtual path/...',revision:'hash?'},'binary',{path:'virtual path/chat/id/block/1'},{transport:'stream'}),
  c('storage.manifest.publish','Atomically publish a domain manifest with CAS, blob refcounting, and quota checks.',{manifest:'manifest',id:'uuid',expected:'manifestId|null',pinned:'boolean?'},{manifestId:'hash',generation:'integer',state:'committed'},{id:'<uuid>',expected:null},{transport:'http'}),
  c('storage.manifest.read','Read a current or historical manifest without downloading block payloads.',{path:'virtual path/...',manifestId:'hash?'},'manifest',{path:'virtual path/chat/room/'},{transport:'http',...sm}),
  c('storage.sync.state','Derive three binary synchronization bits from observed versions.',{localHead:'hash|null',cloudHead:'hash|null',base:'hash|null?',baseLocalHead:'hash|null?',baseCloudHead:'hash|null?',baseKnown:'boolean',cloudKnown:'boolean',pending:'boolean',loaded:'boolean',localKnown:'boolean?'},'sync state',{baseKnown:false,cloudKnown:false},{runtime:'browser-instance',method:'syncState'}),
  c('storage.lru.set','Set the authenticated account LRU preference.',{enabled:'boolean'},'preference',{enabled:false},{transport:'http'}),
  c('storage.lru.touch','Flush batched LRU access timestamps for paths.',{paths:'string[]'},'updated count',{paths:['chat/room/']}),
  c('storage.lru.plan','Preview safe cloud LRU eviction candidates without deleting data.',{neededBytes:'integer?'},'lru plan',{neededBytes:1048576},{transport:'http'}),
  c('storage.lru.reclaim','Execute safe cloud LRU reclamation for non-pinned or replica-confirmed entries.',{neededBytes:'integer?'},'reclaim result',{neededBytes:1048576},{transport:'http'}),
  c('storage.direct.authorize','Issue a bounded short-lived direct upload authorization for large objects.',{path:'virtual path/...',hash:'SHA256',size:'integer'},'upload grant',{path:'virtual path/files/a.bin',size:2097152},{transport:'http'}),
  c('storage.direct.finalize','Verify direct-uploaded object integrity and commit quota/blob metadata.',{uploadId:'uuid'},'commit result',{uploadId:'<uuid>'},{transport:'http'}),
  c('storage.cleanup.staging','Clean expired unpublished block/direct reservations and pruned aborted tombstones.',{},'cleanup counters',{}),
  c('storage.reconcile.orphans','Reconcile late-arriving or orphaned object keys past the grace horizon.',{prefix:'string?',cursor:'string?',limit:'integer?'},'reconcile counters',{}),
  c('storage.file.download','Backup selected virtual paths and all retained cloud version history.',{paths:'virtual path[]'},'backup manifest and blobs',{paths:['virtual path/chat/']},{transport:'stream',...sm}),
  c('storage.file.delete','Preview or permanently erase selected paths, history, shared refs, and tombstones.',{paths:'virtual path[]',plan:'string?',confirm:'boolean?',deviceId:'string?'},'deletion preview or job',{paths:['virtual path/chat/room/'],confirm:false},{transport:'http'}),
  c('storage.delete.ack','Acknowledge device erasure completion and fetch pending erasure directives.',{deviceId:'string',paths:'string[]?'},'pending and ack status',{deviceId:'dev-1'},{transport:'http'}),
  c('storage.file.uploadrecover','Preview or restore a verified backup including versions without losing destination data.',{target:'virtual path?',backup:'object',plan:'string?',confirm:'boolean?'},'restore preview or job',{confirm:false},{transport:'stream'}),
  c('storage.job.status','Read status and checkpoint of an owned durable storage job.',{id:'uuid'},'job status',{id:'<uuid>'},{transport:'http',...sm}),
  c('storage.job.list','List recent owned durable storage jobs.',{limit:'integer?'},'job list',{limit:20},{transport:'http',...sm}),
  c('storage.job.cancel','Cancel a queued or running owned durable storage job.',{id:'uuid'},'job status',{id:'<uuid>'},{transport:'http'}),
  c('storage.job.delete.objects','Remove account-scoped keys from a durable delete checkpoint.',{owner:'uuid',keys:'array'},'delete counters',{}),
  c('storage.job.claim','Claim a lease-protected durable storage job for background execution.',{lease:'uuid',leaseSeconds:'integer?'},'job or null',{lease:'<uuid>'}),
  c('storage.job.save','Commit a checkpoint or terminal status for a claimed storage job.',{id:'uuid',lease:'uuid',revision:'integer',state:'string',checkpoint:'object?',result:'object?',errorCode:'string?'},'job or null',{id:'<uuid>',lease:'<uuid>',revision:1,state:'running'}),
  localApi('storage.sync.observe','observe','Compare persisted local and remote baselines for one block or manifest without loading cloud bytes.',{path:'virtual path/...'},'sync state',{path:'virtual path/chat/id/block/1'},null),
  localApi('storage.sync.write','write','Persist a bounded local binary block before synchronization.',{path:'virtual path/...',bytes:'binary'},'local hash',{path:'virtual path/chat/id/block/1'},null),
  localApi('storage.sync.push','push','Resume or commit one durable pending block operation; never overwrite a remote conflict.',{path:'virtual path/...'},'commit status',{path:'virtual path/chat/id/block/1'},null),
  localApi('storage.sync.pull','pull','Load one verified cloud block on demand; reject dirty local blocks.',{path:'virtual path/...'},'load status',{path:'virtual path/chat/id/block/1'},null),
  localApi('storage.local.download','download','Download a selected local version graph and referenced blobs, including retained branches.',{paths:'virtual path[]'},'backup Blob',{paths:['virtual path/chat/']},null,{transport:'stream'}),
  localApi('storage.local.uploadrecover','uploadrecover','Verify and import a local backup after generation-bound confirmation; preserve unrelated records.',{file:'Blob',confirm:'boolean',expectedHash:'hash?',expectedGeneration:'integer?'},'preview or committed revision',{},null,{transport:'stream'}),
  localApi('storage.local.page','readPage','Cursor-based local record page with generation validation.',{prefix:'string?',after:'string?',limit:'integer?',generation:'integer?',metadataOnly:'boolean?'},'record page',{},null),
];
