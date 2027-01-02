import {pieces} from '../data/block-tree.mjs';
const fail=code=>Object.assign(Error(code),{code});
const signature=rows=>JSON.stringify(rows.sort((a,b)=>a.path.localeCompare(b.path)));
const active=t=>!['COMPLETE','CANCELLED'].includes(t.status);
const manualCode=code=>['RESTORE_REJECTED','STALE_RESTORE_PLAN','RESTORE_PATH_CONFLICT','RESTORE_ID_CONFLICT'].includes(code);
const delay=attempt=>Math.min(60_000,1000*2**Math.min(attempt,6));

const MAX_AUTO_RETRIES=12,VALIDATION_CACHE_MS=600_000;
// Restore work is durable metadata; the successful file publication includes
// its task revision in the SAME transaction. A crash after publication cannot
// cause a second restore commit, even if another tab resumes the job.
export function createRestoreJobs(it,{withBackup,validate,physicalBlock,previewRestore,restoreFiles,restoreLegacy,onEvent}){
 let closed=false,running=null,timer=null;
 const runner=crypto.randomUUID(),validatedBackups=new Map();
 async function update(task,patch){const next={...task,...patch,revision:task.revision+1};return it.putRestoreTask(task.revision,next);}
 function progress(task,item){const items=task.items.map(row=>row.key===item.key?{...row,status:'COMPLETE',code:null,finished:Date.now()}:row);return {id:task.id,expected:task.revision,task:{...task,items,revision:task.revision+1,leaseUntil:Date.now()+600_000}};}
 async function touch(task){return update(task,{leaseUntil:Date.now()+600_000});}
 async function prepare(entry,base,file,touch,signal,lazyBackup){
  const valueIds=new Set(),dirty=entry.body.dirty.filter(w=>w.path===file.path);
  for(const m of file.members){valueIds.add(m.version.value);for(const v of m.history??[])valueIds.add(v.value);if(m.sourceVersion&&!m.sourceVersion.metadataOnly)valueIds.add(m.sourceVersion.value);}
  for(const w of dirty){valueIds.add(w.value);valueIds.add(w.baseVersion.value);}
  const refs=new Map(),loaded=new Map();
  for(const v of entry.body.values){if(!valueIds.has(v.value))continue;const blocks=[];let importNeeded=true;
   if(lazyBackup){refs.set(v.value,{...v,blocks:[],importNeeded:true,lazyBackup});continue;}
   if(await it.has('blobs',v.key))try{await it.verifyBlob(v.key,{deep:true,signal});importNeeded=false;}catch{}
   if(importNeeded)for(const p of pieces(v.manifest.root)){signal?.throwIfAborted();await touch();const h=p.head;if(loaded.has(h.key)){blocks.push([h.key,loaded.get(h.key)]);continue;}
    const blob=await physicalBlock({key:h.key,hash:h.hash,size:h.length},entry,base);loaded.set(h.key,blob);blocks.push([h.key,blob]);
   }
   refs.set(v.value,{...v,blocks:[...new Map(blocks)],importNeeded});
  }
  if(refs.size!==valueIds.size)throw fail('MISSING_BACKUP_DATA');return {refs,dirty};
 }
 async function run(id,{signal,force=false,onProgress=()=>{}}={}){
  if(closed)throw fail('STORAGE_CLOSED');let task=await it.getRestoreTask(id);if(!task)throw fail('RESTORE_TASK_NOT_FOUND');if(!active(task))return task;
  if(task.runner&&task.runner!==runner&&task.leaseUntil>Date.now())return task;
  if(!force&&task.nextRetry>Date.now())return task;
  try{task=await update(task,{runner,leaseUntil:Date.now()+600_000,status:'RUNNING'});}catch(e){if(e.code==='RESTORE_TASK_CONFLICT')return it.getRestoreTask(id);throw e;}
  let files;
  try{
   if(!restoreFiles)throw fail('RESTORE_UNAVAILABLE');files=await restoreFiles('restore:'+id);
   return await withBackup(task.backupId,async(entry,base,readTouch)=>{
    const record=await it.getBackup(task.backupId),backupHash=record.hash;
    const lazyBackup=task.lazy?{backupId:record.id,hash:record.hash,mountId:record.mountId,binding:entry.pool.binding}:null;
    if(backupHash!==task.hash)throw fail('STALE_BACKUP');
    const cachedAt=validatedBackups.get(task.backupId+':'+backupHash);
    if(force||!cachedAt||Date.now()-cachedAt>VALIDATION_CACHE_MS){
     await validate(entry.body,entry.pool,base,async()=>{signal?.throwIfAborted();await readTouch();if(task.leaseUntil-Date.now()<300_000)task=await touch(task);},{metadataOnly:!!lazyBackup});
     validatedBackups.set(task.backupId+':'+backupHash,Date.now());
    }
    const targets=new Map(entry.body.docs.map(f=>[f.path,f]));
    onProgress({done:task.items.filter(x=>x.status==='COMPLETE').length,total:task.items.length});
    for(const original of task.items){
     signal?.throwIfAborted();if(closed)throw fail('STORAGE_CLOSED');let item=task.items.find(x=>x.key===original.key);if(item.status==='COMPLETE'||manualCode(item.code)&&(!force||item.code!=='RESTORE_REJECTED'))continue;
     // Never delete extra files until every desired recovery has succeeded.
     if(item.remove&&task.items.some(x=>!x.remove&&x.status!=='COMPLETE'))continue;
     try{
      task=await touch(task);
      if(item.legacy){if(!restoreLegacy)throw fail('LEGACY_RESTORE_UNAVAILABLE');const p=progress(task,item);await restoreLegacy(entry.body.legacy,{readBlock:async row=>{await readTouch();return physicalBlock(row,entry,base);},backupId:task.backupId,restoreTask:p,signal,expectedSignature:item.expectedSignature,lazyBackup});}
      else{
       const target=targets.get(item.path),prepared=item.remove?null:await prepare(entry,base,target,async()=>{await readTouch();if(task.leaseUntil-Date.now()<300_000)task=await touch(task);},signal,lazyBackup);
       const p=progress(task,item);
       await files.restoreFile(item.path,target,{expectedId:item.expectedId,expectedHeads:item.expectedHeads,remove:item.remove,prepared,progress:p,signal,waitingRequest:item.request,force});
      }
      task=await it.getRestoreTask(id);if(task.items.find(x=>x.key===original.key)?.status!=='COMPLETE')throw fail('RESTORE_NOT_PUBLISHED');
      onProgress({done:task.items.filter(x=>x.status==='COMPLETE').length,total:task.items.length});
     }catch(e){
      // Re-read durable progress in case publication succeeded but notification
      // or cleanup failed. Never replace a COMPLETE item with a failed state.
      task=await it.getRestoreTask(id);if(task.runner!==runner)throw fail('RESTORE_TASK_CONFLICT');item=task.items.find(x=>x.key===original.key);if(item.status==='COMPLETE'||manualCode(item.code)&&(!force||item.code!=='RESTORE_REJECTED'))continue;
      const items=task.items.map(x=>x.key===item.key?{...x,status:'WAITING',code:e.code??e.message??e.name,request:e.request??x.request,attempt:(x.attempt??0)+1}:x);task=await update(task,{items});
     }
    }
    const complete=task.items.every(x=>x.status==='COMPLETE'),manual=task.items.some(x=>manualCode(x.code))&&!task.items.some(x=>x.status!=='COMPLETE'&&!manualCode(x.code)&&!x.remove),max=Math.max(0,...task.items.map(x=>x.attempt??0));
    const exhausted=!complete&&!manual&&max>=MAX_AUTO_RETRIES;
    task=await update(task,{status:complete?'COMPLETE':'WAITING',runner:null,leaseUntil:0,nextRetry:complete||manual||exhausted?null:Date.now()+delay(max),manualRetryRequired:exhausted||manual});
    onEvent?.(complete?'backup.restore.complete':'backup.restore.waiting',{id,completed:task.items.filter(x=>x.status==='COMPLETE').length,total:task.items.length});return task;
   });
  }catch(e){
   const live=await it.getRestoreTask(id);if(live?.runner===runner){const nextAttempt=(live.attempt??0)+1,exhausted=nextAttempt>=MAX_AUTO_RETRIES;task=await update(live,{status:'WAITING',runner:null,leaseUntil:0,nextRetry:exhausted?null:Date.now()+delay(nextAttempt),manualRetryRequired:exhausted,attempt:nextAttempt,code:e.code??e.message??e.name});return task;}throw e;
  }finally{await files?.close();}
 }
 async function restore(id,{plan,signal,lazy=false,onProgress=()=>{}}={}){
  if(closed)throw fail('STORAGE_CLOSED');if(!plan?.previewOnly||plan.id!==id)throw fail('RESTORE_PREVIEW_REQUIRED');
  const fresh=await previewRestore(id,{metadataOnly:lazy});if(plan.manifestHash!==fresh.manifestHash||signature([...plan.expected])!==signature([...fresh.expected])||plan.legacySignature!==fresh.legacySignature)throw fail('STALE_RESTORE_PLAN');
  if((await it.listRestoreTasks()).some(active))throw fail('RESTORE_TASK_ACTIVE');
  return withBackup(id,async(entry,base,touch)=>{
   await validate(entry.body,entry.pool,base,touch,{metadataOnly:lazy});const rows=new Map(fresh.expected.map(r=>[r.path,r])),items=[];
   for(const path of new Set([...fresh.added,...fresh.changed,...entry.body.dirty.map(w=>w.path)])){const target=entry.body.docs.find(f=>f.path===path),stored=await it.get('managedFiles',path.slice('cluster/local/'.length));const current=rows.get(path);if(stored&&!current&&(!stored.deletedAt||stored.id!==target.id))throw fail('RESTORE_PATH_CONFLICT');items.push({key:path,path,expectedId:current?.id??stored?.id??null,expectedHeads:current?.heads??(stored?.members??[]).filter(m=>!m.deletedAt).map(m=>m.head),status:'PENDING'});}
   if(entry.body.legacy)items.unshift({key:'legacy',legacy:true,expectedSignature:fresh.legacySignature,status:'PENDING'});
   for(const path of fresh.removed){const current=rows.get(path);items.push({key:path,path,expectedId:current.id,expectedHeads:current.heads,remove:true,status:'PENDING'});}
   for(const item of items)if(!item.expectedId)delete item.expectedHeads;
   const task={id:crypto.randomUUID(),backupId:id,base:entry.body.base,hash:fresh.manifestHash,lazy,revision:0,status:'WAITING',runner:null,leaseUntil:0,nextRetry:0,time:Date.now(),items};
   await it.putRestoreTask(null,task);return retry(task.id,{signal,onProgress});
  });
 }
 async function schedule(){if(closed)return;clearTimeout(timer);const jobs=(await it.listRestoreTasks()).filter(t=>!t.lazy&&active(t)&&t.nextRetry!==null);if(!jobs.length)return;const now=Date.now(),at=Math.min(...jobs.map(t=>Math.max(t.nextRetry??0,t.runner&&t.runner!==runner?t.leaseUntil:0)));timer=setTimeout(()=>{void resume().catch(()=>{});},Math.max(1000,at-now));}
 async function retry(id,{signal,onProgress}={}){if(running)throw fail('RESTORE_BUSY');running=run(id,{signal,force:true,onProgress}).finally(()=>{running=null;void schedule().catch(()=>{});});return running;}
 async function resume(){if(closed||running)return running;const due=(await it.listRestoreTasks()).find(t=>!t.lazy&&active(t)&&t.nextRetry!==null&&(!t.runner||t.runner===runner||t.leaseUntil<=Date.now())&&(t.nextRetry??0)<=Date.now());if(!due){await schedule();return;}running=run(due.id).finally(()=>{running=null;void schedule().catch(()=>{});});return running;}
 async function cancel(id){if(running)throw fail('RESTORE_BUSY');const t=await it.getRestoreTask(id);if(!t||!active(t))throw fail('RESTORE_TASK_NOT_FOUND');if(t.runner&&t.leaseUntil>Date.now())throw fail('RESTORE_BUSY');return update(t,{status:'CANCELLED',runner:null,leaseUntil:0,nextRetry:null});}
 return {restore,tasks:()=>it.listRestoreTasks(),retry,resume,cancel,async close(){closed=true;clearTimeout(timer);await running?.catch(()=>{});}};
}
