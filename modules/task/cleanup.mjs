import {cleanupTaskId} from '../../contracts/public/task-apis.mjs';
import {runtimePolicyDefaults as defaults} from '../../contracts/public/iam-policy.mjs';
import {fail} from '../../contracts/primitives.mjs';

// Only idempotent expiry deletion can be replayed after a lost lease. Do not
// use this runner for arbitrary external side effects or non-idempotent writes.
export function createCleanupTask({call,rounds=defaults.cleanupRounds,batch=defaults.cleanupBatch,leaseSeconds=120}){
  return async (_args,ctx={})=>{
    const id=cleanupTaskId,lease=crypto.randomUUID();
    let record=await call('database.task.claim',{id,lease,leaseSeconds},ctx);
    if(!record)return {status:'busy'};
    let checkpoint=record.checkpoint;
    const commit=async state=>{
      record=await call('database.task.save',{id,lease,revision:record.revision,state,checkpoint,leaseSeconds},ctx);
      if(!record)fail('LEASE_LOST','Task lease expired or was replaced.');
    };
    try{
      for(let i=0;i<rounds;i++){
        if(ctx.signal?.aborted)fail('CANCELLED','Cleanup paused by cancellation.');
        const result=await call('database.iam.cleanup',{batch},ctx);
        checkpoint={batches:checkpoint.batches+1};
        if(!result.more){await commit('completed');return {status:'completed',checkpoint};}
        await commit(i===rounds-1?'paused':'running');
      }
      return {status:'paused',checkpoint};
    }catch(error){
      // A failed/uncertain effect is not marked complete. Expiry cleanup is
      // safe to repeat; if the lease is lost, the next executor claims it.
      if(record)try{await commit('paused');}catch{}
      throw error;
    }
  };
}
