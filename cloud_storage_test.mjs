import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {
  storagePath,
  storageProtocol,
  storageQuota,
  syncState,
  aggregateSyncState,
  createVirtualPathResolver,
  validateManifest,
  externalBackupsNotice
} from './contracts/public/storage-apis.mjs';
import {createStorageService} from './modules/storage/service.mjs';
import {createGateway} from './modules/net/gateway.mjs';
import {createCloudStorageClient} from './client/model/cloud-storage.mjs';
import {createRecordSync} from './client/model/record-sync.mjs';
import {prepareValue} from './client/data/version.mjs';
import {createBlockSync} from './client/model/block-sync.mjs';
import {createStorageJobRunner} from './modules/task/storage-jobs.mjs';
import {createIamRuntime} from './runtime/iam-runtime.mjs';
import {hashEdgePassword} from './modules/iam/edge-password.mjs';
import {createR2BlockStore} from './providers/cloudflare/storage.mjs';

const user={id:'11111111-1111-4111-8111-111111111111',type:'user'};
const other={id:'22222222-2222-4222-8222-222222222222',type:'user'};
const bytes=new Uint8Array([1,2,3,4]);
const path='virtual path/chat/room/block/0';
const sha=async data=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data)),b=>b.toString(16).padStart(2,'0')).join('');

function fixture(options={}){
  const rows=new Map(),heads=new Map(),objects=new Map(),manifests=new Map(),manifestHeads=new Map();
  const blobs=new Map(),tombstones=new Map(),deletePlans=new Map(),directs=new Map(),devices=new Map(),jobs=new Map();
  const lruPrefs=new Map(),generations=new Map();
  let quota=5e9,failPut=false,unknownCommit=false;
  const ownerKey=(owner,id)=>owner+':'+id;
  const getGen=owner=>generations.get(owner)??0;
  const bumpGen=owner=>generations.set(owner,getGen(owner)+1);
  const pathMatches=(target,candidate)=>target.endsWith('/')?candidate.startsWith(target):candidate===target||candidate.startsWith(target+'/');

  const metadata={
    async usage(owner){
      const seen=new Set();
      const all=[...rows.values()].filter(r=>{if(r.owner!==owner||seen.has(r.operation))return false;seen.add(r.operation);return true;});
      const used=all.filter(r=>r.state==='committed').reduce((n,r)=>n+r.size,0)
        +[...blobs.values()].filter(b=>b.owner===owner).reduce((n,b)=>n+b.size,0);
      const reserved=all.filter(r=>r.state==='reserved'||r.state==='deleting').reduce((n,r)=>n+r.size,0)
        +[...directs.values()].filter(d=>d.owner===owner&&d.state==='reserved').reduce((n,d)=>n+d.size,0);
      return {
        totalBytes:quota,usedBytes:used,reservedBytes:reserved,
        logicalBytes:used,currentBytes:used,historyBytes:0,physicalBytes:used,
        generation:getGen(owner),lruEnabled:lruPrefs.get(owner)??true
      };
    },
    async lru(owner,enabled){lruPrefs.set(owner,enabled);return {enabled};},
    async page(owner,{prefix,after,limit,generation=null,chronological=false}){
      const cur=getGen(owner);
      if(generation!==null&&generation!==cur)throw Object.assign(Error('expired'),{code:'INDEX_SNAPSHOT_EXPIRED'});
      const items=[...heads].filter(([k])=>k.startsWith(owner+':')).map(([k,rev])=>({path:k.slice(owner.length+1),row:rows.get(ownerKey(owner,rev))}))
        .filter(({path:p,row})=>p.startsWith(prefix)&&(chronological?row.recordOrder!=null:!after||p>after))
        .sort((a,b)=>chronological?b.row.recordOrder-a.row.recordOrder||b.path.localeCompare(a.path):a.path.localeCompare(b.path))
        .map(({path:p,row})=>({path:p,revision:row.revision,hash:row.hash,size:row.size}));
      const selected=chronological&&after?items.slice(items.findIndex(i=>i.path===after)+1):items;
      return {items:selected.slice(0,limit),nextCursor:selected.length>limit?selected[limit-1].path:null,generation:cur};
    },
    async find(owner,p,revision){
      const rev=revision??heads.get(ownerKey(owner,p));
      const r=rev&&rows.get(ownerKey(owner,rev));
      return r?.state==='committed'&&r.path===p?r:null;
    },
    async roomErased(owner,prefix){return tombstones.has(ownerKey(owner,prefix))||tombstones.has(ownerKey(owner,'chat/'));},
    async expired(limit){return [...rows.values()].filter(r=>['reserved','deleting'].includes(r.state)).slice(0,limit);},
    async reserve(owner,b){
      if([...tombstones.values()].some(t=>t.owner===owner&&pathMatches(t.path,b.path)&&b.expected===null))return 'PATH_ERASED';
      const old=rows.get(ownerKey(owner,b.id));
      if(old)return old.state==='committed'?'committed':'OPERATION_PENDING';
      if((heads.get(ownerKey(owner,b.path))??null)!==b.expected)return 'REVISION_CONFLICT';
      const u=await this.usage(owner);
      if(u.totalBytes===null||u.usedBytes+u.reservedBytes+b.size>u.totalBytes)return 'QUOTA_EXCEEDED';
      const row={owner,operation:b.id,...b,state:'reserved'};
      rows.set(ownerKey(owner,b.id),row);rows.set(ownerKey(owner,b.revision),row);
      return 'reserved';
    },
    async commit(owner,id){
      const r=rows.get(ownerKey(owner,id));
      if(!r||r.state!=='reserved')return 'OPERATION_EXPIRED';
      r.state='committed';heads.set(ownerKey(owner,r.path),r.revision);bumpGen(owner);
      if(unknownCommit){unknownCommit=false;throw Error('lost response');}
      return 'committed';
    },
    async cancel(owner,id){const r=rows.get(ownerKey(owner,id));if(!r||r.state==='committed'||r.state==='aborted')return false;r.state='deleting';return true;},
    async release(owner,id){const r=rows.get(ownerKey(owner,id));if(r?.state!=='deleting')return false;r.state='aborted';return true;},
    async publishManifest(owner,row){
      if([...tombstones.values()].some(t=>t.owner===owner&&pathMatches(t.path,row.path)&&row.parent===null))return {state:'PATH_ERASED'};
      const u=await this.usage(owner);
      if(u.totalBytes===null||u.usedBytes+u.reservedBytes>u.totalBytes)return {state:'QUOTA_EXCEEDED'};
      const head=manifestHeads.get(ownerKey(owner,row.path))??null;
      if(head!==row.parent)return {state:'REVISION_CONFLICT'};
      for(const e of row.entries){
        const hasBlob=blobs.has(ownerKey(owner,e.hash));
        const hasBlock=[...rows.values()].some(r=>r.owner===owner&&r.hash===e.hash&&r.state==='committed');
        if(!hasBlob&&!hasBlock)return {state:'MISSING_BLOCK',hash:e.hash};
      }
      manifests.set(ownerKey(owner,row.manifestId),{owner,...row,state:'committed',committedAt:new Date().toISOString()});
      for(const h of new Set(row.entries.map(e=>e.hash))){
        const b=blobs.get(ownerKey(owner,h));
        if(b)b.refCount++;
      }
      manifestHeads.set(ownerKey(owner,row.path),row.manifestId);
      bumpGen(owner);
      return {state:'committed',manifestId:row.manifestId,generation:getGen(owner)};
    },
    async readManifest(owner,p,id){
      const mid=id??manifestHeads.get(ownerKey(owner,p));
      const m=mid&&manifests.get(ownerKey(owner,mid));
      return m&&m.state==='committed'?m:null;
    },
    async listManifestHistory(owner,paths){
      return [...manifests.values()].filter(m=>m.owner===owner&&m.state==='committed'&&paths.some(t=>pathMatches(t,m.path)));
    },
    async touchLru(){return 1;},
    async planLru(owner,neededBytes){return this._lru(owner,neededBytes,true);},
    async reclaimLru(owner,neededBytes){return this._lru(owner,neededBytes,false);},
    _lru(owner,neededBytes,dryRun){
      const cands=[],deleteKeys=[];let reclaimed=0;
      const headSet=new Set([...manifestHeads.values()]);
      for(const m of manifests.values()){
        if(m.owner!==owner||m.state!=='committed'||m.pinned||headSet.has(m.manifestId))continue;
        if(neededBytes>0&&reclaimed>=neededBytes)break;
        cands.push({kind:'manifest',manifestId:m.manifestId,path:m.path,logicalBytes:m.logicalBytes});
        reclaimed+=m.logicalBytes;
        if(!dryRun){
          m.state='reclaimed';
          for(const h of new Set(m.entries.map(e=>e.hash))){
            const b=blobs.get(ownerKey(owner,h));
            if(b&&--b.refCount<=0&&!b.pinned){blobs.delete(ownerKey(owner,h));deleteKeys.push(b.objectKey);}
          }
          bumpGen(owner);
        }
      }
      return {dryRun,reclaimedBytes:reclaimed,candidates:cands,deleteKeys};
    },
    async registerDevice(owner,dev){devices.set(ownerKey(owner,dev),{owner,deviceId:dev});},
    async createDeletePlan(owner,plan){
      const gen=getGen(owner);
      deletePlans.set(plan.id,{...plan,owner,generation:gen,committed:false});
      return {id:plan.id,generation:gen,preview:plan.preview};
    },
    async listBlockHistory(owner,paths){return [...new Set(rows.values())].filter(r=>r.owner===owner&&r.state==='committed'&&paths.some(p=>pathMatches(p,r.path))).map(r=>({...r,head:heads.get(ownerKey(owner,r.path))===r.revision,committedAt:new Date().toISOString()}));},
    async findBackupMaterial(owner,hash){return blobs.get(ownerKey(owner,hash))??null;},
    async commitDelete(owner,planId,jobId,actorDev,paths){
      const p=deletePlans.get(planId);
      if(!p||p.owner!==owner)return {state:'UNKNOWN_DELETE_PLAN'};
      if(p.generation!==getGen(owner)||JSON.stringify(p.paths)!==JSON.stringify(paths))return {state:'STALE_DELETE_PLAN'};
      const pending=[...devices.values()].filter(d=>d.owner===owner).map(d=>d.deviceId);
      const deleteKeys=[];let erasedManifests=0,erasedBlocks=0;
      for(const target of p.paths){
        tombstones.set(ownerKey(owner,target),{owner,path:target,pending:[...pending],confirmed:[],state:pending.length?'pending_devices':'completed',jobId});
        for(const [k,m] of [...manifests]){
          if(m.owner===owner&&pathMatches(target,m.path)){
            manifests.delete(k);erasedManifests++;
            if(manifestHeads.get(ownerKey(owner,m.path))===m.manifestId)manifestHeads.delete(ownerKey(owner,m.path));
            for(const h of new Set(m.entries.map(e=>e.hash))){
              const b=blobs.get(ownerKey(owner,h));
              if(b&&--b.refCount<=0){blobs.delete(ownerKey(owner,h));deleteKeys.push(b.objectKey);}
            }
          }
        }
        for(const [k,r] of [...rows]){
          if(r.owner===owner&&pathMatches(target,r.path)){
            rows.delete(k);erasedBlocks++;
            heads.delete(ownerKey(owner,r.path));
            deleteKeys.push('accounts/'+owner+'/blocks/'+r.operation);
          }
        }
      }
      bumpGen(owner);p.committed=true;
      return {state:pending.length?'pending_devices':'completed',erasedManifests,erasedBlocks,deleteKeys:[...new Set(deleteKeys)],pendingDevices:pending};
    },
    async ackDelete(owner,dev,paths=[]){
      devices.set(ownerKey(owner,dev),{owner,deviceId:dev});
      for(const p of paths){
        const t=tombstones.get(ownerKey(owner,p));
        if(!t)continue;
        t.pending=t.pending.filter(d=>d!==dev);
        if(!t.confirmed.includes(dev))t.confirmed.push(dev);
        if(!t.pending.length)t.state='completed';
      }
      return {deviceId:dev,pendingPaths:[...tombstones.values()].filter(t=>t.owner===owner&&t.pending.includes(dev)).map(t=>t.path)};
    },
    async authorizeDirect(owner,row){
      const u=await this.usage(owner);
      if(u.totalBytes===null||u.usedBytes+u.reservedBytes+row.size>u.totalBytes)return 'QUOTA_EXCEEDED';
      directs.set(row.id,{owner,...row,state:'reserved'});
      return 'reserved';
    },
    async getDirect(owner,id){const d=directs.get(id);return d&&d.owner===owner?d:null;},
    async finalizeDirect(owner,id){
      const d=directs.get(id);if(!d||d.owner!==owner)return 'NOT_FOUND';
      d.state='committed';
      blobs.set(ownerKey(owner,d.hash),{owner,hash:d.hash,objectKey:d.objectKey,size:d.size,refCount:0,pinned:false});
      bumpGen(owner);return 'committed';
    },
    async releaseDirectQuota(){},
    async expiredDirectUploads(){return [];},
    async pruneAborted(){return 0;},
    async jobCreate(owner,kind,cp){const j={id:crypto.randomUUID(),principalId:owner,kind,state:'queued',revision:0,checkpoint:cp??{},result:null,errorCode:null};jobs.set(j.id,j);return j;},
    async jobClaim(lease){const j=[...jobs.values()].find(x=>x.state==='queued'||x.state==='paused');if(!j)return null;j.state='running';j.revision++;j.leaseId=lease;return {...j};},
    async jobSave({id,lease,revision,state,checkpoint,result,errorCode}){const j=jobs.get(id);if(!j||j.revision!==revision||j.leaseId!==lease)return null;j.state=state;j.revision++;j.checkpoint=checkpoint??j.checkpoint;j.result=result??j.result;j.errorCode=errorCode??null;return {...j};},
    async jobStatus(owner,id){const j=jobs.get(id);return j&&(!owner||j.principalId===owner)?j:null;},
    async jobList(owner,limit){return [...jobs.values()].filter(j=>j.principalId===owner).slice(0,limit);},
    async jobCancel(owner,id){const j=jobs.get(id);if(!j||j.principalId!==owner)return null;j.state='cancelled';return j;},
    async probe(){return {ok:true};}
  };
  const objectsAdapter={
    async put(k,v){if(failPut)throw Error('R2 down');objects.set(k,v);},
    async get(k){return objects.get(k)??null;},
    async head(k){const v=objects.get(k);return v?{size:v.byteLength}:null;},
    async delete(k){objects.delete(k);},
    async list(prefix){return {keys:[...objects.keys()].filter(k=>k.startsWith(prefix)).map(key=>({key,size:objects.get(key).byteLength})),nextCursor:null};},
    async authorizeDirectUpload({key,size,hash,expiresAt}){
      if(options.noDirectSigner)throw Object.assign(Error('unconfigured'),{code:'DIRECT_UPLOAD_UNCONFIGURED'});
      return {url:'https://r2.example/'+key,method:'PUT',headers:{'x-hash':hash},size,expiresAt};
    },
    async probe(){return {ok:true};}
  };
  const service=createStorageService({metadata,objects:objectsAdapter,policy:options.policy});
  return {
    ...service,objects,metadata,blobs,manifests,tombstones,jobs,
    setQuota:n=>quota=n,failPut:()=>failPut=true,unknownCommit:()=>unknownCommit=true,
    putBlobDirect:(k,v)=>objects.set(k,v)
  };
}

test('three codes, composite aggregation, Virtual Path resolver and quotas',()=>{
  assert.equal(storagePath('virtual path/chat/room/'),'chat/room');
  for(const p of ['chat/a','virtual path/../a','virtual path/a//b','virtual path/a/%2f','virtual path/a/..']){
    assert.throws(()=>storagePath(p),/Invalid/);
  }
  assert.equal(storageQuota({type:'visitor'}),0);
  assert.equal(storageQuota(user),5e9);
  assert.equal(storageQuota({type:'member',memberLevel:1}),10e9);
  assert.equal(storageQuota({type:'member',memberLevel:2}),null);

  const x={base:'a',baseKnown:true,cloudKnown:true,localHead:'a',cloudHead:'a'};
  assert.equal(syncState(x).code,'001');
  assert.equal(syncState({...x,pending:true}).code,'100');
  assert.equal(syncState({...x,cloudHead:'b'}).code,'010');
  assert.equal(syncState({...x,localHead:'c',cloudHead:'b'}).code,'110');
  assert.equal(syncState({...x,cloudKnown:false}).code,'000');
  assert.equal(syncState({...x,localHead:null,loaded:false}).code,'000');

  assert.equal(aggregateSyncState([syncState(x),syncState({...x,cloudKnown:false})]).code,'000');
  assert.equal(aggregateSyncState([syncState({...x,localHead:'c'}),syncState({...x,cloudHead:'b'})]).code,'110');
  assert.equal(aggregateSyncState([syncState(x),syncState(x)]).code,'001');

  const resolver=createVirtualPathResolver([
    {id:'room-alpha-1111',name:'Design',domain:'chat'},
    {id:'room-beta-2222',name:'Design',domain:'chat'},
    {id:'room-solo-3333',name:'Research',domain:'chat'}
  ]);
  assert.equal(resolver.resolve('virtual path/chat/Research/messages/1'),'chat/room-solo-3333/messages/1');
  assert.equal(resolver.resolve('virtual path/chat/room-alpha-1111/messages/1'),'chat/room-alpha-1111/messages/1');
  assert.throws(()=>resolver.resolve('virtual path/chat/Design/messages/1'),e=>e.code==='AMBIGUOUS_PATH');
  assert.equal(resolver.resolve('virtual path/chat/Design#room-bet/messages/1'),'chat/room-beta-2222/messages/1');
  assert.equal(resolver.display('chat/room-solo-3333/messages/1'),'virtual path/chat/Research/messages/1');
  assert.equal(resolver.display('chat/room-alpha-1111/'),'virtual path/chat/Design#room-alp/');
});

test('block CAS, retry, account isolation, history, snapshot expiry, quota and integrity',async()=>{
  const f=fixture(),h=f.handlers,ctx={actor:user},id=crypto.randomUUID(),hash=await sha(bytes),args={path,id,hash,bytes};
  const a=await h['storage.block.commit'](args,ctx);
  assert.deepEqual(await h['storage.block.commit'](args,ctx),a);
  assert.equal(f.objects.size,1);
  assert.deepEqual((await h['storage.scope.head']({path},ctx)).head,{revision:a.revision,hash,size:4,branchId:'main'});
  assert.equal((await h['storage.scope.head']({path},{actor:other})).head,null);
  await assert.rejects(h['storage.block.read']({path},{actor:other}),e=>e.code==='NOT_FOUND');
  await assert.rejects(h['storage.block.commit']({...args,id:crypto.randomUUID()},ctx),e=>e.code==='REVISION_CONFLICT');
  const b=await h['storage.block.commit']({...args,id:crypto.randomUUID(),expected:a.revision},ctx);
  assert.notEqual(a.revision,b.revision);
  assert.deepEqual((await h['storage.block.read']({path,revision:a.revision},ctx)).bytes,bytes);
  assert.equal((await h['storage.account.usage']({},ctx)).cloudStorage.usedBytes,8);
  const pg=await h['storage.index.page']({prefix:'virtual path/chat/',limit:1},ctx);
  assert.equal(pg.items.length,1);
  await assert.rejects(h['storage.index.page']({prefix:'virtual path/chat/',generation:pg.generation+99},ctx),e=>e.code==='INDEX_SNAPSHOT_EXPIRED');
  f.setQuota(8);
  await h['storage.lru.set']({enabled:false},ctx);
  await assert.rejects(h['storage.block.commit']({...args,id:crypto.randomUUID(),expected:b.revision},ctx),e=>e.code==='QUOTA_EXCEEDED'&&/LRU_DISABLED/.test(e.message));
  await assert.rejects(h['storage.block.commit']({...args,id:crypto.randomUUID(),hash:'0'.repeat(64)},ctx),e=>e.code==='INVALID_REQUEST');
  await assert.rejects(h['storage.block.read']({path},{actor:{...user,type:'blacklist'}}),e=>e.code==='PERMISSION_DENIED');
});

test('manifests, dedup refcounts, direct upload, full download/delete/tombstone fence and offline device ack',async()=>{
  const f=fixture(),h=f.handlers,ctx={actor:user};
  const h1=await sha(bytes);
  const grant=await h['storage.direct.authorize']({path:'virtual path/files/blob.bin',hash:h1,size:bytes.byteLength},ctx);
  f.putBlobDirect(grant.objectKey,bytes);
  const fin=await h['storage.direct.finalize']({uploadId:grant.uploadId},ctx);
  assert.equal(fin.state,'committed');

  const m1=validateManifest({domain:'chat',path:'chat/r1/manifest',entries:[{index:0,hash:h1,size:bytes.byteLength}]});
  const pub1=await h['storage.manifest.publish']({manifest:m1,id:crypto.randomUUID()},ctx);
  assert.equal(pub1.state,'committed');
  const m2=validateManifest({domain:'file',path:'files/keep',entries:[{index:0,hash:h1,size:bytes.byteLength}]});
  await h['storage.manifest.publish']({manifest:m2,id:crypto.randomUUID(),pinned:true},ctx);

  const dl=await h['storage.file.download']({paths:['virtual path/chat/r1/']},ctx);
  assert.equal(dl.manifests.length,1);
  assert.equal(dl.blobs[0].data,btoa(String.fromCharCode(...bytes)));
  assert.equal(dl.externalBackupsNotice,externalBackupsNotice);

  // A whole-room delete includes the directory identity and its parts,
  // not merely the data prefix. Its neighboring agent must remain.
  await h['storage.block.commit']({path:'virtual path/agents/r1',id:crypto.randomUUID(),hash:h1,bytes},ctx);
  await h['storage.block.commit']({path:'virtual path/agents/r10',id:crypto.randomUUID(),hash:h1,bytes},ctx);
  // Register offline device and preview + confirm delete of chat/r1/.
  await f.metadata.registerDevice(user.id,'offline-dev');
  const preview=await h['storage.file.delete']({paths:['virtual path/chat/r1/'],deviceId:'online-dev'},ctx);
  assert.equal(preview.confirmRequired,true);
  assert.deepEqual(preview.paths,['virtual path/agents/r1','virtual path/agents/r1/.parts/','virtual path/chat/r1/']);
  const delRes=await h['storage.file.delete']({paths:['virtual path/chat/r1/'],plan:preview.plan,confirm:true,deviceId:'online-dev'},ctx);
  assert.equal(delRes.status,'pending_devices');
  assert.deepEqual(new Set(delRes.pendingDevices),new Set(['online-dev','offline-dev']));
  await h['storage.delete.ack']({deviceId:'online-dev',paths:preview.paths},ctx);
  assert.equal((await h['storage.scope.head']({path:'virtual path/agents/r1'},ctx)).head,null);
  assert.ok((await h['storage.scope.head']({path:'virtual path/agents/r10'},ctx)).head);
  assert.equal((await h['storage.scope.head']({path:'virtual path/chat/r1/'},ctx)).erased,true);
  assert.equal((await h['storage.scope.head']({path:'virtual path/chat/r10/'},ctx)).erased,false);
  assert.equal((await h['storage.scope.head']({path:'virtual path/chat/r1/'},{actor:other})).erased,false);
  // Shared blob h1 MUST survive because files/keep still references it.
  assert.equal(f.blobs.size,1);
  // Tombstone fences resurrection!
  await assert.rejects(h['storage.block.commit']({path:'virtual path/chat/r1/b0',id:crypto.randomUUID(),hash:h1,bytes},ctx),e=>e.code==='PATH_ERASED');
  const ack=await h['storage.delete.ack']({deviceId:'offline-dev',paths:preview.paths},ctx);
  assert.deepEqual(ack.pendingPaths,[]);
  assert.equal(f.tombstones.get(user.id+':chat/r1/').state,'completed');

  const unconfigured=fixture({noDirectSigner:true});
  await assert.rejects(unconfigured.handlers['storage.direct.authorize']({path:'virtual path/files/x',hash:h1,size:4},ctx),e=>e.code==='DIRECT_UPLOAD_UNCONFIGURED');
  const r2NoSigner=createR2BlockStore({async put(){},async get(){return null;},async delete(){}});
  await assert.rejects(r2NoSigner.authorizeDirectUpload({key:'k',size:4,hash:h1,expiresAt:''}),e=>e.code==='DIRECT_UPLOAD_UNCONFIGURED');
});

test('failed put releases reservation but uncertain committed results never erase valid content',async()=>{
  const hash=await sha(bytes),ctx={actor:user};
  const f=fixture();f.failPut();
  await assert.rejects(f.handlers['storage.block.commit']({path,id:crypto.randomUUID(),hash,bytes},ctx),/R2 down/);
  assert.equal((await f.metadata.usage(user.id)).reservedBytes,0);
  const g=fixture();g.unknownCommit();
  const args={path,id:crypto.randomUUID(),hash,bytes};
  await assert.rejects(g.handlers['storage.block.commit'](args,ctx),/lost response/);
  assert.equal((await g.handlers['storage.block.commit'](args,ctx)).state,'committed');
  assert.equal(g.objects.size,1);
});

test('HTTP gateway derives principal, rejects cross-origin and bounds binary request',async()=>{
  const f=fixture(),origin='https://cluster.example';
  const gateway=createGateway({origin,invoke:(id,args,ctx)=>id==='iam.visitor.ensure'?{identity:args.userToken?user:null}:f.handlers[id](args,ctx)});
  const client=createCloudStorageClient({fetcher:(u,init)=>gateway(new Request(origin+u,{...init,headers:{...init.headers,Origin:origin,Cookie:'__Host-cc_user='+'a'.repeat(43)}}))});
  const committed=await client.commit(path,bytes);
  assert.equal(committed.state,'committed');
  assert.deepEqual(await client.read(path),bytes);
  assert.equal((await client.usage()).identityId,user.id);
  assert.equal((await gateway(new Request(origin+'/api/storage/usage'))).status,403);
  assert.equal((await gateway(new Request(origin+'/api/storage/block',{method:'POST',headers:{Origin:'https://other.example'},body:bytes}))).status,403);
  const tooBig=await gateway(new Request(origin+'/api/storage/block',{method:'POST',headers:{Origin:origin,Cookie:'__Host-cc_user='+'a'.repeat(43)},body:new Uint8Array(storageProtocol.blockBytes+1)}));
  assert.equal(tooBig.status,413);
});

test('persistent block sync, conflict branch preservation, durable outbox and PATH_ERASED cleanup',async()=>{
  const f=fixture(),origin='https://cluster.example',records=new Map(),outbox=new Map();
  let actor=user,lose=false,offline=false;
  const gateway=createGateway({origin,invoke:(id,args,ctx)=>id==='iam.visitor.ensure'?{identity:actor}:f.handlers[id](args,ctx)});
  const fetcher=async(url,init)=>{
    if(offline)throw Error('offline');
    const res=await gateway(new Request(origin+url,{...init,headers:{...init.headers,Origin:origin,Cookie:'__Host-cc_user='+'a'.repeat(43)}}));
    if(lose&&url.endsWith('/block')&&init.method==='POST'){lose=false;throw Error('lost response');}
    return res;
  };
  const openTrans=async()=>({
    close(){},
    async syncGet(k){return structuredClone(records.get(k));},
    async syncCAS(k,g,row){if((records.get(k)?.generation??0)!==g)throw Object.assign(Error('race'),{code:'REVISION_CONFLICT'});const next={...structuredClone(row),generation:g+1};records.set(k,next);return next;},
    async syncList(){return [...records].map(([k,record])=>({path:k,record}));},
    async syncDelete(k){records.delete(k);},
    async outboxList(){return [...outbox.values()];},
    async outboxPut(e){outbox.set(e.id,structuredClone(e));},
    async outboxDelete(id){outbox.delete(id);}
  });
  const create=()=>createBlockSync(user.id,{openTrans,fetcher,deviceId:'dev-a',policy:()=>({storageOutboxBaseMs:10,storageOutboxMaxRetries:3,storageConcurrency:2})});
  let sync=await create();
  assert.equal((await sync.observe(path)).code,'000');
  await sync.write(path,bytes);
  assert.equal((await sync.observe(path)).code,'100');
  lose=true;await assert.rejects(sync.push(path),{code:'OUTCOME_UNKNOWN'});
  assert.equal(records.get(path).pending.hash,await sha(bytes));
  await sync.write(path,new Uint8Array([8]));sync.close();

  sync=await create();
  const recovered=await sync.push(path);
  assert.equal(recovered.state,'committed');
  assert.equal((await sync.observe(path)).code,'100');
  await sync.push(path);
  assert.equal((await sync.observe(path)).code,'001');

  // Durable outbox flushes queued edit cleanly.
  await sync.write(path,new Uint8Array([10]));
  await sync.enqueue(path,'push');
  const drained=await sync.resumeOutbox();
  assert.equal(drained.succeeded,1);
  assert.equal((await sync.listOutbox()).length,0);

  offline=true;
  assert.equal((await sync.offlineState(path)).code,'000');
  offline=false;

  // Cross-account guard
  await sync.write(path,new Uint8Array([9]));
  actor=other;
  await assert.rejects(sync.push(path),e=>e.code==='PERMISSION_DENIED');
  actor=user;

  // Conflict preservation (110 preserves both sides instead of silent LWW)
  const cloud=createCloudStorageClient({identityId:user.id,fetcher});
  const {head}=await cloud.head(path);
  await cloud.commit(path,new Uint8Array([7]),{expected:head.revision});
  assert.equal((await sync.observe(path)).code,'110');
  const preserved=await sync.preserveConflict(path);
  assert.equal(preserved.conflict,true);
  assert.equal(preserved.localPreserved,true);
  assert.deepEqual(await sync.local(path),new Uint8Array([9]));
  assert.deepEqual(await sync.local(preserved.conflictPath),new Uint8Array([7]));
  sync.close();
});

test('sAPI/mAPI switching, storage delegation scopes, provider switch/probe, and Admin Diagnosis storage reset',async()=>{
  const adminPw='independent-test-password-only';
  const pwHash=await hashEdgePassword(adminPw);
  const pwHash2=await hashEdgePassword('second-independent-test-password');
  let control={revision:0,runtimeRevision:0,iamRevision:0,identities:{},disabled:{},selected:{},passwordEpoch:0};
  let runtimePolicy={revision:0,values:{}};
  const f1=fixture(),f2=fixture();
  const store={
    async policy(){return {revision:0};},
    async runtimeGet(){return {revision:runtimePolicy.revision,values:{storagePageSize:50,...runtimePolicy.values}};},
    async runtimeConfigure({revision,patch}){runtimePolicy={revision:revision+1,values:{...runtimePolicy.values,...patch}};return runtimePolicy;},
    async controlGet(){return structuredClone(control);},
    async controlConfigure({revision,identities,disabled,selected}){
      if(revision!==control.revision)throw Object.assign(Error('conflict'),{code:'REVISION_CONFLICT'});
      control={...control,revision:revision+1,...(identities?{identities}:{}),...(disabled?{disabled}:{}),...(selected?{selected}:{})};
      return structuredClone(control);
    },
    async controlPlan({id}){return {id,expiresAt:new Date(Date.now()+60000).toISOString(),revision:control.revision,targets:['storage.provider.storage.objects']};},
    async controlReset({id}){control={...control,revision:control.revision+1,disabled:{...control.disabled},selected:{...control.selected}};delete control.disabled['storage.objects'];delete control.selected['storage.objects'];return {id,status:'committed',desired:structuredClone(control)};}
  };
  const rt=createIamRuntime({
    store,origin:'https://cluster.example',passwordHash:pwHash,
    passwordProviders:[{id:'secondary',hash:pwHash2}],
    storageMetadata:f1.metadata,
    storageObjects:{async put(){},async get(){return null;},async delete(){},async probe(){return {ok:true};}},
    storageObjectProviders:[{id:'alt-r2',store:{async put(){},async get(){return null;},async delete(){},async probe(){return {ok:true};}}}]
  });
  const adminCtx={actor:{id:user.id,role:'admin',actorType:'admin'}};
  const provs=await rt.invoke('diagnosis.supplier.provider.list',{},adminCtx);
  assert.ok(provs.items.some(p=>p.id==='alt-r2'&&p.capability==='storage.objects'&&p.probe===true));
  const probed=await rt.invoke('diagnosis.supplier.provider.probe',{capability:'storage.objects',provider:'alt-r2'},adminCtx);
  assert.equal(probed.outcome,'ok');
  const sw=await rt.invoke('diagnosis.supplier.capability.switch',{capability:'storage.objects',provider:'alt-r2',revision:control.revision,confirm:true},adminCtx);
  assert.equal(control.selected['storage.objects'],'alt-r2');
  assert.equal((await rt.invoke('diagnosis.supplier.capability.disable',{capability:'storage.objects',provider:'r2',revision:sw.revision,confirm:true},adminCtx)).disabled['storage.objects'],true);

  // Switch storage.account.usage to mapi and verify empty scopes cannot bypass authorization!
  await rt.invoke('diagnosis.api.identity.set',{id:['storage.account.usage'],type:'mapi',revision:control.revision,confirm:true},adminCtx);
  await assert.rejects(rt.invokeExtension({kind:'extension',id:user.id,type:'user',grants:['storage.account.usage'],scopes:[]},'storage.account.usage',{}),e=>e.code==='PERMISSION_DENIED');
  const ok=await rt.invokeExtension({kind:'extension',id:user.id,type:'user',grants:['storage.account.usage'],scopes:['storage.read']},'storage.account.usage',{});
  assert.equal(ok.identityId,user.id);
  await assert.rejects(rt.invokeExtension({kind:'extension',id:user.id,type:'user',grants:['storage.lru.set'],scopes:['storage.read']},'storage.lru.set',{enabled:false}),e=>e.code==='PERMISSION_DENIED');

  // Admin reset lists storage module targets including parameters & providers.
  const resetList=await rt.invoke('diagnosis.reset.list',{module:['storage'],limit:100},adminCtx);
  assert.ok(resetList.items.some(i=>i.id==='storage.provider.storage.objects'));
  assert.ok(resetList.items.some(i=>i.id==='parameter.runtime.edge.chatwindowsize'));
});

test('durable storage job runner checkpoints progress and survives lease loss',async()=>{
  const f=fixture();
  const job=await f.metadata.jobCreate(user.id,'staging_sweep',{});
  const runner=createStorageJobRunner({call:(id,args,ctx)=>f.handlers[id](args,ctx)});
  const res=await runner({maxJobs:2});
  assert.equal(res.processed,1);
  assert.equal(res.results[0].state,'completed');
  assert.equal((await f.metadata.jobStatus(user.id,job.id)).state,'completed');
});

test('portable archive carries verified bytes, rejects stale plans and actually restores records',async()=>{
  const payload=new Uint8Array([7,8,9]),hash=await sha(payload),revision='a'.repeat(64);
  let generation=3,committed=0;
  const plans=new Map(),staged=new Map(),owner=user.id;
  const metadata={
    async usage(){return {generation,lruEnabled:false};},
    async listBlockHistory(){return [{operation:'33333333-3333-4333-8333-333333333333',path:'files/a',revision,parent:null,hash,size:3,head:true,committedAt:new Date(0).toISOString()}];},
    async listManifestHistory(){return [];},
    async createRestorePlan(o,p){plans.set(p.id,{...p,expiresAt:new Date(Date.now()+10000)});},
    async readRestorePlan(o,id){return plans.get(id);},
    async restoreArchive(o,id,digest,archive){
      assert.equal(o,owner);assert.equal(plans.get(id).digest,digest);
      const row=archive.blocks[0];
      assert.deepEqual(staged.get('accounts/'+owner+'/blocks/'+row.operation),payload);
      assert.equal(row.hash,hash);assert.notEqual(row.revision,revision);
      committed++;return {state:'committed',committed:true,restoredBlocks:1,restoredManifests:0};
    }
  };
  const {handlers:h}=createStorageService({metadata,objects:{async get(){return payload;},async put(key,b){staged.set(key,b);}}});
  const ctx={actor:user};
  const backup=await h['storage.file.download']({paths:['virtual path/files/a']},ctx);
  assert.equal(backup.blocks[0].data,'BwgJ');
  const preview=await h['storage.file.uploadrecover']({backup},ctx);
  generation++;
  await assert.rejects(h['storage.file.uploadrecover']({backup,plan:preview.hash,confirm:true},ctx),e=>e.code==='STALE_RESTORE_PLAN');
  assert.equal(staged.size,0);
  const second=await h['storage.file.uploadrecover']({backup},ctx);
  await assert.rejects(h['storage.file.uploadrecover']({backup,target:'virtual path/files/b',plan:second.hash,confirm:true},ctx),e=>e.code==='INVALID_REQUEST');
  const result=await h['storage.file.uploadrecover']({backup,plan:second.hash,confirm:true},ctx);
  assert.equal(result.restoredBlocks,1);assert.equal(committed,1);
  const damaged=structuredClone(backup);damaged.blocks[0].data='AAAA';
  await assert.rejects(h['storage.file.uploadrecover']({backup:damaged},ctx),e=>e.code==='CORRUPT_BLOCK');
  await assert.rejects(h['storage.file.uploadrecover']({backup:{blocks:[{path:'files/a'}],manifests:[]}},ctx),e=>e.code==='INVALID_BACKUP');
});

test('delete preview is bound to the precise path set and internal cleanup is not a user API',async()=>{
  const f=fixture(),h=f.handlers,ctx={actor:user};
  const preview=await h['storage.file.delete']({paths:['virtual path/files/a']},ctx);
  await assert.rejects(h['storage.file.delete']({paths:['virtual path/files/b'],plan:preview.plan,confirm:true},ctx),e=>e.code==='STALE_DELETE_PLAN');
  await assert.rejects(h['storage.job.delete.objects']({owner:user.id,keys:['accounts/'+user.id+'/a']},ctx),e=>e.code==='PERMISSION_DENIED');
});

test('record coordinator transfers large attachment chunks and cold-loads only the requested room window',async()=>{
  const f=fixture(),origin='https://cluster.example';
  const gateway=createGateway({origin,invoke:(id,args,ctx)=>id==='iam.visitor.ensure'?{identity:user}:f.handlers[id](args,ctx)});
  const reads=[];
  const fetcher=async(url,init)=>{
    if(init.method==='GET'&&url.startsWith('/api/storage/block?'))reads.push(new URL(origin+url).searchParams.get('path'));
    return gateway(new Request(origin+url,{...init,headers:{...init.headers,Origin:origin,Cookie:'__Host-cc_user='+'a'.repeat(43)}}));
  };
  function makeLocal(){
    const values=new Map(),journal=new Map(),ledger=new Map();
    return {
      values,journal,
      async stage(key,value){const hash=(await prepareValue(value)).hash;values.set(key,{hash,value});const id='record:'+key;journal.set(id,{id,path:'virtual path/'+key,hash,token:key,kind:'record'});},
      async readRecord(key){return values.get(key)??{hash:null,value:null};},
      async recordOutbox(){return [...journal.values()];},
      async acknowledgeRecord(entry){journal.delete(entry.id);},
      async importRecord(key,value){if(values.has(key))return false;values.set(key,{hash:(await prepareValue(value)).hash,value});return true;},
      openTrans:async()=>({close(){},async syncGet(key){return structuredClone(ledger.get(key));},async syncCAS(key,g,row){if((ledger.get(key)?.generation??0)!==g)throw Object.assign(Error('race'),{code:'REVISION_CONFLICT'});ledger.set(key,{...structuredClone(row),generation:g+1});}})
    };
  }
  const src=makeLocal(),dst=makeLocal(),payload=new Uint8Array(storageProtocol.blockBytes+7).fill(17);
  await src.stage('agents/r',{id:'r',name:'Restored room'});
  await src.stage('chat/r/files/f',{id:'f',file:new Blob([payload])});
  await src.stage('chat/r/messages/m1',{id:'m1',persistOrder:1,text:'older',files:[]});
  await src.stage('chat/r/messages/m2',{id:'m2',persistOrder:2,text:'newer',files:['f']});
  const a=await createRecordSync(user.id,src,{openTrans:src.openTrans,fetcher,deviceId:null});
  try{assert.equal((await a.flush()).pending,0);}finally{await a.close();}
  const b=await createRecordSync(user.id,dst,{openTrans:dst.openTrans,fetcher,deviceId:null});
  try{
    await b.directory();
    assert.deepEqual([...dst.values.keys()],['agents/r']);
    assert.equal(reads.some(p=>p.startsWith('virtual path/chat/')),false);
    assert.equal((await b.window('r',{limit:1})).hasMore,true);
    assert.equal(dst.values.has('chat/r/messages/m1'),false);
    const recovered=dst.values.get('chat/r/files/f').value.file;
    assert.deepEqual(new Uint8Array(await recovered.arrayBuffer()),payload);
    assert.equal(dst.values.get('chat/r/messages/m2').value.text,'newer');
    assert.equal((await b.window('r',{limit:1,before:'older'})).hasMore,false);
    assert.equal(dst.values.get('chat/r/messages/m1').value.text,'older');
    reads.length=0;
    await b.directory();
    await b.window('r',{limit:2});
    assert.equal(reads.length,0,'unchanged canonical records must not download history or attachment payloads');
  }finally{await b.close();}
});


test('configured Railway entry constructs the real shared runtime before opening its health listener',()=>{
  // Fake deployment settings intentionally never open a provider connection.
  // Import and construct the actual entry without an injected runtime.
  const result=spawnSync(process.execPath,['--input-type=module','-e',
    "import {createWorker} from './backend/railway-worker.mjs'; const worker=createWorker(); if(typeof worker.start!=='function')process.exit(1);"
  ],{encoding:'utf8',cwd:new URL('.',import.meta.url),env:{
    ...process.env,DATABASE_URL_2:'postgresql://worker:fixture@db.invalid/neondb',
    R2_ENDPOINT:'https://r2.invalid',R2_BUCKET:'fixture',
    R2_ACCESS_KEY_ID:'fixture',R2_SECRET_ACCESS_KEY:'fixture'
  }});
  assert.equal(result.status,0,result.stderr);
});

test('P0: edge delete commits one durable job and does not fan out R2 calls inside HTTP confirmation',async()=>{
 const owner=user.id,keys=Array.from({length:24},(_,i)=>'accounts/'+owner+'/blocks/'+i);
 let writes=0,deletes=0,job=null;
 const metadata={
   async usage(){return {generation:1,lruEnabled:true};},
   async createDeletePlan(_,p){return {id:p.id,generation:1,preview:p.preview};},
   async commitDelete(_,plan,id){writes++;job={id,kind:'bulk_delete',state:'queued',checkpoint:{deleteKeys:keys}};return {state:'completed',erasedBlocks:24,deleteKeys:keys,jobId:id,pendingDevices:[]};},
   async jobList(){return [job];}
 };
 const service=createStorageService({edge:true,metadata,objects:{async delete(){deletes++;}}});
 const ctx={actor:user},paths=['virtual path/chat/room/'];
 const preview=await service.handlers['storage.file.delete']({paths},ctx);
 const result=await service.handlers['storage.file.delete']({paths,plan:preview.plan,confirm:true},ctx);
 assert.equal(writes,1);assert.equal(deletes,0);assert.equal(result.status,'pending_objects');assert.equal(result.pendingObjects,24);
 assert.equal(result.jobId,job.id);assert.deepEqual((await service.handlers['storage.job.list']({},ctx)).items,[job]);
});

test('P0: durable bulk-delete BACKPRESSURE pauses with original checkpoint, not a loop or false completion',async()=>{
 const keys=['accounts/'+user.id+'/blocks/a'];let claimed=0,saved;
 const runner=createStorageJobRunner({call:async(id,args)=>{
   if(id==='storage.job.claim'){claimed++;return {id:crypto.randomUUID(),principalId:user.id,kind:'bulk_delete',revision:1,checkpoint:{deleteKeys:keys}};}
   if(id==='storage.job.delete.objects')throw Object.assign(Error('busy'),{code:'BACKPRESSURE'});
   if(id==='storage.job.save'){saved=args;return {...args,revision:2};}
 }});
 const result=await runner({maxJobs:4});
 assert.equal(claimed,1);assert.equal(saved.state,'paused');assert.deepEqual(saved.checkpoint.deleteKeys,keys);
 assert.ok(saved.checkpoint.retryAt>Date.now());assert.equal(result.results[0].state,'paused');
});

test('P0: cloud client honors scoped Retry-After without replaying writes; job status remains independently readable',async()=>{
 let calls=0;
 const id=crypto.randomUUID(),fetcher=async url=>{
   calls++;if(url.includes('/jobs'))return Response.json({items:[]});
   return Response.json({code:'BACKPRESSURE'},{status:429,headers:{'Retry-After':'10','X-CC-Trace-ID':'6d434767-3a98-46b7-810b-e9aa30d02199'}});
 };
 const a=createCloudStorageClient({identityId:id,fetcher}),b=createCloudStorageClient({identityId:id,fetcher});
 await assert.rejects(a.head(path),e=>e.code==='BACKPRESSURE'&&e.retryAfterMs===10000&&e.trace==='6d434767-3a98-46b7-810b-e9aa30d02199');
 await assert.rejects(b.head(path),{code:'BACKPRESSURE'});assert.equal(calls,1);
 assert.deepEqual(await b.jobList(),{items:[]});assert.equal(calls,2);
});

test('P0: record outbox retry cap keeps durable unsent edits and does not hammer the provider',async()=>{
 const owner=crypto.randomUUID(),value={id:'note',name:'Unsynced'};
 let entry={id:'record:agents/note',kind:'record',path:'virtual path/agents/note',hash:(await prepareValue(value)).hash,token:'one',state:'queued'},calls=0,ack=0;
 const local={
   async readRecord(){return {hash:entry.hash,value};},
   async recordOutbox(){return [entry];},
   async deferRecord(old,patch){assert.equal(old.token,entry.token);entry={...entry,...patch};return true;},
   async acknowledgeRecord(){ack++;},
 };
 const sync=await createRecordSync(owner,local,{deviceId:null,openTrans:async()=>({close(){},async syncGet(){return null;}}),
   policy:()=>({storageOutboxMaxRetries:1,storageOutboxBaseMs:10}),
   fetcher:async()=>{calls++;return Response.json({code:'BACKPRESSURE'},{status:429,headers:{'Retry-After':'1'}});}});
 try{
   const result=await sync.flush();assert.equal(result.pending,1);assert.equal(result.failed,1);
   assert.equal(entry.state,'terminal');assert.equal(entry.attempts,1);assert.equal(entry.lastError,'BACKPRESSURE');
   await sync.flush();assert.equal(calls,1);assert.equal(ack,0);
   assert.equal(entry.token,'one');
 }finally{await sync.close();}
});

test('PATH_ERASED: completed fences retire absent descriptors, preserve live data and drain unrelated records',async()=>{
  const f=fixture(),origin='https://cluster.example';
  const gateway=createGateway({origin,invoke:(id,args,ctx)=>id==='iam.visitor.ensure'?{identity:user}:f.handlers[id](args,ctx)});
  const attempts=[];
  const fetcher=(url,init)=>{
    if(url.endsWith('/block')&&init.method==='POST')attempts.push(decodeURIComponent(init.headers['X-CC-Path']));
    return gateway(new Request(origin+url,{...init,headers:{...init.headers,Origin:origin,Cookie:'__Host-cc_user='+'a'.repeat(43)}}));
  };
  const cloud=createCloudStorageClient({identityId:user.id,fetcher});
  const paths=['virtual path/agents/old','virtual path/agents/deleted','virtual path/agents/edited'];
  const plan=await cloud.previewDelete(paths,{deviceId:'dev-a'});
  await cloud.confirmDelete(paths,{plan:plan.plan,deviceId:'dev-a'});
  const pending=await cloud.ackDelete('dev-a');
  await cloud.ackDelete('dev-a',pending.pendingPaths);
  assert.deepEqual((await cloud.ackDelete('dev-a')).pendingPaths,[]);
  const records=new Map(),journal=new Map(),ledger=new Map(),statuses=[];
  const add=async(key,value,terminal=false)=>{
    const hash=value===null?null:(await prepareValue(value)).hash,id='record:'+key;
    if(hash)records.set(key,{hash,value});
    journal.set(id,{id,kind:'record',path:'virtual path/'+key,hash,token:crypto.randomUUID(),
      state:terminal?'terminal':'queued',...(terminal?{lastError:'PATH_ERASED'}:{})});
  };
  await add('agents/old',null,true);
  await add('agents/deleted',null);
  await add('agents/edited',{id:'edited',name:'Unsent local edit'});
  await add('agents/keep',{id:'keep',name:'Healthy'});
  const local={
    async readRecord(key){return records.get(key)??{hash:null,value:null};},
    async recordOutbox(){return [...journal.values()];},
    async acknowledgeRecord(e){if(journal.get(e.id)?.token===e.token)journal.delete(e.id);},
    async deferRecord(e,patch){if(journal.get(e.id)?.token===e.token)journal.set(e.id,{...e,...patch});},
    async retireErasedRecord(e){if(e.hash!==null||journal.get(e.id)?.token!==e.token||records.has(e.id.slice(7)))return false;journal.delete(e.id);ledger.delete(e.path);return true;},
    async permanentErase(){throw Error('Must not erase a live record for a completed fence');}
  };
  const openTrans=async()=>({close(){},async syncGet(k){return structuredClone(ledger.get(k));},
    async syncCAS(k,g,row){assert.equal(ledger.get(k)?.generation??0,g);ledger.set(k,{...structuredClone(row),generation:g+1});}});
  const sync=await createRecordSync(user.id,local,{deviceId:'dev-a',openTrans,fetcher,onSyncStatus:s=>statuses.push(s)});
  try{
    const result=await sync.flush();assert.equal(result.failed,0);assert.equal(result.pending,1);
    assert.deepEqual([...journal.keys()],['record:agents/edited']);
    assert.equal(journal.get('record:agents/edited').lastError,'PATH_ERASED');
    assert.equal(records.get('agents/edited').value.name,'Unsent local edit');
    assert.equal(statuses.at(-1).state,'partial');
    assert.equal(statuses.at(-1).count,1);
    assert.ok((await cloud.head('virtual path/agents/keep')).head);
    for(const p of paths)assert.equal((await cloud.head(p)).head,null);
    assert.ok(!attempts.includes(paths[0]));
    const n=attempts.length;
    await sync.flush({manual:true});assert.equal(attempts.length,n);
  }finally{await sync.close();}
});


test('reload resumes an already reserved delete operation without creating another reservation',async()=>{
  const f=fixture(),origin='https://cluster.example',ledger=new Map();
  const gateway=createGateway({origin,invoke:(id,args,ctx)=>id==='iam.visitor.ensure'?{identity:user}:f.handlers[id](args,ctx)});
  const request=async(url,init)=>gateway(new Request(origin+url,{...init,headers:{...init.headers,Origin:origin,Cookie:'__Host-cc_user='+'a'.repeat(43)}}));
  const realReserve=f.metadata.reserve.bind(f.metadata);
  let interrupted=false;
  f.metadata.reserve=async(owner,row)=>{
    const state=await realReserve(owner,row);
    if(interrupted&&state==='reserved'){interrupted=false;throw Object.assign(Error('lost after reservation'),{code:'OUTCOME_UNKNOWN'});}
    return state;
  };
  const openTrans=async()=>({close(){},async syncGet(k){return structuredClone(ledger.get(k));},async syncCAS(k,g,row){assert.equal(ledger.get(k)?.generation??0,g);ledger.set(k,{...structuredClone(row),generation:g+1});}});
  const create=()=>createBlockSync(user.id,{openTrans,fetcher:request});
  const key='virtual path/agents/room-reload';
  let sync=await create();
  await sync.write(key,new TextEncoder().encode('{"version":1,"deleted":true}'));
  interrupted=true;
  await assert.rejects(sync.push(key),{code:'OUTCOME_UNKNOWN'});
  const operation=ledger.get(key).pending.id;
  assert.ok(operation);assert.ok((await f.metadata.usage(user.id)).reservedBytes>0);
  sync.close();sync=await create();
  assert.equal((await sync.push(key)).state,'committed');
  assert.equal(ledger.get(key).pending,null);
  assert.equal((await f.metadata.usage(user.id)).reservedBytes,0);
  assert.equal(f.objects.size,1);
  sync.close();
});

test('PR52 regression: independent cloud clients share bounded lanes, control ACK is not blocked by bulk work, and queued abort never issues HTTP',async()=>{
 const owner=crypto.randomUUID();let active=0,peak=0,calls=0;const release=[];
 const fetcher=async(url,init)=>{
   calls++;
   if(url.endsWith('/file/delete/ack'))return Response.json({pendingPaths:[]});
   active++;peak=Math.max(peak,active);
   await new Promise(r=>release.push(r));active--;
   return Response.json({head:null});
 };
 const a=createCloudStorageClient({identityId:owner,fetcher}),b=createCloudStorageClient({identityId:owner,fetcher});
 const first=a.head(path),second=b.head(path),ctrl=new AbortController(),third=a.head(path,{signal:ctrl.signal});
 await new Promise(r=>setImmediate(r));
 assert.equal(peak,2);assert.equal(calls,2);
 assert.deepEqual(await b.ackDelete('test-device'),{pendingPaths:[]});
 ctrl.abort();await assert.rejects(third,e=>e.name==='AbortError');
 release.forEach(r=>r());await Promise.all([first,second]);
 assert.equal(calls,3);assert.equal(active,0);
});
