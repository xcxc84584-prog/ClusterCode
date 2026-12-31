import {apiContract,localApi} from './api-contract.mjs';
export const storageProtocol=Object.freeze({blockBytes:1048576,maxPage:200,defaultPage:50});
export const storageQuotaDefaults=Object.freeze({visitor:0,user:5_000_000_000,member1:10_000_000_000});
const hash=/^[a-f0-9]{64}$/;
export const isStorageHash=value=>typeof value==='string'&&hash.test(value);
export function storageQuota(identity,policy={}){
 if(!identity||identity.type==='blacklist'||identity.type==='visitor')return 0;
 if(identity.type==='user')return policy.storageUserQuotaGB===undefined?storageQuotaDefaults.user:policy.storageUserQuotaGB*1_000_000_000;
 if(identity.type==='member'&&identity.memberLevel===1)return policy.storageMember1QuotaGB===undefined?storageQuotaDefaults.member1:policy.storageMember1QuotaGB*1_000_000_000;
 return null; // unconfigured membership must not inherit an unlimited quota
}
export function storagePath(path,{root=false}={}){
 if(typeof path!=='string'||path.length>2048||!path.startsWith('virtual path/'))throw Object.assign(Error('Invalid virtual path'),{code:'INVALID_PATH'});
 const relative=path.slice(13).replace(/\/$/,'');
 if(!relative){if(root)return '';throw Object.assign(Error('Root is not a file'),{code:'INVALID_PATH'});}
 if(relative.split('/').some(p=>!p||p==='.'||p==='..'||/[\\\x00-\x1f\x7f]/.test(p)||/%(?:2f|5c|00|2e)/i.test(p)))throw Object.assign(Error('Invalid virtual path component'),{code:'INVALID_PATH'});
 return relative;
}
export function syncState({localHead=null,cloudHead=null,base=null,baseLocalHead=base,baseCloudHead=base,baseKnown=false,cloudKnown=false,pending=false,loaded=false,localKnown=loaded||localHead!==null||baseLocalHead===null}={}){
 const localChanged=!!pending||(baseKnown&&localKnown&&localHead!==baseLocalHead),cloudChanged=cloudKnown&&baseKnown&&cloudHead!==baseCloudHead;
 const synced=baseKnown&&cloudKnown&&localKnown&&!localChanged&&!cloudChanged;
 return {code:''+Number(localChanged)+Number(cloudChanged)+Number(synced),localChanged,cloudChanged,synced,baseKnown,cloudKnown,localKnown,loaded};
}
const c=(id,description,request,response,example,options={})=>apiContract(id,description,request,response,{request:example,response:null},options);
export const storageContracts=[
 c('storage.account.usage','Read authoritative account cloud quota and committed/reserved bytes.',{},'usage',{},{transport:'http'}),
 c('storage.index.page','Read a bounded cloud virtual path index page.',{prefix:'virtual path/...',after:'string?',limit:'integer?'},{items:'head[]',nextCursor:'string|null'},{prefix:'virtual path/chat/',limit:50},{transport:'http'}),
 c('storage.scope.head','Read a current cloud block head without reading payload.',{path:'virtual path/...'},{head:'revision|null'},{path:'virtual path/chat/id/block/1'},{transport:'http'}),
 c('storage.block.commit','Commit a verified bounded data block using expected cloud head.',{path:'virtual path/...',expected:'revision|null',id:'uuid',hash:'SHA256',bytes:'binary'},{revision:'hash',state:'committed'},{path:'virtual path/chat/id/block/1',expected:null},{transport:'stream'}),
 c('storage.block.read','Download a verified current or historical owned block.',{path:'virtual path/...',revision:'hash?'},'binary',{path:'virtual path/chat/id/block/1'},{transport:'stream'}),
 c('storage.sync.state','Derive three binary synchronization bits from observed versions.',{localHead:'hash|null',cloudHead:'hash|null',base:'hash|null?',baseLocalHead:'hash|null?',baseCloudHead:'hash|null?',baseKnown:'boolean',cloudKnown:'boolean',pending:'boolean',loaded:'boolean',localKnown:'boolean?'},'sync state',{baseKnown:false,cloudKnown:false},{runtime:'browser-instance',method:'syncState'}),
 c('storage.lru.set','Set the authenticated account LRU preference.',{enabled:'boolean'},'preference',{enabled:false},{transport:'http'}),
 c('storage.cleanup.staging','Clean expired unpublished block reservations without touching committed content.',{},'cleanup counters',{}),
 c('storage.file.download','Backup selected virtual paths and their retained version history.',{paths:'virtual path[]'},'backup stream',{paths:['virtual path/chat/']},{transport:'stream'}),
 c('storage.file.delete','Permanently erase selected paths and their historical references after a confirmed plan.',{paths:'virtual path[]',plan:'string?',confirm:'boolean'},'deletion job',{paths:['virtual path/chat/room/'],confirm:false},{transport:'http'}),
 c('storage.file.uploadrecover','Restore a verified local backup including available versions.',{target:'virtual path?',backup:'binary stream'},'restore job',{target:'virtual path/chat/'},{transport:'stream'}),
 localApi('storage.sync.observe','observe','Compare persisted local and remote baselines for one block, without loading cloud bytes.',{path:'virtual path/...'},'sync state',{path:'virtual path/chat/id/block/1'},null),
 localApi('storage.sync.write','write','Persist a bounded local binary block before synchronization.',{path:'virtual path/...',bytes:'binary'},'local hash',{path:'virtual path/chat/id/block/1'},null),
 localApi('storage.sync.push','push','Resume or commit one durable pending block operation; never overwrite a remote conflict.',{path:'virtual path/...' },'commit status',{path:'virtual path/chat/id/block/1'},null),
 localApi('storage.sync.pull','pull','Load one verified cloud block on demand; reject dirty local blocks.',{path:'virtual path/...' },'load status',{path:'virtual path/chat/id/block/1'},null),
 localApi('storage.local.download','download','Download a selected local version graph and referenced blobs, including retained branches.',{paths:'virtual path[]'},'backup Blob',{paths:['virtual path/chat/']},null,{transport:'stream'}),
 localApi('storage.local.uploadrecover','uploadrecover','Verify and import a local backup after generation-bound confirmation; preserve unrelated records.',{file:'Blob',confirm:'boolean',expectedHash:'hash?',expectedGeneration:'integer?'},'preview or committed revision',{},null,{transport:'stream'}),
 localApi('storage.local.page','readPage','Cursor-based local record page with generation validation.',{prefix:'string?',after:'string?',limit:'integer?',generation:'integer?',metadataOnly:'boolean?'},'record page',{},null),
];
