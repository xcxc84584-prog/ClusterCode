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

test('stress: T37 bounded parallel independent VPs keep sibling VPs & IAM unblocked during VP0 conflict/delay',async()=>{
  const {createLocalStorageModel}=await import('./client/model/local-storage.mjs');
  const {createRecordSync}=await import('./client/model/record-sync.mjs');
  const {prepareValue}=await import('./client/data/version.mjs');
  const user={id:'11111111-1111-4111-8111-111111111111',type:'user',role:'user'};
  const objects=new Map(),values=new Map(),blobs=new Map(),versions=new Map(),metaStore=new Map();
  const syncMap=new Map(),outbox=new Map(),fileDag=new Map(),devPtr=new Map();
  let meta={generation:0,head:null,main:'main',branches:{main:{head:null,state:'MAIN'}},full:null,depth:0};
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
    async get(s,k){return s==='blobs'?blobs.get(k):s==='values'?values.get(k):s==='versions'?versions.get(k):metaStore.get(k);},
    async getMany(s,ks){return ks.map(k=>(s==='values'?values:blobs).get(k));},
    async put(s,k,v){if(s==='metadata')metaStore.set(k,structuredClone(v));},
    async remove(s,k){if(s==='metadata')metaStore.delete(k);},
    async keys(s){return s==='versions'?[...versions.keys()]:s==='values'?[...values.keys()]:s==='blobs'?[...blobs.keys()]:[...metaStore.keys()];},
    async fileDagGet(p){return structuredClone(fileDag.get(p)??null);},
    async fileDagList({after=null,limit=200}={}){
      const keys=[...fileDag.keys()].sort().filter(k=>after===null||k>after).slice(0,limit);
      return keys.map(k=>[k,structuredClone(fileDag.get(k))]);
    },
    async devicePointerGet(p){return structuredClone(devPtr.get(p)??null);},
    async devicePointerList({after=null,limit=200}={}){
      const keys=[...devPtr.keys()].sort().filter(k=>after===null||k>after).slice(0,limit);
      return keys.map(k=>({path:k,pointer:structuredClone(devPtr.get(k))}));
    },
    async devicePointerPut(p,v){devPtr.set(p,structuredClone(v));},
    async devicePointerDelete(p){devPtr.delete(p);},
    async deviceIdentityGet(){return structuredClone(devIdInfo);},
    async deviceIdentityPut(info){devIdInfo=structuredClone(info);},
    async syncGet(k){return structuredClone(syncMap.get(k));},
    async syncCAS(k,g,row){
      const cur=syncMap.get(k)?.generation??0;
      if(cur!==g)throw Object.assign(Error('REVISION_CONFLICT'),{code:'REVISION_CONFLICT'});
      const next={...structuredClone(row),generation:g+1};syncMap.set(k,next);return structuredClone(next);
    },
    async syncDelete(k){syncMap.delete(k);},
    async outboxList(){return [...outbox.values()].map(v=>structuredClone(v));},
    async outboxPut(e){outbox.set(e.id,structuredClone(e));},
    async outboxDelete(id){outbox.delete(id);},
    async recordAcknowledge(e){if(outbox.get(e.id)?.token===e.token)outbox.delete(e.id);},
    async recordDefer(e,patch){const cur=outbox.get(e.id);if(cur&&cur.token===e.token)outbox.set(e.id,{...cur,...patch});},
    async apply(expected,p){
      if(meta.generation!==expected)throw Object.assign(Error('REVISION_CONFLICT'),{code:'REVISION_CONFLICT'});
      for(const [k,v] of p.values??[])values.set(k,v);
      for(const [k,v] of p.blobs??[])blobs.set(k,v);
      for(const n of p.versions??[])versions.set(n.hash,n);
      for(const [k,v] of p.changes??[]){if(v===null)objects.delete(k);else objects.set(k,v);}
      for(const [k,v] of p.recordChanges??[])outbox.set('record:'+k,{id:'record:'+k,kind:'record',path:'virtual path/'+k,hash:v,token:crypto.randomUUID(),state:'queued',attempts:0,nextRunAt:0});
      for(const [k,upd] of p.fileUpdates??[]){if(upd.dag)fileDag.set(k,structuredClone(upd.dag));if(upd.pointer)devPtr.set(k,structuredClone(upd.pointer));}
      for(const k of p.eraseFileMeta??[]){fileDag.delete(k);devPtr.delete(k);}
      if(p.ackRecord&&outbox.get(p.ackRecord.id)?.token===p.ackRecord.token)outbox.delete(p.ackRecord.id);
      for(const k of p.eraseRecords??[])outbox.delete('record:'+k);
      meta={...structuredClone(p.meta),generation:expected+1};
    }
  });
  let devIdInfo=null,pointerSeq=0;
  const rows=new Map(),heads=new Map(),cloudObjects=new Map(),branches=new Map(),devices=new Map(),pointers=new Map();
  const metadata={
    async usage(){return {totalBytes:5e9,usedBytes:0,reservedBytes:0,lruEnabled:true,generation:0};},
    async find(owner,p,rev=null,_ctx=null,br=null){
      if(rev)return rows.get(owner+':'+rev)??null;
      if(br){
        const brHead=branches.get(owner+':'+p+':'+br);
        return brHead?rows.get(owner+':'+brHead)??null:null;
      }
      const bHead=heads.get(owner+':'+p);
      return bHead?rows.get(owner+':'+bHead)??null:null;
    },
    async reserve(owner,b){
      if(rows.has(owner+':'+b.id))return rows.get(owner+':'+b.id).state==='committed'?'committed':'OPERATION_PENDING';
      if((heads.get(owner+':'+b.path)??null)!==b.expected)return 'REVISION_CONFLICT';
      const r={owner,operation:b.id,...b,branchId:'main',state:'reserved',committedAt:new Date().toISOString()};
      rows.set(owner+':'+b.id,r);rows.set(owner+':'+b.revision,r);return 'reserved';
    },
    async commit(owner,id){const r=rows.get(owner+':'+id);r.state='committed';heads.set(owner+':'+r.path,r.revision);branches.set(owner+':'+r.path+':main',r.revision);return 'committed';},
    async reserveBranch(owner,b){
      if(rows.has(owner+':'+b.id))return rows.get(owner+':'+b.id).state==='committed'?'committed':'OPERATION_PENDING';
      const branchId=b.branchId??'main';
      const brHead=branches.get(owner+':'+b.path+':'+branchId)??(branchId==='main'?heads.get(owner+':'+b.path)??null:null);
      if(b.crudOp==='11'&&brHead!==null)return 'ALREADY_EXISTS';
      if(brHead===null&&branchId!=='main'&&b.expected!==null){
        if(!rows.has(owner+':'+b.expected))return 'REVISION_CONFLICT';
      }else if(brHead!==b.expected)return 'REVISION_CONFLICT';
      const r={owner,operation:b.id,...b,branchId,state:'reserved',committedAt:new Date().toISOString()};
      rows.set(owner+':'+b.id,r);rows.set(owner+':'+b.revision,r);return 'reserved';
    },
    async commitBranch(owner,id,devId=null,tokenHash=null){
      if(devId){
        const d=devices.get(owner+':'+devId);
        if(!d)return {state:'DEVICE_UNREGISTERED'};
        if(d.revokedAt)return {state:'DEVICE_REVOKED'};
        if(d.tokenHash&&tokenHash!==d.tokenHash)return {state:'DEVICE_UNAUTHORIZED'};
      }
      const r=rows.get(owner+':'+id);
      r.state='committed';r.committedAt=new Date().toISOString();
      branches.set(owner+':'+r.path+':'+r.branchId,r.revision);
      if(r.branchId==='main')heads.set(owner+':'+r.path,r.revision);
      pointerSeq++;
      if(devId)pointers.set(owner+':'+devId+':'+r.path,{deviceId:devId,path:r.path,branchId:r.branchId,headRevision:r.revision,baselineRevision:r.revision,generation:pointerSeq,accountIntentGeneration:0});
      return {state:'committed',revision:r.revision,branchId:r.branchId,committedAt:r.committedAt,tombstone:false,pointerGeneration:pointerSeq};
    },
    async registerDevice(owner,devId,tokenHash=null){
      const d=devices.get(owner+':'+devId);
      if(d?.revokedAt)return {state:'DEVICE_REVOKED',deviceId:devId};
      if(d?.tokenHash&&tokenHash!==d.tokenHash)return {state:'DEVICE_UNAUTHORIZED',deviceId:devId};
      if(d)return {state:'active',deviceId:devId,registeredSeq:d.registeredSeq};
      const entry={deviceId:devId,registeredSeq:pointerSeq,revokedAt:null,tokenHash};
      devices.set(owner+':'+devId,entry);
      return {state:'active',deviceId:devId,registeredSeq:entry.registeredSeq};
    },
    async resolvePointer(owner,devId,p,tokenHash=null,role='user'){
      const d=devices.get(owner+':'+devId);
      if(!d)return {state:'DEVICE_UNREGISTERED'};
      if(role!=='admin'&&d.tokenHash&&tokenHash!==d.tokenHash)return {state:'DEVICE_UNAUTHORIZED'};
      const ptr=pointers.get(owner+':'+devId+':'+p)??null;
      return {state:ptr?'ok':'uninitialized',erased:false,pointer:ptr,latest:null,pendingIntent:null};
    },
    async ackDelete(){return {pendingPaths:[]};},
    async ackPointerOps(owner,devId,_ops,tokenHash=null){
      const d=devices.get(owner+':'+devId);
      if(!d)return {state:'DEVICE_UNREGISTERED'};
      if(d.tokenHash&&tokenHash!==d.tokenHash)return {state:'DEVICE_UNAUTHORIZED'};
      return {state:'ok',pendingOps:[]};
    },
    async cancel(){return true;},
    async release(){return true;}
  };
  const service=createStorageService({metadata,objects:{async put(k,v){cloudObjects.set(k,v);},async get(k){return cloudObjects.get(k)??null;},async delete(k){cloudObjects.delete(k);}}});
  const origin='https://cluster.example';
  const gateway=createGateway({origin,invoke:(id,args,ctx)=>id==='iam.visitor.ensure'?{identity:user}:service.handlers[id](args,ctx)});
  // Seed a conflicting remote revision on vp-0 before client flush.
  const prep=await prepareValue({id:'vp-0',text:'remote-vp-0'});
  const remoteDesc=new TextEncoder().encode(JSON.stringify({version:1,recordHash:prep.hash,data:prep.data,blobs:[]}));
  const remoteRev=await service.handlers['storage.block.commit']({path:'virtual path/chat/stress/messages/vp-0',id:crypto.randomUUID(),hash:await sha(remoteDesc),bytes:remoteDesc,contentHash:prep.hash},{actor:user});
  const inflight=new Set(),latencies=[],siblingStart=new Map();
  let peakParallel=0,vp0Delayed=false,vp1TimedOut=false;
  const parallelCap=4,vpCount=24;
  const fetcher=async(url,init)=>{
    const isBlockPost=url.endsWith('/api/storage/block')&&init?.method==='POST';
    const isHead=url.endsWith('/api/storage/head');
    let vpTag=null;
    if(isBlockPost){
      vpTag=decodeURIComponent(init.headers?.['X-CC-Path']??'');
      if(vpTag.endsWith('/vp-1')&&!vp1TimedOut){
        vp1TimedOut=true;
        return new Response(JSON.stringify({code:'TIMEOUT'}),{status:408,headers:{'Content-Type':'application/json'}});
      }
      inflight.add(vpTag);
      peakParallel=Math.max(peakParallel,inflight.size);
      siblingStart.set(vpTag,performance.now());
      await new Promise(r=>setTimeout(r,vpTag.endsWith('/vp-0')?55:12));
    }else if(isHead){
      try{
        const body=JSON.parse(init.body??'{}');
        if(body.path?.endsWith('/vp-0')){vp0Delayed=true;await new Promise(r=>setTimeout(r,55));}
      }catch{}
    }
    try{
      return await gateway(new Request(origin+url,{...init,headers:{...init?.headers,Origin:origin,Cookie:'__Host-cc_user='+'a'.repeat(43)}}));
    }finally{
      if(vpTag){inflight.delete(vpTag);latencies.push(performance.now()-siblingStart.get(vpTag));}
    }
  };
  const cfg=()=>({localFlushMs:10000,localSnapshotEvery:512,storageSyncMaxParallelVPs:parallelCap,storageOutboxBaseMs:1,storageOutboxMaxRetries:3});
  const local=await createLocalStorageModel(user.id,{openTrans,cloudEnabled:true,policy:cfg});
  let coordinator;
  try{
    for(let i=0;i<vpCount;i++)local.stage('chat/stress/messages/vp-'+i,{id:'vp-'+i,text:'local-'+i});
    await local.flush();
    coordinator=await createRecordSync(user.id,local,{openTrans,fetcher,policy:cfg,deviceId:'dev-stress'});
    const tStart=performance.now();
    const flushP=coordinator.flush({manual:true});
    const iamStart=performance.now();
    const iamRes=await gateway(new Request(origin+'/api/storage/usage',{method:'GET',headers:{Origin:origin,Cookie:'__Host-cc_user='+'a'.repeat(43)}}));
    const iamMs=performance.now()-iamStart;
    await flushP;
    const elapsedMs=Math.max(1,performance.now()-tStart);
    assert.equal(iamRes.status,200);
    assert.ok(iamMs<200,`expected IAM/usage <200ms, got ${iamMs.toFixed(1)}ms`);
    assert.equal(vp0Delayed,true);
    assert.equal(vp1TimedOut,true);
    assert.ok(peakParallel>=2&&peakParallel<=parallelCap,`expected 2 <= peakParallel <= ${parallelCap}, got ${peakParallel}`);
    // vp-0 auto-forked to branch-dev-stress-* and preserved remote cloud-<rev> without blocking siblings.
    const vp0Branches=(await local.fileBranches('chat/stress/messages/vp-0')).branches.map(b=>b.branchId);
    assert.ok(vp0Branches.some(b=>b==='cloud-'+remoteRev.revision));
    assert.ok(vp0Branches.some(b=>b.startsWith('branch-dev-stress-')),`expected auto-fork branch, got ${vp0Branches}`);
    assert.equal((await local.readRecord('chat/stress/messages/vp-0')).value.text,'local-0');
    assert.equal((await local.recordOutbox()).some(e=>e.path.endsWith('/vp-0')),false);
    // vp-1 hit TIMEOUT, while vp-2..vp-23 ALL completed in the SAME flush (P1-04).
    assert.equal((await local.recordOutbox()).some(e=>e.path.endsWith('/vp-1')),true);
    for(let i=2;i<vpCount;i++)assert.ok(heads.has(user.id+':chat/stress/messages/vp-'+i),`missing cloud commit for vp-${i}`);
    const sorted=latencies.sort((a,b)=>a-b);
    const throughput=((vpCount-1)/(elapsedMs/1000)).toFixed(1);
    const rssMb=(process.memoryUsage().rss/1048576).toFixed(1);
    console.info(`Synthetic parallel VP stress (local harness, real createRecordSync, ${vpCount} VPs, cap=${parallelCap}, peakParallel=${peakParallel}, iamMs=${iamMs.toFixed(1)}ms): p50=${percentile(sorted,0.5).toFixed(2)}ms p95=${percentile(sorted,0.95).toFixed(2)}ms p99=${percentile(sorted,0.99).toFixed(2)}ms throughput=${throughput}ops/s peakRss=${rssMb}MB`);
  }finally{
    await coordinator?.close();
    await local.close();
  }
});


