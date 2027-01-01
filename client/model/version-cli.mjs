import {createLocalStorageModel} from './local-storage.mjs';
import {createCloudStorageClient} from './cloud-storage.mjs';
import {createRecordSync} from './record-sync.mjs';
import {createBlockSync} from './block-sync.mjs';
import {decodeValue} from '../data/version.mjs';
import {sha256} from '../data/stream.mjs';
import {tokenize} from '../../contracts/public/command-parser.mjs';
import {runtimePolicyDefaults} from '../../contracts/public/iam-policy.mjs';
import {storagePath,canonicalVirtualPath,storageProtocol,externalBackupsNotice} from '../../contracts/public/storage-apis.mjs';

const usage=[
  'version list [limit] [-Before HASH]',
  'version show HASH',
  'version files TIME|HASH <value>',
  'version restore TIME|HASH <path|*> <value> [-Confirm]',
  'version verify',
  'version branch list [<vp>] [-Archived]',
  'version branch select <vp> <branchId> [-Device|-Account] [-Plan <id>] [-Revision <hash>] [-Confirm]',
  'version branch archive|recover|merge [<vp>] <branchId> [-Confirm]',
  'version pointer <vp> [-Device|-Account]',
  'version pointer reset <vp> [-Device|-Account] [-Plan <id>] [-Confirm]',
  'version pointer status|cancel <opId>',
  'storage status|usage|verify',
  'storage backup status',
  'storage page <virtual path> [cursor]',
  'storage sync <virtual path>|flush',
  'storage outbox',
  'storage lru [on|off|plan|reclaim]',
  'storage device list|revoke <deviceId> [-Confirm]',
  'storage download <virtual path> [...] [-Scope local|full]',
  'storage uploadrecover [-Scope local|full] [-Confirm]',
  'storage delete <virtual path> [...] [-Plan <id>] [-Confirm]',
  'storage jobs [status <id>|cancel <id>]'
].join(' | ');

export function renderFileDirectory(files){
  const root=new Map();
  for(const f of files){
    const parts=f.path.split('/');
    let node=root;
    for(const [i,part] of parts.entries()){
      if(!node.has(part))node.set(part,{children:new Map(),kind:null});
      const entry=node.get(part);
      if(i===parts.length-1)entry.kind=f.kind;
      node=entry.children;
    }
  }
  const lines=['/'];
  function walk(node,prefix){
    const entries=[...node].sort(([a],[b])=>a.localeCompare(b));
    entries.forEach(([name,v],i)=>{
      const last=i===entries.length-1;
      lines.push(prefix+(last?'└── ':'├── ')+name+(v.kind?' ['+v.kind+']':''));
      walk(v.children,prefix+(last?'    ':'│   '));
    });
  }
  walk(root,'');
  return lines.join('\n');
}

export const isLocalCommand=line=>
  /^\s*(?:diagnosis\s+)?(?:version|storage)(?:\s|$)|^\s*(?:help|get-help|\?)\s+(?:diagnosis\s+)?(?:version|storage)(?:\s|$)/i.test(line);

function waitForScope(scope,signal,readOnly=false){
  if(!signal)return scope({readOnly});
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const abort=()=>{signal.removeEventListener('abort',abort);reject(signal.reason);};
    signal.addEventListener('abort',abort,{once:true});
    Promise.resolve().then(()=>{signal.throwIfAborted();return scope({signal,readOnly});})
      .then(resolve,reject)
      .finally(()=>signal.removeEventListener('abort',abort));
  });
}

function parseFlags(tokens){
  const positional=[];
  const flags={};
  for(let i=0;i<tokens.length;i++){
    const tok=tokens[i];
    const low=tok.toLowerCase();
    if(low==='-confirm'){flags.confirm=true;continue;}
    if(low==='-device'){flags.device=true;continue;}
    if(low==='-account'){flags.account=true;continue;}
    if(low==='-archived'){flags.archived=true;continue;}
    if(low==='-scope'&&i+1<tokens.length){flags.scope=tokens[++i].toLowerCase();continue;}
    if(low==='-plan'&&i+1<tokens.length){flags.plan=tokens[++i];continue;}
    if(low==='-branch'&&i+1<tokens.length){flags.branch=tokens[++i];continue;}
    if(low==='-revision'&&i+1<tokens.length){flags.revision=tokens[++i];continue;}
    positional.push(tok);
  }
  if(flags.device&&flags.account)throw Error('Choose either -Device or -Account');
  return {positional,flags};
}

function pointerScope(flags){
  if(flags.account)return 'account';
  return 'device';
}

function fileScopeError(){
  return Object.assign(Error('FILE_SCOPE_REQUIRED: specify a virtual path (vp/... or virtual path/...)'),{code:'FILE_SCOPE_REQUIRED'});
}

function normCliPath(vp){
  return canonicalVirtualPath(vp,{allowTimestamp:true});
}

async function ensureLocalBranchRevision(cloud,local,vp,branchId,revisionId,signal){
  if(!revisionId)return {branchId,remoteBytes:null};
  const info=await local.fileBranches(vp,{includeArchived:true,signal});
  if(info.branches?.some(b=>b.branchId===branchId&&b.headRevision===revisionId)){
    return {branchId,remoteBytes:null};
  }
  const rel=storagePath(vp,{allowTimestamp:true});
  const remoteBytes=await cloud.read(vp,{revision:revisionId,branchId:branchId!=='main'?branchId:null,signal});
  const desc=JSON.parse(new TextDecoder().decode(remoteBytes));
  if(desc.version!==1)throw Error('CORRUPT_VALUE');
  let value=null;
  if(!desc.deleted){
    const readParts=async parts=>{
      const blobs=[];
      for(const p of parts??[]){
        const bytes=await cloud.read(p.path,{signal});
        if(bytes.length!==p.size||await sha256(bytes)!==p.hash)throw Error('CORRUPT_BLOCK');
        blobs.push(bytes);
      }
      return new Blob(blobs);
    };
    const data=desc.data??JSON.parse(new TextDecoder().decode(new Uint8Array(await (await readParts(desc.parts)).arrayBuffer())));
    const blobMap=new Map((desc.blobs??[]).map(b=>[b.hash,b.parts]));
    value=await decodeValue(data,h=>readParts(blobMap.get(h)),{verify:true,signal});
  }
  await local.preserveFileConflict(rel,{
    revisionId,branchId,contentHash:desc.recordHash??null,tombstone:Boolean(desc.deleted),value
  },{signal});
  const after=await local.fileBranches(vp,{includeArchived:true,signal});
  const selected=after.branches?.some(b=>b.branchId===branchId&&b.headRevision===revisionId)?branchId:('cloud-'+revisionId);
  return {branchId:selected,remoteBytes};
}

export function createVersionCLI(scope,options={}){
  let preview,recovery,recoveryTimer,deletePlan,pointerPlan;
  const clearRecovery=()=>{clearTimeout(recoveryTimer);recovery=null;};

  return async(line,{signal}={})=>{
    signal?.throwIfAborted();
    const words=tokenize(line);
    if(/^help$|^get-help$|^\?$/i.test(words[0]))return usage;
    if(words[0]?.toLowerCase()==='diagnosis')words.shift();
    const [group,operation,mode,...args]=words;
    const op=operation?.toLowerCase();
    const kind=group?.toLowerCase();
    const m=mode?.toLowerCase();
    if(!operation)return usage;
    const readOnly=kind==='storage'&&(['outbox','status','verify','page'].includes(op)||op==='device'&&m==='list'||op==='backup'&&m==='status')
      ||kind==='version'&&(['list','show','files','verify'].includes(op)||op==='branch'&&m==='list'||op==='pointer'&&!['reset','cancel'].includes(m));
    const owner=await waitForScope(scope,signal,readOnly);
    signal?.throwIfAborted();
    if(preview?.owner!==owner)preview=null;
    if(deletePlan?.owner!==owner)deletePlan=null;
    if(pointerPlan?.owner!==owner)pointerPlan=null;
    if(recovery?.owner!==owner||kind!=='storage'||op!=='uploadrecover')clearRecovery();

    let savedDeviceToken=options.deviceToken??null;
    const cloudClient=()=>createCloudStorageClient({identityId:owner,fetcher:options.fetcher,deviceId:options.deviceId??null,deviceToken:savedDeviceToken});
    const cloudAllowed=options.cloudAllowed?.(owner)??owner!=='static-preview';
    const requireVerified=()=>{if(!cloudAllowed)throw Error('Verified user identity required');};

    if(kind==='storage'&&op==='backup'&&m==='status'&&!args.length){
      requireVerified();
      const local=await createLocalStorageModel(owner,options);
      try{
        const prefs=await local.storagePreferencesGet()??{};
        const folder=prefs.folder;
        return {scope:'device',cloudEnabled:prefs.cloudEnabled!==false,folderRemembered:Boolean(folder),
          folderPermission:folder?await folder.handle.queryPermission({mode:'readwrite'}).catch(()=> 'unavailable'):null,
          forceSync:'preview-only'};
      }finally{await local.close();}
    }

    if(kind==='storage'&&op==='device'){
      requireVerified();
      const cloud=cloudClient();
      const {positional,flags}=parseFlags(args);
      if(m==='list'&&!positional.length)return cloud.listDevices({signal});
      if(m==='revoke'&&positional.length===1){
        if(!flags.confirm){
          return {confirmRequired:true,deviceId:positional[0],scope:'device-revoke',next:'storage device revoke "'+positional[0]+'" -Confirm'};
        }
        return cloud.revokeDevice(positional[0],{signal});
      }
      throw Error('Usage: storage device list|revoke <deviceId> [-Confirm]');
    }

    if(kind==='storage'&&op==='lru'){
      if(args.length||mode!==undefined&&!['on','off','plan','reclaim'].includes(mode)){
        throw Error('Usage: storage lru [on|off|plan|reclaim]');
      }
      requireVerified();
      const cloud=cloudClient();
      if(mode==='plan')return cloud.planLru(0,{signal});
      if(mode==='reclaim')return cloud.reclaimLru(0,{signal});
      return mode?cloud.setLru(mode==='on',{signal}):cloud.usage({signal});
    }

    if(kind==='storage'&&op==='jobs'){
      requireVerified();
      const cloud=cloudClient();
      if(!mode)return cloud.jobList(20,{signal});
      if(mode==='status'&&args.length===1)return cloud.jobStatus(args[0],{signal});
      if(mode==='cancel'&&args.length===1)return cloud.jobCancel(args[0],{signal});
      throw Error('Usage: storage jobs [status <id>|cancel <id>]');
    }

    if(kind==='storage'&&op==='outbox'&&!mode){
      const sync=await createBlockSync(owner,options);
      try{return {items:await sync.listOutbox({signal})};}finally{sync.close();}
    }

    if(kind==='storage'&&op==='sync'&&mode&&!args.length){
      requireVerified();
      const sync=await createBlockSync(owner,options);
      try{
        if(mode==='flush'){
          const blockResult=await sync.resumeOutbox({signal});
          const model=await createLocalStorageModel(owner,{...options,cloudEnabled:true});
          let coordinator;
          try{coordinator=await createRecordSync(owner,model,options);return {blocks:blockResult,records:await coordinator.flush({manual:true})};}
          finally{await coordinator?.close();await model.close();}
        }
        return await sync.observe(mode,{signal});
      }finally{sync.close();}
    }

    const local=await createLocalStorageModel(owner,{...options,cloudEnabled:cloudAllowed});
    try{
      signal?.throwIfAborted();
      if(!savedDeviceToken&&options.deviceId&&local.deviceIdentityGet){
        const saved=await local.deviceIdentityGet().catch(()=>null);
        if(saved?.deviceId===options.deviceId&&saved?.deviceToken)savedDeviceToken=saved.deviceToken;
      }
      if(kind==='storage'){
        if(op==='download'&&mode){
          if(!options.saveBackup)throw Error('BACKUP_DOWNLOAD_UNAVAILABLE');
          const {positional,flags}=parseFlags([mode,...args]);
          if(!positional.length)throw Error('Usage: storage download <virtual path> [...] [-Scope local|full]');
          const backupScope=flags.scope??'local';
          if(backupScope==='full'){
            requireVerified();
            const cloudData=await cloudClient().downloadBackup(positional,{signal});
            const blob=new Blob([JSON.stringify(cloudData)],{type:'application/json'});
            await options.saveBackup(blob,'ClusterCode-full-'+new Date().toISOString().replaceAll(':','-')+'.json');
            return {
              downloadRequested:true,
              scope:'cloud-retained-history',
              paths:cloudData.paths,
              manifests:cloudData.manifests.length,
              blocks:cloudData.blocks.length,
              bytes:blob.size,
              externalBackupsNotice
            };
          }
          const result=await local.download(positional,{signal});
          signal?.throwIfAborted();
          if(await waitForScope(scope,signal)!==owner)throw Error('IDENTITY_CHANGED');
          await options.saveBackup(result.file,'ClusterCode-'+new Date().toISOString().replaceAll(':','-')+'.ccb');
          return {
            downloadRequested:true,
            paths:result.paths,
            expansions:result.expansions,
            versions:result.versions,
            blobs:result.blobs,
            bytes:result.file.size,
            scope:result.scope
          };
        }

        if(op==='uploadrecover'){
          const {flags}=parseFlags(words.slice(2));
          const recoverScope=flags.scope??'local';
          if(recoverScope==='full'){
            requireVerified();
            if(flags.confirm){
              const plan=recovery;clearRecovery();
              if(!plan||plan.scope!=='full'||plan.expires<Date.now())throw Error('CONFIRM_REQUIRED: select a backup again');
              if(await waitForScope(scope,signal)!==owner)throw Error('IDENTITY_CHANGED');
              return await cloudClient().uploadRecover({backup:plan.backup,plan:plan.hash,confirm:true,signal});
            }
            clearRecovery();
            if(!options.pickBackup)throw Error('BACKUP_PICKER_UNAVAILABLE');
            const file=await options.pickBackup({signal,scope:'full'});
            if(!file)return {cancelled:true};
            if(file.size>storageProtocol.maxBackupJsonBytes)throw Error('BACKUP_LIMIT');
            const backup=JSON.parse(await file.text());
            const result=await cloudClient().uploadRecover({backup,confirm:false,signal});
            const ttl=runtimePolicyDefaults.controlPlanSeconds*1000;
            recovery={owner,scope:'full',backup,hash:result.hash,expires:Date.now()+ttl};
            recoveryTimer=setTimeout(clearRecovery,ttl);
            recoveryTimer.unref?.();
            return {...result,next:'storage uploadrecover -Scope full -Confirm'};
          }
          if(flags.confirm){
            const plan=recovery;clearRecovery();
            if(!plan||plan.expires<Date.now())throw Error('CONFIRM_REQUIRED: select a backup again');
            if(await waitForScope(scope,signal)!==owner)throw Error('IDENTITY_CHANGED');
            return await local.uploadrecover(plan.file,{
              signal,
              confirm:true,
              expectedHash:plan.hash,
              expectedGeneration:plan.generation,
              authorize:async()=>{if(await waitForScope(scope,signal)!==owner)throw Error('IDENTITY_CHANGED');}
            });
          }
          clearRecovery();
          if(!options.pickBackup)throw Error('BACKUP_PICKER_UNAVAILABLE');
          const file=await options.pickBackup({signal});
          if(!file)return {cancelled:true};
          if(await waitForScope(scope,signal)!==owner)throw Error('IDENTITY_CHANGED');
          const result=await local.uploadrecover(file,{signal});
          const ttl=runtimePolicyDefaults.controlPlanSeconds*1000;
          recovery={owner,scope:'local',file,hash:result.hash,generation:result.generation,expires:Date.now()+ttl};
          recoveryTimer=setTimeout(clearRecovery,ttl);
          recoveryTimer.unref?.();
          return {...result,next:'storage uploadrecover -Confirm',scope:'local-retained-history'};
        }

        if(op==='delete'){
          const {positional,flags}=parseFlags(words.slice(2));
          if(!positional.length)throw Error('Usage: storage delete <virtual path> [...] [-Plan <id>] [-Confirm]');
          if(cloudAllowed){
            const cloud=cloudClient();
            if(!flags.confirm){
              const result=await cloud.previewDelete(positional,{deviceId:options.deviceId??null,signal});
              deletePlan={owner,plan:result.plan,paths:positional,normalizedPaths:result.paths??positional,expires:Date.parse(result.expiresAt),generation:(await local.inspect({signal})).generation};
              return {...result,next:'storage delete '+positional.map(p=>'"'+p+'"').join(' ')+' -Plan '+result.plan+' -Confirm'};
            }
            const planId=flags.plan??(deletePlan?.owner===owner?deletePlan.plan:null);
            if(deletePlan?.plan===planId&&JSON.stringify([...new Set(deletePlan.paths)].sort())!==JSON.stringify([...new Set(positional)].sort()))throw Error('STALE_DELETE_PLAN');
            if(!planId||!deletePlan||deletePlan.owner!==owner||deletePlan.plan!==planId||deletePlan.expires<Date.now()||deletePlan.generation!==(await local.inspect({signal})).generation)throw Error('CONFIRM_REQUIRED: preview delete plan first');
            // Retain the same plan on a failed/unknown response; never create a
            // replacement automatically or erase local data without cloud commit ACK.
            const cloudRes=await cloud.confirmDelete(positional,{plan:planId,deviceId:options.deviceId??null,signal});
            const confirmedPaths=deletePlan.normalizedPaths;
            deletePlan=null;
            const localRes=await local.permanentErase(confirmedPaths,{signal});
            const sync=await createBlockSync(owner,options);
            try{await sync.eraseLedger(confirmedPaths,{signal});}finally{sync.close();}
            if(options.deviceId){
              const pending=(await cloud.ackDelete(options.deviceId,[],{signal})).pendingPaths??[];
              const targets=pending.filter(p=>confirmedPaths.includes('virtual path/'+p));
              for(let i=0;i<targets.length;i+=storageProtocol.maxBulkPaths)await cloud.ackDelete(options.deviceId,targets.slice(i,i+storageProtocol.maxBulkPaths),{signal});
            }
            return {cloud:cloudRes,local:localRes,externalBackupsNotice};
          }
          if(!flags.confirm){
            const ttl=runtimePolicyDefaults.controlPlanSeconds*1000;
            const planId=crypto.randomUUID();
            deletePlan={owner,plan:planId,paths:positional,expires:Date.now()+ttl};
            return {confirmRequired:true,plan:planId,paths:positional,scope:'local-only-preview',externalBackupsNotice};
          }
          if(!deletePlan||deletePlan.owner!==owner||deletePlan.expires<Date.now()||(flags.plan&&flags.plan!==deletePlan.plan)||JSON.stringify([...new Set(deletePlan.paths)].sort())!==JSON.stringify([...new Set(positional)].sort())){
            throw Error('STALE_DELETE_PLAN');
          }
          deletePlan=null;
          const localRes=await local.permanentErase(positional,{signal});
          return {local:localRes,status:'completed-local-only',externalBackupsNotice};
        }

        if(op==='page'&&mode&&args.length<=1){
          const path=storagePath(mode,{root:true});
          const page=await local.readPage({prefix:path?path+'/':'',after:args[0]??null,metadataOnly:true,signal});
          return {generation:page.generation,head:page.head,nextCursor:page.nextCursor,items:page.rows.map(({path:p,hash})=>({path:'virtual path/'+p,hash}))};
        }
        if(words.length!==2)throw Error('Invalid storage arguments');
        if(op==='status')return await local.inspect({signal});
        if(op==='usage')return await local.usage({signal});
        if(op==='verify')return await local.verify({signal});
      }

      if(kind==='version'){
        if(op==='list'){
          const limit=mode===undefined?100:Number(mode);
          if((args.length!==0&&(args.length!==2||args[0]!=='-Before'))||!Number.isInteger(limit)||limit<1||limit>200){
            throw Error('Usage: version list [limit 1–200] [-Before HASH]');
          }
          const rows=await local.list({limit,before:args[1],signal});
          const columns=['TIME','HASH','TYPE','BRANCH','SIZE','FILES'];
          const cells=rows.map(row=>columns.map(k=>String(row[k])));
          const widths=columns.map((c,i)=>Math.max(c.length,...cells.map(row=>row[i].length)));
          return [columns,...cells].map(row=>row.map((v,i)=>v.padEnd(widths[i])).join('  ').trimEnd()).join('\n');
        }
        if(op==='verify'&&words.length===2)return await local.verify({signal});
        if((op==='files'||op==='show')&&['TIME','HASH'].includes(mode?.toUpperCase())&&args.length===1){
          const r=await local.files(mode.toUpperCase(),args[0],{signal});
          return 'HASH: '+r.hash+'\nTIME: '+new Date(r.time).toISOString()+'\n'+renderFileDirectory(r.files)+'\nTOTAL: '+r.files.length;
        }
        if(op==='restore'&&['TIME','HASH'].includes(mode?.toUpperCase())&&(args.length===2||args.length===3&&args[2]==='-Confirm')){
          const key=JSON.stringify([mode.toUpperCase(),args[0],args[1]]);
          if(args[2]==='-Confirm'){
            const plan=preview;preview=null;
            if(!plan||plan.key!==key)throw Error('CONFIRM_REQUIRED: preview the same restore command first');
            return await local.restore(mode.toUpperCase(),args[1],args[0],{confirm:true,expectedHash:plan.hash,expectedGeneration:plan.generation,signal});
          }
          const result=await local.restore(mode.toUpperCase(),args[1],args[0],{signal});
          preview={...result,owner,key};
          return result;
        }
        if(op==='branch'){
          const {positional,flags}=parseFlags(args);
          if(m==='list'){
            if(!positional.length)return await local.branch('list',undefined,{signal});
            if(positional.length!==1)throw Error('Usage: version branch list [<vp>] [-Archived]');
            const vp=normCliPath(positional[0]);
            const localInfo=await local.fileBranches(vp,{includeArchived:Boolean(flags.archived),signal});
            if(!cloudAllowed)return {...localInfo,source:'local'};
            try{
              const cloudInfo=await cloudClient().listBranches(vp,{includeArchived:Boolean(flags.archived),signal});
              const byId=new Map((localInfo.branches??[]).map(b=>[b.branchId,{...b,locations:['local']}]));
              for(const cb of cloudInfo.items??[]){
                const prev=byId.get(cb.branchId);
                if(prev)byId.set(cb.branchId,{...prev,cloudHead:cb.headRevision,state:cb.state??prev.state,locations:['local','cloud']});
                else byId.set(cb.branchId,{...cb,selected:localInfo.pointer?.branchId===cb.branchId,locations:['cloud']});
              }
              return {path:localInfo.path,pointer:localInfo.pointer,branches:[...byId.values()],source:'merged'};
            }catch(e){
              if(e.code==='DEVICE_REVOKED')throw e;
              return {...localInfo,source:'local',cloudError:e.code??'STORAGE_UNAVAILABLE'};
            }
          }
          if(m==='select'){
            if(positional.length===1)throw fileScopeError();
            if(positional.length!==2)throw Error('Usage: version branch select <vp> <branchId> [-Device|-Account] [-Plan <id>] [-Revision <hash>] [-Confirm]');
            const vp=normCliPath(positional[0]),branchId=positional[1],targetScope=pointerScope(flags);
            if(branchId.startsWith('folder-'))throw Error('FOLDER_BRANCH_LOCAL_MERGE_REQUIRED: use version branch merge <vp> <branchId> -Confirm');
            if(targetScope==='account'){
              requireVerified();
              const cloud=cloudClient();
              const key=JSON.stringify(['select',vp,branchId,flags.revision??null]);
              if(!flags.confirm){
                const res=await cloud.selectPointer({path:vp,branchId,revision:flags.revision??null,scope:'account',confirm:false,signal});
                pointerPlan={owner,key,planId:res.planId,expires:Date.parse(res.expiresAt),idempotencyKey:crypto.randomUUID()};
                return {...res,next:'version branch select "'+positional[0]+'" '+branchId+' -Account -Plan '+res.planId+' -Confirm'};
              }
              const saved=pointerPlan?.owner===owner&&pointerPlan.key===key?pointerPlan:null;
              const planId=flags.plan??saved?.planId;
              if(!planId||saved&&saved.expires<Date.now())throw Error('CONFIRM_REQUIRED: preview the account pointer select command first');
              const idemKey=saved?.idempotencyKey??crypto.randomUUID();
              pointerPlan=null;
              return await cloud.selectPointer({path:vp,branchId,revision:flags.revision??null,scope:'account',plan:planId,confirm:true,idempotencyKey:idemKey,signal});
            }
            if(cloudAllowed&&options.deviceId){
              const cloud=cloudClient();
              const cloudRes=await cloud.selectPointer({
                path:vp,branchId,revision:flags.revision??null,
                scope:'device',deviceId:options.deviceId,plan:flags.plan??null,confirm:true,
                idempotencyKey:crypto.randomUUID(),signal
              });
              const targetRev=cloudRes?.revision??flags.revision??null;
              const synced=await ensureLocalBranchRevision(cloud,local,vp,branchId,targetRev,signal);
              const localRes=await local.selectFileBranch(vp,branchId,{
                confirm:true,deviceId:options.deviceId,cloudGeneration:cloudRes?.generation??null,
                cloudRevision:targetRev,targetRevision:targetRev,syncBranchHead:Boolean(targetRev),
                preserveUncommitted:true,pinned:true,clearOutbox:true,signal
              });
              const sync=await createBlockSync(owner,{...options,deviceToken:savedDeviceToken});
              try{await sync.setBranchBaseline(vp,{branchId,bytes:synced.remoteBytes,cloudRevision:targetRev,signal});}
              finally{sync.close();}
              return {scope:'device',local:localRes,cloud:cloudRes};
            }
            const localRes=await local.selectFileBranch(vp,branchId,{
              confirm:true,deviceId:options.deviceId??null,preserveUncommitted:true,pinned:true,signal
            });
            return {scope:'device',local:localRes,cloud:null};
          }
          if(['archive','recover','merge'].includes(m)){
            if(positional.length===1){
              if(m==='merge'||!flags.confirm)throw Error('Usage: version branch '+m+' [<vp>] <branchId> -Confirm');
              return await local.branch(m,positional[0],{confirm:true,signal});
            }
            if(positional.length!==2||!flags.confirm)throw Error('Usage: version branch '+m+' <vp> <branchId> -Confirm');
            const vp=normCliPath(positional[0]),branchId=positional[1];
            if(m==='merge')return await local.mergeFileBranch(vp,branchId,{confirm:true,signal});
            let cloudRes=null,localRes=null;
            if(cloudAllowed&&!branchId.startsWith('folder-'))cloudRes=await cloudClient().archiveBranch(vp,branchId,m,{signal});
            try{
              localRes=m==='archive'
                ?await local.archiveFileBranch(vp,branchId,{confirm:true,signal})
                :await local.recoverFileBranch(vp,branchId,{confirm:true,signal});
            }catch(e){
              if(!cloudRes||e.code!=='INVALID_BRANCH')throw e;
              localRes={skipped:'NOT_FOUND_LOCAL'};
            }
            return {path:storagePath(vp,{allowTimestamp:true}),branchId,state:m==='archive'?'archived':'active',local:localRes,cloud:cloudRes};
          }
        }
        if(op==='pointer'){
          if(m==='status'&&args.length===1){
            requireVerified();
            return await cloudClient().pointerOpStatus(args[0],{signal});
          }
          if(m==='cancel'&&args.length===1){
            requireVerified();
            return await cloudClient().pointerOpCancel(args[0],{signal});
          }
          if(m==='reset'){
            const {positional,flags}=parseFlags(args);
            if(positional.length!==1)throw Error('Usage: version pointer reset <vp> [-Device|-Account] [-Plan <id>] [-Confirm]');
            const vp=normCliPath(positional[0]),targetScope=pointerScope(flags);
            if(targetScope==='account'){
              requireVerified();
              const cloud=cloudClient();
              const key=JSON.stringify(['reset',vp]);
              if(!flags.confirm){
                const res=await cloud.resetPointer({path:vp,scope:'account',confirm:false,signal});
                pointerPlan={owner,key,planId:res.planId,expires:Date.parse(res.expiresAt),idempotencyKey:crypto.randomUUID()};
                return {...res,next:'version pointer reset "'+positional[0]+'" -Account -Plan '+res.planId+' -Confirm'};
              }
              const saved=pointerPlan?.owner===owner&&pointerPlan.key===key?pointerPlan:null;
              const planId=flags.plan??saved?.planId;
              if(!planId||saved&&saved.expires<Date.now())throw Error('CONFIRM_REQUIRED: preview the account pointer reset command first');
              const idemKey=saved?.idempotencyKey??crypto.randomUUID();
              pointerPlan=null;
              return await cloud.resetPointer({path:vp,scope:'account',plan:planId,confirm:true,idempotencyKey:idemKey,signal});
            }
            if(cloudAllowed&&options.deviceId){
              const cloud=cloudClient();
              const cloudRes=await cloud.resetPointer({
                path:vp,scope:'device',deviceId:options.deviceId,plan:flags.plan??null,
                confirm:true,idempotencyKey:crypto.randomUUID(),signal
              });
              const targetBranch=cloudRes?.branchId??'main';
              const targetRev=cloudRes?.revision??null;
              const synced=targetRev?await ensureLocalBranchRevision(cloud,local,vp,targetBranch,targetRev,signal):{remoteBytes:null};
              const localRes=targetRev
                ?await local.selectFileBranch(vp,targetBranch,{
                  confirm:true,deviceId:options.deviceId,cloudGeneration:cloudRes?.generation??null,
                  cloudRevision:targetRev,targetRevision:targetRev,syncBranchHead:true,
                  preserveUncommitted:true,pinned:false,clearOutbox:true,signal
                })
                :await local.setFilePointer(vp,{
                  deviceId:options.deviceId,branchId:targetBranch,headRevision:null,baselineRevision:null,
                  cloudRevision:null,cloudGeneration:cloudRes?.generation??0,pinned:false
                });
              const sync=await createBlockSync(owner,{...options,deviceToken:savedDeviceToken});
              try{await sync.setBranchBaseline(vp,{branchId:targetBranch,bytes:synced.remoteBytes,cloudRevision:targetRev,signal});}
              finally{sync.close();}
              return {scope:'device',local:localRes,cloud:cloudRes};
            }
            const targetBranch='main';
            const dagInfo=await local.fileBranches(vp,{signal});
            const localRes=dagInfo.branches.some(b=>b.branchId===targetBranch)
              ?await local.selectFileBranch(vp,targetBranch,{confirm:true,deviceId:options.deviceId??null,preserveUncommitted:true,pinned:false,signal})
              :await local.setFilePointer(vp,{deviceId:options.deviceId??null,branchId:targetBranch,headRevision:null,baselineRevision:null,pinned:false});
            return {scope:'device',local:localRes,cloud:null};
          }
          const {positional,flags}=parseFlags([mode,...args].filter(Boolean));
          if(positional.length!==1)throw Error('Usage: version pointer <vp> [-Device|-Account]');
          const vp=normCliPath(positional[0]),targetScope=pointerScope(flags);
          if(targetScope==='account'){
            requireVerified();
            return await cloudClient().getPointer(vp,{scope:'account',signal});
          }
          const localPtr=await local.filePointer(vp,{signal});
          if(!cloudAllowed||!options.deviceId)return {scope:'device',path:storagePath(vp),local:localPtr,cloud:null};
          try{
            const cloudPtr=await cloudClient().getPointer(vp,{scope:'device',deviceId:options.deviceId,signal});
            return {scope:'device',path:storagePath(vp),local:localPtr,cloud:cloudPtr};
          }catch(e){
            if(e.code==='DEVICE_REVOKED')throw e;
            return {scope:'device',path:storagePath(vp),local:localPtr,cloud:null,cloudError:e.code??'STORAGE_UNAVAILABLE'};
          }
        }
      }
      throw Error(usage);
    }finally{
      await local.close();
    }
  };
}
