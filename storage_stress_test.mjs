// Synthetic stress and fault-injection suite (R03/R07/R08/R12/R14).
// Measurements are local in-memory harness metrics — NOT production capacity claims.
import test from 'node:test';
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import {createStorageService} from './modules/storage/service.mjs';
import {createBlockSync} from './client/model/block-sync.mjs';
import {createChatStorage} from './client/model/chat-storage.mjs';
import {createStorageJobRunner} from './modules/task/storage-jobs.mjs';
import {createGateway} from './modules/net/gateway.mjs';

const sha=async data=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data)),b=>b.toString(16).padStart(2,'0')).join('');
const percentile=(sorted,p)=>sorted.length?sorted[Math.min(sorted.length-1,Math.floor(sorted.length*p))]:0;

test('stress: per-principal fairness prevents heavy account from starving another account',async()=>{
  const userA={id:'11111111-1111-4111-8111-111111111111',type:'user'};
  const userB={id:'22222222-2222-4222-8222-222222222222',type:'user'};
  let releaseA;
  const holdA=new Promise(r=>releaseA=r);
  const metadata={
    async usage(){return {totalBytes:5e9,usedBytes:0,reservedBytes:0,lruEnabled:true,generation:0};},
    async find(owner){
      if(owner===userA.id)await holdA;
      return null;
    }
  };
  const service=createStorageService({
    metadata,
    objects:{async put(){},async get(){return null;},async delete(){}},
    policy:()=>({storagePerPrincipalMaxActive:2,storageConcurrency:8})
  });
  const a1=service.handlers['storage.scope.head']({path:'virtual path/chat/a/0'},{actor:userA});
  const a2=service.handlers['storage.scope.head']({path:'virtual path/chat/a/1'},{actor:userA});
  await new Promise(r=>setTimeout(r,10));
  await assert.rejects(
    service.handlers['storage.scope.head']({path:'virtual path/chat/a/2'},{actor:userA}),
    e=>e.code==='BACKPRESSURE'
  );
  // Account B still succeeds immediately despite Account A saturating its fairness cap.
  const bStart=performance.now();
  const bRes=await service.handlers['storage.scope.head']({path:'virtual path/chat/b/0'},{actor:userB});
  assert.equal(bRes.head,null);
  assert.ok(performance.now()-bStart<200);
  releaseA();
  await Promise.all([a1,a2]);
});

test('stress: 300-message room chronological windowing avoids full-room hydration & records synthetic latencies',async()=>{
  const objects=new Map(),values=new Map(),blobs=new Map(),versions=new Map(),metaStore=new Map();
  let meta={generation:0,head:null,main:'main',branches:{main:{head:null,state:'MAIN'}},full:null,depth:0};
  let blobReads=0,valueReads=0;
  const pad=n=>String(n).padStart(16,'0');
  const openTrans=async()=>({
    close(){},
    async state({keys,prefix,metadataOnly=false}={}){
      const refs=new Map();
      if(!metadataOnly){
        if(keys){for(const k of keys)if(objects.has(k))refs.set(k,objects.get(k));}
        else{for(const [k,v] of objects)if(prefix===undefined||k.startsWith(prefix))refs.set(k,v);}
      }
      return {meta:structuredClone(meta),refs};
    },
    async get(s,k){
      if(s==='blobs'){blobReads++;return blobs.get(k);}
      if(s==='values'){valueReads++;return values.get(k);}
      if(s==='versions')return versions.get(k);
      return metaStore.get(k);
    },
    async getMany(s,ks){
      if(s==='values')valueReads+=ks.length;
      if(s==='blobs')blobReads+=ks.length;
      return ks.map(k=>(s==='values'?values:blobs).get(k));
    },
    async indexPage({prefix='',before=null,after=null,direction='prev',limit=30}){
      const keys=[...metaStore.keys()].filter(k=>k.startsWith(prefix)&&(!before||k<before)&&(!after||k>after)).sort();
      if(direction==='prev')keys.reverse();
      const slice=keys.slice(0,limit);
      return {generation:meta.generation,head:meta.head,rows:slice.map(k=>({key:k,value:metaStore.get(k)})),hasMore:keys.length>limit,nextCursor:keys.length>limit?slice.at(-1):null};
    },
    async apply(expected,p){
      for(const [k,v] of p.values??[])values.set(k,v);
      for(const [k,v] of p.blobs??[])blobs.set(k,v);
      for(const n of p.versions??[])versions.set(n.hash,n);
      for(const [k,v] of p.changes??[]){
        if(v===null){objects.delete(k);continue;}
        objects.set(k,v);
        if(k.includes('/messages/')){
          const val=values.get(v);
          const ord=val[1].find(([f])=>f==='persistOrder')?.[1]?.[1]??0;
          const id=val[1].find(([f])=>f==='id')?.[1]?.[1]??'';
          const text=val[1].find(([f])=>f==='text')?.[1]?.[1]??'';
          const files=(val[1].find(([f])=>f==='files')?.[1]?.[1]??[]).map(x=>x[1]);
          metaStore.set('idx:msg:big:'+pad(ord)+'~'+id,{path:k,hash:v,id,room:'big',order:ord,favorite:ord%50===0,hasFiles:files.length>0,fileIds:files,searchText:text.toLowerCase()});
        }
        if(k.includes('/files/')){
          const val=values.get(v);
          const id=val[1].find(([f])=>f==='id')?.[1]?.[1]??'';
          const name=val[1].find(([f])=>f==='name')?.[1]?.[1]??'';
          metaStore.set('idx:file:big:'+id,{path:k,hash:v,id,room:'big',name,mime:'image/png',favorite:false,searchText:name.toLowerCase()});
        }
      }
      meta={...structuredClone(p.meta),generation:expected+1};
    }
  });
  const chat=await createChatStorage('stress-room',{openTrans,policy:()=>({localFlushMs:10000,localSnapshotEvery:512,chatWindowSize:30})});
  try{
    chat.agent('big',{id:'big',name:'Big Room'});
    for(let i=0;i<300;i++){
      chat.room('big','m'+i,{id:'m'+i,text:'msg '+i,persistOrder:i,files:[{id:'f'+i,name:'img-'+i+'.png',file:new Blob(['payload-'+i],{type:'image/png'})}]});
    }
    await chat.flush();
    blobReads=0;valueReads=0;

    const latencies=[];
    let cursor=null,totalLoaded=0,windows=0;
    do{
      const t0=performance.now();
      const w=await chat.hydrateRoomWindow('big',{limit:30,before:cursor});
      latencies.push(performance.now()-t0);
      if(windows===0){
        assert.equal(w.messages.length,30);
        assert.equal(w.messages[0].persistOrder,270);
        assert.equal(w.messages[29].persistOrder,299);
        assert.equal(blobReads,30); // Bounded strictly to the 30 attachments in the initial window!
      }
      totalLoaded+=w.messages.length;
      cursor=w.oldestCursor;
      windows++;
    }while(cursor);
    assert.equal(totalLoaded,300);
    assert.equal(windows,10);

    // Library query scans metadata index without decoding unrelated blobs.
    blobReads=0;
    const lib=await chat.queryLibrary('big',{kind:'images',query:'img-5.png'});
    assert.equal(lib.items.length,1);
    assert.equal(blobReads,1);

    latencies.sort((a,b)=>a-b);
    console.info('Synthetic window stress (300 msgs, 10 windows): p50='+percentile(latencies,0.5).toFixed(2)+'ms p95='+percentile(latencies,0.95).toFixed(2)+'ms p99='+percentile(latencies,0.99).toFixed(2)+'ms');
  }finally{
    await chat.close();
  }
});

test('stress: offline/reconnect outbox drain with injected drops, conflict 110, and lease-loss recovery',async()=>{
  const user={id:'11111111-1111-4111-8111-111111111111',type:'user'};
  const rows=new Map(),heads=new Map(),objects=new Map();
  let dropCount=3;
  const metadata={
    async usage(){return {totalBytes:5e9,usedBytes:0,reservedBytes:0,lruEnabled:true,generation:0};},
    async find(owner,p){const rev=heads.get(owner+':'+p);return rev?rows.get(owner+':'+rev):null;},
    async reserve(owner,b){
      if(rows.has(owner+':'+b.id))return rows.get(owner+':'+b.id).state==='committed'?'committed':'OPERATION_PENDING';
      if((heads.get(owner+':'+b.path)??null)!==b.expected)return 'REVISION_CONFLICT';
      const r={owner,operation:b.id,...b,state:'reserved'};
      rows.set(owner+':'+b.id,r);rows.set(owner+':'+b.revision,r);return 'reserved';
    },
    async commit(owner,id){const r=rows.get(owner+':'+id);r.state='committed';heads.set(owner+':'+r.path,r.revision);return 'committed';},
    async cancel(owner,id){const r=rows.get(owner+':'+id);if(!r||r.state==='committed')return false;r.state='deleting';return true;},
    async release(owner,id){const r=rows.get(owner+':'+id);if(r?.state!=='deleting')return false;r.state='aborted';return true;}
  };
  const service=createStorageService({metadata,objects:{async put(k,v){objects.set(k,v);},async get(k){return objects.get(k);},async delete(k){objects.delete(k);}}});
  const origin='https://cluster.example';
  const gateway=createGateway({origin,invoke:(id,args,ctx)=>id==='iam.visitor.ensure'?{identity:user}:service.handlers[id](args,ctx)});
  const fetcher=async(url,init)=>{
    if(url.endsWith('/block')&&init.method==='POST'&&dropCount>0){dropCount--;throw Error('injected transient drop');}
    return gateway(new Request(origin+url,{...init,headers:{...init.headers,Origin:origin,Cookie:'__Host-cc_user='+'a'.repeat(43)}}));
  };
  const records=new Map(),outbox=new Map();
  const sync=await createBlockSync(user.id,{
    fetcher,
    policy:()=>({storageOutboxBaseMs:1,storageOutboxMaxRetries:5,storageConcurrency:4}),
    openTrans:async()=>({
      close(){},
      async syncGet(k){return structuredClone(records.get(k));},
      async syncCAS(k,g,row){const next={...structuredClone(row),generation:g+1};records.set(k,next);return next;},
      async outboxList(){return [...outbox.values()];},
      async outboxPut(e){outbox.set(e.id,structuredClone(e));},
      async outboxDelete(id){outbox.delete(id);}
    })
  });
  for(let i=0;i<20;i++){
    const p='virtual path/chat/stress/'+i;
    await sync.write(p,new Uint8Array([i+1]));
    await sync.enqueue(p,'push');
  }
  const first=await sync.resumeOutbox();
  assert.equal(first.succeeded,17);
  assert.equal(first.paused,3);
  // Advance retry clock and drain remaining 3 retried items.
  for(const [k,e] of outbox)outbox.set(k,{...e,nextRunAt:0});
  const second=await sync.resumeOutbox();
  assert.equal(second.succeeded,3);
  assert.equal((await sync.listOutbox()).length,0);
  sync.close();

  // Durable job runner survives simulated LEASE_LOST without throwing.
  let claimed=false;
  const runner=createStorageJobRunner({
    call:async(id)=>{
      if(id==='storage.job.claim'){if(claimed)return null;claimed=true;return {id:'j1',principalId:user.id,kind:'staging_sweep',revision:1,checkpoint:{}};}
      if(id==='storage.cleanup.staging')return {processed:1};
      if(id==='storage.job.save')return null; // Simulated lease lost
    }
  });
  const run=await runner({maxJobs:2});
  assert.equal(run.results[0].state,'lease_lost');
});
