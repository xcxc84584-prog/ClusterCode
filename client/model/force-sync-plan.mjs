// A read-only safety gate. An unloaded VP is not a deleted VP. The present
// server implements archive/recover, not atomic overwrite-and-permanent-prune.
// Do NOT turn this plan into a sequence of ordinary deletes or branch archives.
export async function previewForceSync(local,cloud,{signal}={}){
  await local.flush();
  const initial=await local.inspect({signal});
  const index=await local.folderIndex({signal});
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
      const {head}=await cloud.head('vp/'+path,{branchId:'main',signal});
      const hash=index.get(path);
      if(head&&(hash===null?head.tombstone===true:!head.tombstone&&head.contentHash===hash))same++;
      else changed++;
    }
    after=page.nextCursor;
  }while(after);
  for(const [path,hash] of index)if(!seen.has(path)&&hash!==null)remoteOnly++;
  const final=await local.inspect({signal});
  if(final.generation!==initial.generation||final.pending||final.writing)throw Object.assign(Error('STALE_FORCE_PLAN'),{code:'STALE_FORCE_PLAN'});
  const check=await cloud.page('virtual path/',{limit:1,generation,signal});
  if(check.generation!==generation)throw Object.assign(Error('STALE_FORCE_PLAN'),{code:'STALE_FORCE_PLAN'});
  return {same,changed,upload:remoteOnly,unloaded:unknown,localGeneration:initial.generation,cloudGeneration:generation,canCommit:false,code:'FORCE_SYNC_CONTRACT_UNAVAILABLE'};
}
