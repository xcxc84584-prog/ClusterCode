import {runtimePolicyDefaults as defaults} from '../../contracts/public/iam-policy.mjs';
import {storageProtocol} from '../../contracts/public/storage-apis.mjs';
import {sha256} from '../data/stream.mjs';
import {buildRecordDescriptor} from './record-sync.mjs';

const fail=code=>Object.assign(Error(code),{code});
async function stable(local,generation,signal){
  const now=await local.inspect({signal});
  if(now.generation!==generation||now.pending||now.writing||now.otherPending>0)throw fail('STALE_FORCE_PLAN');
}
export async function previewForceSync(local,cloud,{deviceId=null,signal,policy=defaults}={}){
  await local.flush();
  const initial=await local.inspect({signal});
  const index=await local.folderIndex({signal});
  if(initial.pending||initial.writing||initial.otherPending>0)throw fail('STALE_FORCE_PLAN');
  let after=null,generation=null,unknown=0,same=0,changed=0,remoteOnly=0;
  const seen=new Set();
  do{
    signal?.throwIfAborted();
    const page=await cloud.page('virtual path/',{after,generation,signal});
    generation=page.generation;
    for(const item of page.items){
      const path=item.path;
      if(path.includes('/.parts/'))continue;
      seen.add(path);
      if(!index.has(path)){unknown++;continue;}
      if(deviceId&&cloud.prepareForce)continue;
      const {head}=await cloud.head('vp/'+path,{branchId:'main',signal});
      const hash=index.get(path);
      if(head&&(hash===null?head.tombstone===true:!head.tombstone&&head.contentHash===hash))same++;
      else changed++;
    }
    after=page.nextCursor;
  }while(after);
  for(const [path,hash] of index)if(!seen.has(path)&&hash!==null)remoteOnly++;
  await stable(local,initial.generation,signal);
  const check=await cloud.page('virtual path/',{limit:1,generation,signal});
  if(check.generation!==generation)throw Object.assign(Error('STALE_FORCE_PLAN'),{code:'STALE_FORCE_PLAN'});
  const plan={same,changed,upload:remoteOnly,unloaded:unknown,localGeneration:initial.generation,cloudGeneration:generation,canCommit:false,code:'FORCE_SYNC_CONTRACT_UNAVAILABLE'};
  if(!deviceId||!cloud.prepareForce)return plan;
  if(!index.size)return {...plan,code:'FORCE_NO_LOCAL_DATA'};
  if(index.size>(policy.storageForceMaxFiles??defaults.storageForceMaxFiles))return {...plan,code:'FORCE_FILE_LIMIT'};
  if(new TextEncoder().encode(JSON.stringify(Object.fromEntries(index))).length>storageProtocol.blockBytes)return {...plan,code:'FORCE_FILE_LIMIT'};
  const server=await cloud.prepareForce(deviceId,generation,Object.fromEntries(index),{signal});
  await stable(local,initial.generation,signal);
  if(server.state!=='preview')throw fail(server.state??'STORAGE_UNAVAILABLE');
  const rows=Object.values(server.entries);
  return {...plan,same:rows.filter(e=>e.same).length,changed:rows.filter(e=>!e.same&&e.expected).length,
    upload:rows.filter(e=>!e.same&&!e.expected).length,canCommit:true,code:null,
    serverPlan:server.plan,entries:server.entries,branches:server.branches};

}

export async function confirmForceSync(local,cloud,plan,{deviceId,signal,onProgress=()=>{},policy=defaults}={}){
  if(!plan?.canCommit||!deviceId||!plan.serverPlan)throw fail('STALE_FORCE_PLAN');
  await local.flush();
  await stable(local,plan.localGeneration,signal);
  const current=await local.folderIndex({signal}),entries=Object.entries(plan.entries);
  if(entries.length!==current.size||entries.some(([path,e])=>!current.has(path)||current.get(path)!==e.hash))throw fail('STALE_FORCE_PLAN');
  const changes=entries.filter(([,e])=>!e.same);
  let done=0;
  onProgress({done,total:changes.length});
  const staged=new Map();
  async function storeChunks(path,blob,hash){
    const parts=[];
    for(let offset=0,i=0;offset<blob.size;offset+=storageProtocol.blockBytes,i++){
      signal?.throwIfAborted();
      const bytes=new Uint8Array(await blob.slice(offset,offset+storageProtocol.blockBytes).arrayBuffer());
      const sum=await sha256(bytes),part=path+'/.parts/'+hash+'/'+i;
      if(staged.has(part)){
        if(staged.get(part)!==sum)throw fail('CORRUPT_BLOCK');
      }else{
        const {head}=await cloud.head(part,{branchId:'main',signal});
        if(head&&head.hash!==sum)throw fail('CORRUPT_BLOCK');
        if(!head)await cloud.commit(part,bytes,{deviceId,forcePlan:plan.serverPlan,signal});
        staged.set(part,sum);
      }
      parts.push({path:part,hash:sum,size:bytes.length});
    }
    return parts;
  }
  async function stageRecord([key,e]){
    signal?.throwIfAborted();
    const row=await local.readRecord(key);
    if(row.hash!==e.hash)throw fail('STALE_FORCE_PLAN');
    const path='virtual path/'+key;
    const order=row.value===null&&key.includes('/messages/')?(await cloud.head(path,{branchId:'main',signal})).head?.recordOrder??null:null;
    const prepared=await buildRecordDescriptor(key,{hash:e.hash,path},row,order,{signal,storeChunks});
    await cloud.commit(path,prepared.bytes,{expected:e.expected,recordOrder:prepared.order,
      deviceId,tombstone:e.hash===null,contentHash:e.hash,forcePlan:plan.serverPlan,signal});
    onProgress({done:++done,total:changes.length});
  }
  const width=Math.max(1,Math.min(policy.storageSyncMaxParallelVPs??defaults.storageSyncMaxParallelVPs,
    policy.storagePerPrincipalMaxActive??defaults.storagePerPrincipalMaxActive));
  for(let i=0;i<changes.length;i+=width){
    const results=await Promise.allSettled(changes.slice(i,i+width).map(stageRecord));
    const rejected=results.find(r=>r.status==='rejected');
    if(rejected)throw rejected.reason;
  }
  await stable(local,plan.localGeneration,signal);
  // No branch deletion or visible overwrite occurs before this call.
  return cloud.commitForce(deviceId,plan.serverPlan,{signal});
}


// A server commit must never be reported as failed because a local ACK was
// interrupted. The existing account-intent worker can retry the settlement.
export async function settleForceSync(local,cloud,plan,result,deviceId){
  if(!result.pointers||!local.settleSyncedRecord)return result;
  const outbox=new Map((await local.recordOutbox()).map(e=>[e.path.slice(13),e]));
  const acks=[];
  let localPending=false;
  for(const [path,pointer] of Object.entries(result.pointers)){
    const expectedHash=plan.entries[path]?.hash;
    if(expectedHash===undefined){localPending=true;continue;}
    const entry=outbox.get(path);
    try{
      await local.settleSyncedRecord(path,entry?.hash===expectedHash?entry:null,{
        deviceId,branchId:'main',cloudRevision:pointer.revision,cloudGeneration:pointer.generation,
        accountIntentGeneration:pointer.generation,expectedHash
      });
      acks.push({opId:pointer.opId,applied:true,branchId:'main',revision:pointer.revision});
    }catch{localPending=true;}
  }
  for(let i=0;i<acks.length;i+=storageProtocol.defaultPage){
    try{await cloud.ackPointerOps(deviceId,acks.slice(i,i+storageProtocol.defaultPage));}
    catch{localPending=true;}
  }
  return {...result,localPending};
}
