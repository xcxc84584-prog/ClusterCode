import {createLocalStorageModel} from './local-storage.mjs';
import {tokenize} from '../../contracts/public/command-parser.mjs';
const usage='storage local recover -List | recover <path> -Info|-Log|-Auto|-Node KEY|-Version ID -Confirm; storage local history clean <path> <retainedVersion> [-Sub ID] [-Confirm]; delete <path> -All|-Sub ID|-Recursive -Confirm; trash list|mark|restore|clean; gc [-Confirm [-AllowAdopted]]; storage local document create <path>; info|read|write|commit|pending <path> [-Sub ID]; read <path> -Start B -Bytes N; write <path> -Start B -Bytes N -Input text -Base ID; meter|threshold; snapshot list <path>; cache status|capacity [bytes]|clean <days> [-Confirm]|lrf status; backup full|diff [-IncludeDirty] [-Latest|-History]|list|info ID|verify ID|status|delete ID -Confirm|retention [500MB 30day 3group]|clean [-Confirm]|restore ID [-Confirm]|tasks|retry ID|cancel ID -Confirm|catalog rebuild|extract ID <path> -To <newPath> [-Sub ID]; file list|info|create|switch <path>; identity [path]|acquire|release|lock|unlock <path>|device|requests|locks|reject|cancel|advance <RequestID>|folder <path>; storage local version list|show|restore <path> [VersionID]; version list [limit] [-Before HASH] | version show HASH | version files TIME|HASH <value> | version restore TIME|HASH <path|*> <value> [-Confirm] | version verify | version branch list|select|archive|recover <id> [-Confirm] | storage [local] status|usage|verify|list [cluster/local/path]|mount status';
export function renderFileDirectory(files){
 const root=new Map();
 for(const f of files){const parts=f.path.split('/');let node=root;for(const [i,part] of parts.entries()){if(!node.has(part))node.set(part,{children:new Map(),kind:null});const entry=node.get(part);if(i===parts.length-1)entry.kind=f.kind;node=entry.children;}}
 const lines=['/'];
 function walk(node,prefix){const entries=[...node].sort(([a],[b])=>a.localeCompare(b));entries.forEach(([name,v],i)=>{const last=i===entries.length-1;lines.push(prefix+(last?'└── ':'├── ')+name+(v.kind?' ['+v.kind+']':''));walk(v.children,prefix+(last?'    ':'│   '));});}
 walk(root,'');return lines.join('\n');
}
export const isLocalCommand=line=>/^\s*(?:diagnosis\s+)?(?:version|storage)(?:\s|$)|^\s*(?:help|get-help|\?)\s+(?:diagnosis\s+)?(?:version|storage)(?:\s|$)/i.test(line);
export const localCliCatalog=Object.freeze([
 'storage local recover','storage local history','storage local delete','storage local trash','storage local gc',
 'storage local document','storage local meter','storage local threshold','storage local snapshot',
 'storage local cache','storage local backup','storage local file','storage local identity','storage local version',
 'storage status','storage usage','storage verify','storage list','storage mount',
 'version list','version show','version files','version restore','version verify','version branch'
].map(command=>Object.freeze({command,executionLocation:'browser-local',runtime:'browser-instance'})));
function waitForScope(scope,signal){
 if(!signal)return scope({});
 signal.throwIfAborted();
 return new Promise((resolve,reject)=>{
  const abort=()=>{signal.removeEventListener('abort',abort);reject(signal.reason);};
  signal.addEventListener('abort',abort,{once:true});
  Promise.resolve().then(()=>{signal.throwIfAborted();return scope({signal});}).then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));
 });
}
function flags(args,allowed){
 const result={};
 for(let i=0;i<args.length;i+=2){const name=args[i]?.toLowerCase();if(!allowed.includes(name)||name in result||i+1>=args.length)throw Error('INVALID_PARAMETER');result[name]=args[i+1];}
 return result;
}
async function managedCommand(d,op,mode,args,signal){
 const requirePath=()=>{if(!mode?.startsWith('cluster/local/'))throw Error('INVALID_DOCUMENT_PATH');};
 const select=(rest,allowed=[])=>flags(rest,['-sub',...allowed]);
 async function all(){const out=[];for(const path of new Set([...await d.list(),...(await d.trash()).map(f=>f.path)])){signal?.throwIfAborted();for(const member of (await d.info(path)).members)out.push({path,member:member.id,...member.identity});}return out;}
 async function epoch(path,sub){const state=await d.status(path,sub);if(state.status!=='EDITING')throw Error('IDENTITY_NOT_HELD');return state.epoch;}
 if(op==='document'&&mode==='create'&&args.length===1)return d.create(args[0]);
 if(op==='file'){
  const [path,...rest]=args;const action=mode?.toLowerCase();
  if(action==='switch'&&rest.length===1)return d.switchMain(path,rest[0]);
  const f=select(rest,['-version']);if(action==='create')return d.createSub(path,f['-sub'],f['-version']);
  if((action==='list'||action==='info')&&!f['-version']){const info=await d.info(path);return f['-sub']?info.members.find(x=>x.id===f['-sub'])??null:info;}
  throw Error('INVALID_FILE_COMMAND');
 }
 if(op==='identity'){
  const action=mode?.toLowerCase();
  if(!mode&&!args.length||action==='requests'&&!args.length||action==='locks'&&!args.length){const rows=await all();return action==='requests'?rows.filter(x=>x.requestId):action==='locks'?rows.filter(x=>x.mode==='long'):rows;}
  if(action==='device'&&!args.length)return {device:await d.device()};
  if(mode?.startsWith('cluster/local/')){const f=select(args);return d.status(mode,f['-sub']);}
  if(['reject','cancel','advance'].includes(action)&&args.length===1){const row=(await all()).find(x=>x.requestId===args[0]);if(!row)throw Error('REQUEST_NOT_FOUND');return d[action](row.path,row.member,args[0]);}
  const [path,...rest]=args;const f=select(rest,action==='lock'?['-device','-hours']:[]),sub=f['-sub'];
  if(action==='folder'&&!rest.length)return d.folderAccess(path);
  if(action==='acquire')return d.request(path,sub);
  if(action==='release')return d.release(path,sub,await epoch(path,sub));
  if(action==='unlock')return d.unlock(path,sub);
  if(action==='lock'){if(f['-device']!==await d.device())throw Error('DEVICE_MISMATCH');return d.lock(path,sub,await epoch(path,sub),Number(f['-hours']));}
  throw Error('INVALID_IDENTITY_COMMAND');
 }
 if(op==='version'){
  const [path,...rest]=args,action=mode?.toLowerCase(),hasVersion=['show','restore'].includes(action);
  const version=hasVersion?rest.shift():null,f=select(rest),sub=f['-sub'];
  if(action==='list')return d.versions(path,sub);
  if(action==='show'&&version){const w=await d.readWindow(path,sub,{version,working:false});return w.end===w.size?w.text:w;}
  if(action==='restore'&&version)return d.restore(path,sub,await epoch(path,sub),version);
  throw Error('INVALID_DOCUMENT_VERSION_COMMAND');
 }
 if(op==='meter'&&!mode)return d.meter();
 if(op==='threshold'&&!mode)return (await d.meter()).thresholds;
 if(op==='snapshot'&&mode==='list'&&args.length){const [path,...rest]=args,f=select(rest),info=await d.info(path);return info.members.find(m=>m.id===(f['-sub']??info.main))?.snapshots??[];}
 if(op==='pending'&&!mode)return d.meter();
 if(op==='commit'&&!mode){const result=[];for(const path of await d.list()){const info=await d.info(path);for(const m of info.members)if(m.identity.status==='EDITING'){const w=await d.draftInfo(path,m.id);if(w)result.push({path,member:m.id,...await d.commit(path,m.id,m.identity.epoch,w.revision)});}}return result;}
 if(['info','read','write','commit','pending'].includes(op)){
  requirePath();const f=select(args,op==='write'?['-input','-base','-start','-bytes']:op==='read'?['-version','-start','-bytes']:[]),sub=f['-sub'];
  if(op==='info')return d.info(mode);
  if(op==='read'){const explicit=f['-start']!==undefined||f['-bytes']!==undefined,w=await d.readWindow(mode,sub,{version:f['-version'],working:false,start:Number(f['-start']??0),limit:Number(f['-bytes']??128000),signal});return explicit||w.end!==w.size?w:w.text;}
  if(op==='write'){if(!Object.hasOwn(f,'-input')||!f['-base'])throw Error('MISSING_PARAMETER');const e=await epoch(mode,sub);if(f['-start']!==undefined||f['-bytes']!==undefined){if(f['-start']===undefined||f['-bytes']===undefined)throw Error('MISSING_RANGE');const w=await d.readWindow(mode,sub,{start:Number(f['-start']),limit:Number(f['-bytes']),signal});if(w.head!==f['-base'])throw Error('STALE_BASE');return d.stageWindow(mode,sub,e,w,f['-input'],{signal});}return d.stage(mode,sub,e,f['-base'],f['-input']);}
  const work=await d.draftInfo(mode,sub);
  if(op==='pending')return work?{base:work.base,revision:work.revision,bytes:work.delta?.total??null,size:work.size,dirty:true,failedBlocks:work.failedBlocks??[]}:{dirty:false};
  return d.commit(mode,sub,await epoch(mode,sub),work?.revision);
 }
 throw Error(usage);
}
export function createVersionCLI(scope,options={}){
 let preview,backupPreview;const fileSession=options.fileSession??crypto.randomUUID();
 return async(line,{signal}={})=>{
  signal?.throwIfAborted();const words=tokenize(line);if(/^help$|^get-help$|^\?$/i.test(words[0]))return usage;
  if(words[0]?.toLowerCase()==='diagnosis')words.shift();
  if(words[0]?.toLowerCase()==='storage'&&words[1]?.toLowerCase()==='local')words.splice(1,1);
  const [group,operation,mode,...args]=words,op=operation?.toLowerCase(),kind=group?.toLowerCase();
  if(!operation)return usage;
  const owner=await waitForScope(scope,signal);signal?.throwIfAborted();if(preview?.owner!==owner)preview=null;if(backupPreview?.owner!==owner)backupPreview=null;
  const local=await createLocalStorageModel(owner,{...options,fileSession});
  try{
   signal?.throwIfAborted();
   if(kind==='storage'){
    if(op==='recover'){
     if(mode==='-List'&&!args.length)return await local.recovery.logs();
     if(!mode?.startsWith('cluster/local/'))throw Error('INVALID_PATH');
     if(args.length===1&&['-Info','-Log'].includes(args[0]))return await local.recovery.logs(mode);
     if(args[0]==='-Auto'){const f=flags(args.slice(1),['-sub']);return await local.recovery.auto(mode,{member:f['-sub'],signal});}
     if(args[0]==='-Node'&&args[1]){const f=flags(args.slice(2),['-sub']);return await local.recovery.auto(mode,{node:args[1],member:f['-sub'],signal});}
     if(args[0]==='-Version'&&args[1]&&args[2]==='-Confirm'){const f=flags(args.slice(3),['-sub']);return await local.recovery.restoreOlder(mode,f['-sub'],args[1],{confirm:true,signal});}
     throw Error('RECOVERY_CONFIRM_REQUIRED_OR_INVALID_ARGUMENTS');
    }
    if(op==='history'&&mode==='clean'){
     const [path,boundary,...rest]=args,confirm=rest.at(-1)==='-Confirm';if(confirm)rest.pop();const f=flags(rest,['-sub']);
     if(!path||!boundary)throw Error('INVALID_HISTORY_COMMAND');const result=await local.documents.pruneHistory(path,f['-sub'],boundary,{confirm});
     return confirm?{...result,cleanup:await local.cleanupOrphans({confirm:true,signal})}:result;
    }
    if(op==='delete'){
     if(!mode||args.at(-1)!=='-Confirm')throw Error('CONFIRM_REQUIRED');
     if(args.length===2&&args[0]==='-Recursive')return {...await local.documents.purgeFolder(mode,{confirm:true}),cleanup:await local.cleanupOrphans({confirm:true,signal})};
     if(args.length===2&&args[0]==='-All')return {...await local.documents.purge(mode,{confirm:true}),cleanup:await local.cleanupOrphans({confirm:true,signal})};
     if(args.length===3&&args[0]==='-Sub')return {...await local.documents.purge(mode,{member:args[1],confirm:true}),cleanup:await local.cleanupOrphans({confirm:true,signal})};
     throw Error('INVALID_DELETE_COMMAND');
    }
    if(op==='trash'){
     if(mode==='list'&&!args.length)return await local.documents.trash();
     if(['mark','restore'].includes(mode)&&args.length===2&&args[1]==='-Confirm')return await local.documents[mode==='mark'?'markDeleted':'restoreDeleted'](args[0],{confirm:true});
     if(mode==='clean'&&(!args.length||args.length===1&&args[0]==='-Confirm')){
      const confirm=args.length===1,result=await local.documents.cleanTrash({confirm});return confirm?{...result,cleanup:await local.cleanupOrphans({confirm:true,signal})}:result;
     }
     throw Error('INVALID_TRASH_COMMAND');
    }
    if(op==='gc'&&(mode===undefined&&!args.length||mode==='-Confirm'&&(!args.length||args.length===1&&args[0]==='-AllowAdopted')))return await local.cleanupOrphans({confirm:mode==='-Confirm',allowAdopted:args[0]==='-AllowAdopted',signal});
    if(op==='backup'){
     const action=mode?.toLowerCase();
     if(['full','diff'].includes(action)){const opts=args.map(a=>a.toLowerCase());if(opts.some(a=>!['-includedirty','-latest','-history'].includes(a))||new Set(opts).size!==opts.length||opts.includes('-latest')&&opts.includes('-history'))throw Error('INVALID_ARGUMENT');return await local.backup.create(action.toUpperCase(),{includeDirty:opts.includes('-includedirty'),latestOnly:opts.includes('-latest')?true:opts.includes('-history')?false:undefined});}
     if(action==='list'&&!args.length)return await local.backup.list();
     if(action==='status'&&!args.length)return await local.backup.status();
     if(action==='info'&&args.length===1)return await local.backup.info(args[0]);
     if(action==='verify'&&args.length===1)return await local.backup.verify(args[0]);
     if(action==='restore'&&args.length===1){const plan=await local.backup.previewRestore(args[0]);backupPreview={owner,plan};return plan;}
     if(action==='restore'&&args.length===2&&args[1]==='-Confirm'){const plan=backupPreview?.plan;backupPreview=null;return await local.backup.restore(args[0],{plan,signal});}
     if(action==='tasks'&&!args.length)return await local.backup.tasks();
     if(action==='retry'&&args.length===1)return await local.backup.retry(args[0],{signal});
     if(action==='cancel'&&args.length===2&&args[1]==='-Confirm')return await local.backup.cancel(args[0]);
     if(action==='catalog'&&args.length===1&&args[0]==='rebuild')return await local.backup.rebuildCatalog();
     if(action==='extract'&&args.length>=4){const [id,path,...rest]=args,f=flags(rest,['-to','-sub']);if(!f['-to'])throw Error('MISSING_TARGET');return await local.backup.extract(id,path,f['-to'],{member:f['-sub'],signal});}
     if(action==='delete'&&args.length===2&&args[1]==='-Confirm')return await local.backup.remove(args[0]);
     if(action==='clean'&&(!args.length||args.length===1&&args[0]==='-Confirm'))return await local.backup.cleanup({preview:!args.length});
     if(action==='retention'){
      if(!args.length)return await local.backup.retention();
      const settings={};for(const arg of args){const match=/^(\d+)(MB|GB|day|group)$/i.exec(arg);if(!match)throw Error('INVALID_RETENTION');const unit=match[2].toLowerCase(),number=Number(match[1]),key=unit==='day'?'days':unit==='group'?'groups':'bytes';if(Object.hasOwn(settings,key))throw Error('INVALID_RETENTION');settings[key]=number*(unit==='mb'?1e6:unit==='gb'?1e9:1);}
      return await local.backup.retention(settings);
     }
     throw Error('INVALID_BACKUP_COMMAND');
    }
    if(op==='cache'){
     if(mode==='status'&&!args.length||mode==='lrf'&&args.length===1&&args[0]==='status')return await local.cache.status();
     if(mode==='capacity'&&args.length===0)return await local.cache.status();
     if(mode==='capacity'&&args.length===1){if(args[0].toLowerCase()==='auto')return await local.cache.capacity(null);const n=/^(\d+)(B|KB|MB|GB)?$/i.exec(args[0]);if(!n)throw Error('INVALID_CAPACITY');const scale={B:1,KB:1e3,MB:1e6,GB:1e9}[n[2]?.toUpperCase()??'B'];return await local.cache.capacity(Number(n[1])*scale);}
     if(mode==='clean'&&(args.length===1||args.length===2&&args[1]==='-Confirm')){const n=/^(\d+(?:\.\d+)?)day$/i.exec(args[0]);if(!n)throw Error('Only idle-day cleanup is currently implemented');return await local.cache.cleanIdle(Number(n[1]),{preview:args[1]!=='-Confirm'});}
     throw Error('INVALID_CACHE_COMMAND');
    }
    if(['document','file','identity','version','info','read','write','commit','pending','meter','threshold','snapshot'].includes(op))return await managedCommand(local.documents,op,mode,args,signal);
    if(op==='list'&&!args.length)return {paths:await local.listPaths(mode,{signal})};
    if(op==='mount'&&mode==='status'&&!args.length)return await local.folder.check();
    if(words.length!==2)throw Error('Invalid storage arguments');
    if(op==='status')return await local.inspect({signal});if(op==='usage')return await local.usage({signal});if(op==='verify')return await local.verify({signal});
   }
   if(kind==='version'){
    if(op==='list'){
     const limit=mode===undefined?100:Number(mode);if((args.length!==0&&(args.length!==2||args[0]!=='-Before'))||!Number.isInteger(limit)||limit<1||limit>200)throw Error('Usage: version list [limit 1–200] [-Before HASH]');
     const rows=await local.list({limit,before:args[1],signal});const columns=['TIME','HASH','TYPE','BRANCH','SIZE','FILES'];
     const cells=rows.map(row=>columns.map(k=>String(row[k]))),widths=columns.map((c,i)=>Math.max(c.length,...cells.map(row=>row[i].length)));
     return [columns,...cells].map(row=>row.map((v,i)=>v.padEnd(widths[i])).join('  ').trimEnd()).join('\n');
    }
    if(op==='verify'&&words.length===2)return await local.verify({signal});
    if((op==='files'||op==='show')&&['TIME','HASH'].includes(mode?.toUpperCase())&&args.length===1){const r=await local.files(mode.toUpperCase(),args[0],{signal});return 'HASH: '+r.hash+'\nTIME: '+new Date(r.time).toISOString()+'\n'+renderFileDirectory(r.files)+'\nTOTAL: '+r.files.length;}
    if(op==='restore'&&['TIME','HASH'].includes(mode?.toUpperCase())&&(args.length===2||args.length===3&&args[2]==='-Confirm')){
     const key=JSON.stringify([mode.toUpperCase(),args[0],args[1]]);
     if(args[2]==='-Confirm'){const plan=preview;preview=null;if(!plan||plan.key!==key)throw Error('CONFIRM_REQUIRED: preview the same restore command first');return await local.restore(mode.toUpperCase(),args[1],args[0],{confirm:true,expectedHash:plan.hash,expectedGeneration:plan.generation,signal});}
     const result=await local.restore(mode.toUpperCase(),args[1],args[0],{signal});preview={...result,owner,key};return result;
    }
    if(op==='branch'&&mode==='list'&&!args.length)return await local.branch('list',undefined,{signal});
    if(op==='branch'&&['select','archive','recover'].includes(mode)&&args.length===2&&args[1]==='-Confirm')return await local.branch(mode,args[0],{confirm:true,signal});
   }
   throw Error(usage);
  }finally{await local.close();}
 };
}
