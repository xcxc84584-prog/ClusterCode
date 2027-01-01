import {localApi} from './api-contract.mjs';
import {runtimePolicyDefaults as defaults} from './iam-policy.mjs';
export const localStorageDefaults=Object.freeze({localFlushMs:defaults.localFlushMs,localSnapshotEvery:defaults.localSnapshotEvery,localStorageWarningPercent:defaults.localStorageWarningPercent});
const spec=(id,method,description,request,response,options={})=>localApi(id,method,description,request,response,{},null,options);
export const apiContracts=[
 spec('storage.local.stage','stage','Stage an owned local object change',{path:'string',value:'plain JSON-like data, undefined, Blob or File; null deletes'},'void'),
 spec('storage.local.flush','flush','Commit pending local changes atomically',{},'void'),
 spec('storage.local.retry','retry','Retry pending local changes without discarding them',{},'void'),
 spec('storage.local.status','status','Read this connection pending state',{},'status'),
 spec('storage.local.inspect','inspect','Read committed storage metadata and responding-tab pending state',{},'status'),
 spec('storage.local.read','readAll','Read owned stored records by prefix or exact keys',{prefix:'string?',keys:'string[]?'},'records'),
 spec('storage.local.usage','usage','Read logical account payload size and estimated browser origin quota',{},'usage'),
 spec('storage.local.list','listPaths','List owned local virtual paths without decoding payloads',{path:'string?'},'string[]'),
 spec('storage.local.mount.status','folder.check','Check the persistent local Folder permission and identity',{},'mount status'),
 spec('storage.local.document.create','documents.create','Import an owned UTF-8 document in bounded blocks',{path:'string',text:'string|Blob'},'document identity'),
 spec('storage.local.document.window','documents.readWindow','Read a bounded UTF-8 window at a fixed member version',{path:'string',member:'string?',options:'byte range, version, working state'},'window token and text'),
 spec('storage.local.document.edit','documents.stageWindow','Persist a minimal edit against an exact immutable window and identity',{path:'string',member:'string?',epoch:'integer',window:'window token',text:'string'},'working revision'),
 spec('storage.local.document.commit','documents.commit','Commit an owned member working revision',{path:'string',member:'string?',epoch:'integer',revision:'string'},'member version'),
 spec('storage.local.meter','documents.meter','Read managed-document logical delta counters and thresholds',{},'delta meter'),
 spec('storage.local.cache.status','cache.status','Read actual split-block residency and configured capacity',{},'cache status'),
 spec('storage.local.cache.capacity','cache.capacity','Configure a local split-block byte limit',{capacity:'integer|null'},'cache status'),
 spec('storage.local.backup.create','backup.create','Write and independently verify a fixed local Full or Diff',{kind:'FULL|DIFF',options:'includeDirty?'},'backup record'),
 spec('storage.local.backup.verify','backup.verify','Verify independent local physical backup and Full dependency',{id:'string'},'integrity'),
 spec('storage.local.backup.preview','backup.previewRestore','Compare verified backup and current logical managed file set without mutation',{id:'string'},'restore preview'),
 spec('storage.local.backup.extract','backup.extract','Recover one verified member to a NEW local path without overwrite',{id:'string',path:'string',target:'string',member:'string?'},'new document'),
 spec('storage.local.backup.status','backup.status','Read local backup retention and metering state',{},'backup status'),
 spec('version.list','list','Read bounded local version history',{limit:'integer',before:'timestamp?'},'version[]'),
 spec('version.files','files','Read version file change index',{mode:'TIME|HASH',value:'string'},'change index'),
 spec('version.restore','restore','Restore an owned object with explicit confirmation',{mode:'TIME|HASH',value:'string',path:'string',confirm:'boolean',expectedHash:'string?',expectedGeneration:'integer?'},'preview or revision'),
 spec('version.branch','branch','Read or change owned branch references',{action:'list|select|archive|recover',id:'string',confirm:'boolean'},'branches'),
 spec('version.verify','verify','Reconstruct and verify local versions',{},'integrity'),
 spec('data.stream.read','readChunks','Pull Blob or ReadableStream chunks',{source:'Blob|ReadableStream<Uint8Array|ArrayBuffer|ArrayBufferView>'},'AsyncIterable<Uint8Array>',{transport:'stream'}),
 spec('data.stream.pipe','pipeData','Pipe data with bounded backpressure and cancellation',{source:'Blob|ReadableStream<binary>',destination:'WritableStream<Uint8Array>'},'bytes',{transport:'stream'})
];
