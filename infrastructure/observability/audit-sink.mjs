import {filters,pageLimit} from './audit-query.mjs';
// Bounded, serial, asynchronous audit writer. Failed/ambiguous batches are
// accounted for rather than retried blindly. Query is a recent in-memory view.
export function createAuditSink({append,maxQueued=4096,batchSize=128,recentLimit=2000,now=Date.now}){
  if(typeof append!=='function'||![maxQueued,batchSize,recentLimit].every(n=>Number.isSafeInteger(n)&&n>0)||batchSize>maxQueued)throw new TypeError('Invalid audit sink configuration.');
  const queue=[],recent=new Array(recentLimit);let cursor=0,size=0,scheduled=null,running=null,closed=false;
  const counters={accepted:0,persisted:0,dropped:0,failed:0,writeErrors:0,inFlight:0};
  function drain(){
    if(running)return running;
    if(scheduled!==null){clearImmediate(scheduled);scheduled=null;}
    running=(async()=>{
      while(queue.length){
        const batch=queue.splice(0,batchSize);counters.inFlight=batch.length;
        try{const result=await append(batch.map(row=>row.line).join(''));
          if(result&&typeof result==='object'&&('persisted' in result||'failed' in result)){
            if(!Number.isSafeInteger(result.persisted)||!Number.isSafeInteger(result.failed)||result.persisted<0||result.failed<0||result.persisted+result.failed!==batch.length||!Number.isSafeInteger(result.writeErrors)||result.writeErrors<0)throw Error('Invalid audit append accounting');
            counters.persisted+=result.persisted;counters.failed+=result.failed;counters.writeErrors+=result.writeErrors;}
          else counters.persisted+=batch.length;}
        catch{counters.failed+=batch.length;counters.writeErrors++;}
        finally{counters.inFlight=0;}
      }
    })().finally(()=>{running=null;if(queue.length)schedule();});
    return running;
  }
  function schedule(){if(running||scheduled!==null)return;scheduled=setImmediate(()=>{scheduled=null;void drain();});}
  function write(event){
    if(closed||queue.length+counters.inFlight>=maxQueued){counters.dropped++;return false;}
    let line,row;
    try{
      line=JSON.stringify({ts:new Date(now()).toISOString(),...event})+'\n';
      if(Buffer.byteLength(line)>16384){counters.dropped++;return false;}
      row=JSON.parse(line);
      if(typeof row.ts!=='string'||!Number.isFinite(Date.parse(row.ts))||Date.parse(row.ts)<0){counters.dropped++;return false;}
    }catch{counters.dropped++;return false;}
    queue.push({line});recent[cursor]=row;cursor=(cursor+1)%recentLimit;size=Math.min(recentLimit,size+1);counters.accepted++;schedule();return true;
  }
  async function flush(){while(queue.length||running)await drain();}
  return {write,flush,async close(){closed=true;await flush();},
    stats:()=>({...counters,queued:queue.length,recent:size,maxQueued,batchSize,recentLimit}),
    query(args={}){
      const limit=pageLimit(args.limit),match=filters(args);
      const items=[];for(let i=0;i<size&&items.length<limit;i++){const row=recent[(cursor-1-i+recentLimit)%recentLimit];if(match(row))items.push(structuredClone(row));}
      return {source:'runtime-recent',items};
    }};
}
