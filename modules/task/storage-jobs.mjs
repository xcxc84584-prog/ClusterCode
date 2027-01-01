import {runtimePolicyDefaults as defaults} from '../../contracts/public/iam-policy.mjs';
import {fail} from '../../contracts/primitives.mjs';

// Lease-protected durable storage job executor (Railway worker / scheduled runs).
// Communicates solely through Fabric call interface; never imports storage or providers directly.
export function createStorageJobRunner({
  call,
  policy=()=>defaults,
  audit=()=>{},
  leaseSeconds=defaults.cleanupLeaseSeconds,batchSize=200
}={}){
  return async ({maxJobs=4}={},ctx={})=>{
    const results=[];
    const rounds=Math.max(1,Math.min(32,Number.isInteger(maxJobs)?maxJobs:4));

    for(let i=0;i<rounds;i++){
      if(ctx.signal?.aborted)break;
      const lease=crypto.randomUUID();
      let job=await call('storage.job.claim',{lease,leaseSeconds},ctx);
      if(!job)break;

      const save=async(state,checkpoint,result,errorCode=null)=>{
        const next=await call('storage.job.save',{
          id:job.id,
          lease,
          revision:job.revision,
          state,
          checkpoint,
          result,
          errorCode,
          leaseSeconds
        },ctx);
        if(!next)fail('LEASE_LOST','Storage job lease lost');
        job=next;
        return next;
      };

      try{
        const cp={...(job.checkpoint??{}),attempts:(job.checkpoint?.attempts??0)+1};delete cp.retryAt;
        if(ctx.signal?.aborted){
          await save('paused',cp,null,'CANCELLED');
          results.push({id:job.id,kind:job.kind,state:'paused'});
          break;
        }
        let outcome;
        if(job.kind==='staging_sweep'){
          outcome=await call('storage.cleanup.staging',{},ctx);
        }else if(job.kind==='orphan_reconcile'){
          outcome=await call('storage.reconcile.orphans',{
            prefix:cp.prefix??'accounts/',
            cursor:cp.cursor??null,
            limit:policy().storagePageSize??defaults.storagePageSize
          },ctx);
          if(outcome?.nextCursor){
            await save('paused',{...cp,cursor:outcome.nextCursor},outcome);
            results.push({id:job.id,kind:job.kind,state:'paused',nextCursor:outcome.nextCursor});
            continue;
          }
        }else if(job.kind==='lru_reclaim'){
          outcome=await call('storage.lru.reclaim',{neededBytes:cp.neededBytes??0},{...ctx,actor:{id:job.principalId,type:'user'}});
        }else if(job.kind==='bulk_delete'){
          const keys=cp.deleteKeys??[];
          const batch=keys.slice(0,Math.max(1,Math.min(200,batchSize)));
          outcome=await call('storage.job.delete.objects',{owner:job.principalId,keys:batch},ctx);
          if(keys.length>batch.length){
            await save('paused',{...cp,deleteKeys:keys.slice(batch.length)},outcome);
            results.push({id:job.id,kind:job.kind,state:'paused'});continue;
          }
          if(cp.pendingDevices?.length){
            const saved=await save('pending_devices',{...cp,deleteKeys:[]},outcome);
            results.push({id:job.id,kind:job.kind,state:saved.state});continue;
          }
        }else if(job.kind==='retention_purge'){
          outcome=await call('storage.retention.purge',{
            accountId:job.principalId??undefined,
            retentionHours:cp.retentionHours??policy().storageDeletedRetentionHours??defaults.storageDeletedRetentionHours
          },ctx);
        }else if(job.kind==='bulk_recover'){
          fail('UNSUPPORTED_JOB','Recovery requires verified backup material');
        }else{
          fail('UNKNOWN_JOB_KIND','Unsupported storage job kind: '+job.kind);
        }
        await save('completed',{...cp,completedAt:new Date().toISOString()},outcome);
        try{audit({event:'storage.job.completed',outcome:'ok',kind:job.kind,jobId:job.id});}catch{}
        results.push({id:job.id,kind:job.kind,state:'completed',outcome});
      }catch(error){
        const code=error?.code??'JOB_FAILED';
        if(code==='LEASE_LOST'){
          results.push({id:job.id,kind:job.kind,state:'lease_lost'});
          continue;
        }
        let savedState='pending_verification';
        try{
          const transient=['BACKPRESSURE','STORAGE_UNAVAILABLE','SERVICE_UNAVAILABLE','OUTCOME_UNKNOWN','CANCELLED','TIMEOUT'].includes(code);
          const attempts=(job.checkpoint?.attempts??0)+1;
          const cp={...job.checkpoint,attempts};
          if(transient)cp.retryAt=Date.now()+Math.min(900000,Math.max(5000,policy().storageOutboxBaseMs??1000)*2**Math.min(attempts-1,8));
          savedState=(await save(transient?'paused':'failed',cp,null,code)).state;
        }catch{}
        try{audit({event:'storage.job.failed',outcome:'failed',kind:job.kind,jobId:job.id,code});}catch{}
        results.push({id:job.id,kind:job.kind,state:savedState,errorCode:code});
        if(['BACKPRESSURE','STORAGE_UNAVAILABLE','SERVICE_UNAVAILABLE','OUTCOME_UNKNOWN','CANCELLED','TIMEOUT'].includes(code))break;
      }
    }
    return {processed:results.length,results};
  };
}
