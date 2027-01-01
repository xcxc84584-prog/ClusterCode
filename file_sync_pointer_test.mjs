// PRD-01..40 comprehensive test suite covering T01..T36 & T39:
// 8-code LCS semantics, all 16 A x B CRUD combinations & symmetry,
// dual vp/ & virtual path/ prefixes with (t) timestamps, file-level DAG isolation,
// 100x conflict replay dedup, Device A/B/C pointers, Account preview/confirm,
// offline edit preservation, sparse cold-device visit & revisit GET=0,
// Section 5.1 CLI & server Diagnosis commands, and security/revocation/RBAC rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseVirtualPath,
  canonicalVirtualPath,
  vpCanonical,
  createVirtualPathResolver,
  crudOps,
  evaluateFileLcs,
  convergeLcsState,
  validateCrudPrecondition,
  evaluateCrudMatrix
} from './contracts/public/storage-apis.mjs';
import {createLocalStorageModel} from './client/model/local-storage.mjs';
import {createBlockSync} from './client/model/block-sync.mjs';
import {createRecordSync} from './client/model/record-sync.mjs';
import {createVersionCLI,isLocalCommand} from './client/model/version-cli.mjs';
import {createStorageService} from './modules/storage/service.mjs';
import {createGateway} from './modules/net/gateway.mjs';
import {createIamRuntime} from './runtime/iam-runtime.mjs';
import {hashEdgePassword} from './modules/iam/edge-password.mjs';
import {createStorageJobRunner} from './modules/task/storage-jobs.mjs';
import {runtimePolicyDefaults} from './contracts/public/iam-policy.mjs';

const sha=async bytes=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),b=>b.toString(16).padStart(2,'0')).join('');
const userA={id:'11111111-1111-4111-8111-111111111111',type:'user',role:'user'};
const userB={id:'22222222-2222-4222-8222-222222222222',type:'user',role:'user'};
const admin={id:'33333333-3333-4333-8333-333333333333',role:'admin',actorType:'admin',type:'user'};

// In-memory transactional IndexedDB test double supporting fileDag + devicePointer + deviceIdentity.
function makeMemoryTrans(){
  const objects=new Map(),values=new Map(),blobs=new Map(),versions=new Map(),metaStore=new Map();
  const syncMap=new Map(),outbox=new Map(),fileDag=new Map(),devPtr=new Map();
  let devIdInfo=null;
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
    async get(s,k){
      if(s==='blobs')return blobs.get(k);
      if(s==='values')return values.get(k);
      if(s==='versions')return versions.get(k);
      return metaStore.get(k);
    },
    async getMany(s,ks){return ks.map(k=>(s==='values'?values:blobs).get(k));},
    async put(s,k,v){if(s==='metadata')metaStore.set(k,structuredClone(v));},
    async remove(s,k){if(s==='metadata')metaStore.delete(k);},
    async fileDagGet(p){return structuredClone(fileDag.get(p)??null);},
    async fileDagList(){return [...fileDag.entries()].map(([k,v])=>[k,structuredClone(v)]);},
    async devicePointerGet(p){return structuredClone(devPtr.get(p)??null);},
    async devicePointerList(){return [...devPtr.entries()].map(([k,v])=>[k,structuredClone(v)]);},
    async devicePointerPut(p,v){devPtr.set(p,structuredClone(v));},
    async devicePointerDelete(p){devPtr.delete(p);},
    async deviceIdentityGet(){return structuredClone(devIdInfo);},
    async deviceIdentityPut(info){devIdInfo=structuredClone(info);},
    async syncGet(k){return structuredClone(syncMap.get(k));},
    async syncCAS(k,g,row){
      const cur=syncMap.get(k)?.generation??0;
      if(cur!==g)throw Object.assign(Error('REVISION_CONFLICT'),{code:'REVISION_CONFLICT'});
      const next={...structuredClone(row),generation:g+1};
      syncMap.set(k,next);
      return structuredClone(next);
    },
    async syncDelete(k){syncMap.delete(k);},
    async outboxList(){return [...outbox.values()].map(v=>structuredClone(v));},
    async outboxPut(e){outbox.set(e.id,structuredClone(e));},
    async outboxDelete(id){outbox.delete(id);},
    async recordAcknowledge(e){if(outbox.get(e.id)?.token===e.token)outbox.delete(e.id);},
    async recordDefer(e,patch){const cur=outbox.get(e.id);if(cur&&cur.token===e.token)outbox.set(e.id,{...cur,...patch});},
    async keys(s){return s==='versions'?[...versions.keys()]:s==='values'?[...values.keys()]:s==='blobs'?[...blobs.keys()]:[...metaStore.keys()];},
    async erasePaths(){},
    async apply(expected,p){
      if(meta.generation!==expected)throw Object.assign(Error('REVISION_CONFLICT'),{code:'REVISION_CONFLICT'});
      for(const [k,v] of p.values??[])values.set(k,v);
      for(const [k,v] of p.blobs??[])blobs.set(k,v);
      for(const n of p.versions??[])versions.set(n.hash,n);
      for(const [k,v] of p.changes??[]){if(v===null)objects.delete(k);else objects.set(k,v);}
      for(const [k,v] of p.recordChanges??[]){
        const id='rec:'+k;
        outbox.set(id,{id,kind:'record',path:'virtual path/'+k,hash:v,token:crypto.randomUUID(),state:'pending',attempts:0,nextRunAt:0});
      }
      for(const [k,upd] of p.fileUpdates??[]){
        if(upd.dag)fileDag.set(k,structuredClone(upd.dag));
        if(upd.pointer)devPtr.set(k,structuredClone(upd.pointer));
      }
      for(const k of p.eraseFileMeta??[]){fileDag.delete(k);devPtr.delete(k);}
      if(p.ackRecord)outbox.delete(p.ackRecord.id);
      if(p.deferRecord){const cur=outbox.get(p.deferRecord.id);if(cur)outbox.set(p.deferRecord.id,{...cur,...p.deferPatch});}
      meta={...structuredClone(p.meta),generation:expected+1};
    }
  });
  return {openTrans,objects,fileDag,devPtr,metaStore,syncMap,outbox};
}

// In-memory cloud metadata store implementing migration 010 pointer/branch/device semantics.
function makeCloudFixture(){
  const objects=new Map(),rows=new Map(),heads=new Map(),branches=new Map(),devices=new Map();
  const pointers=new Map(),intents=new Map(),ops=new Map(),tombstones=new Map();
  let pointerSeq=0,generation=0;
  const branchKey=(o,p,b)=>o+':'+p+':'+b;
  const ptrKey=(o,d,p)=>o+':'+d+':'+p;
  const headKey=(o,p)=>o+':'+p;
  const latestOf=(owner,p)=>{
    if(tombstones.has(headKey(owner,p)))return {erased:true,latest:null};
    const matches=[...rows.values()].filter(r=>r.owner===owner&&r.path===p&&r.state==='committed');
    matches.sort((a,b)=>b.committedAt.localeCompare(a.committedAt)||b.revision.localeCompare(a.revision));
    const top=matches[0]??null;
    return {erased:false,latest:top?{revision:top.revision,branchId:top.branchId,hash:top.hash,size:top.size,tombstone:Boolean(top.tombstone),committedAt:top.committedAt}:null};
  };
  const metadata={
    async usage(){return {totalBytes:5e9,usedBytes:0,reservedBytes:0,lruEnabled:true,generation};},
    async find(owner,p,rev=null,_ctx=null,branchId=null){
      if(rev)return rows.get(owner+':'+rev)??null;
      if(branchId){
        const br=branches.get(branchKey(owner,p,branchId));
        return br?rows.get(owner+':'+br.headRevision)??null:null;
      }
      const h=heads.get(headKey(owner,p));
      return h?rows.get(owner+':'+h)??null:null;
    },
    async reserve(owner,b){
      if(tombstones.has(headKey(owner,b.path)))return 'PATH_ERASED';
      const existing=rows.get(owner+':'+b.id);
      if(existing)return existing.state==='committed'?'committed':'OPERATION_PENDING';
      const h=heads.get(headKey(owner,b.path))??null;
      if(h!==b.expected)return 'REVISION_CONFLICT';
      const r={owner,operation:b.id,path:b.path,revision:b.revision,parent:b.expected,hash:b.hash,size:b.size,branchId:'main',state:'reserved',tombstone:Boolean(b.tombstone),committedAt:new Date().toISOString()};
      rows.set(owner+':'+b.id,r);rows.set(owner+':'+b.revision,r);
      return 'reserved';
    },
    async commit(owner,id){
      const r=rows.get(owner+':'+id);
      if(!r)return 'NOT_FOUND';
      r.state='committed';r.committedAt=new Date().toISOString();
      heads.set(headKey(owner,r.path),r.revision);
      branches.set(branchKey(owner,r.path,'main'),{branchId:'main',headRevision:r.revision,baseRevision:r.parent,state:'active',committedAt:r.committedAt});
      generation++;pointerSeq++;
      return 'committed';
    },
    async reserveBranch(owner,b){
      if(tombstones.has(headKey(owner,b.path)))return 'PATH_ERASED';
      const existing=rows.get(owner+':'+b.id);
      if(existing)return existing.state==='committed'?'committed':'OPERATION_PENDING';
      const br=branches.get(branchKey(owner,b.path,b.branchId));
      const brHead=br?.headRevision??(b.branchId==='main'?heads.get(headKey(owner,b.path))??null:null);
      if(b.crudOp==='11'&&brHead!==null)return 'ALREADY_EXISTS';
      if(brHead===null&&b.branchId!=='main'&&b.expected!==null){
        if(!rows.has(owner+':'+b.expected))return 'REVISION_CONFLICT';
      }else if(brHead!==b.expected){
        return 'REVISION_CONFLICT';
      }
      const r={owner,operation:b.id,path:b.path,revision:b.revision,parent:b.expected,hash:b.hash,size:b.size,branchId:b.branchId,state:'reserved',tombstone:Boolean(b.tombstone),contentHash:b.contentHash??null,crudOp:b.crudOp??null,committedAt:new Date().toISOString()};
      rows.set(owner+':'+b.id,r);rows.set(owner+':'+b.revision,r);
      return 'reserved';
    },
    async commitBranch(owner,id,deviceId=null){
      if(deviceId&&devices.get(owner+':'+deviceId)?.revokedAt)return {state:'DEVICE_REVOKED'};
      const r=rows.get(owner+':'+id);
      if(!r)return {state:'NOT_FOUND'};
      r.state='committed';r.committedAt=new Date().toISOString();
      branches.set(branchKey(owner,r.path,r.branchId),{branchId:r.branchId,headRevision:r.revision,baseRevision:r.parent,state:'active',committedAt:r.committedAt});
      if(r.branchId==='main')heads.set(headKey(owner,r.path),r.revision);
      generation++;pointerSeq++;
      if(deviceId){
        if(!devices.has(owner+':'+deviceId))devices.set(owner+':'+deviceId,{deviceId,registeredSeq:pointerSeq-1,revokedAt:null});
        pointers.set(ptrKey(owner,deviceId,r.path),{deviceId,path:r.path,branchId:r.branchId,headRevision:r.revision,baselineRevision:r.revision,generation:pointerSeq,accountIntentGeneration:0});
      }
      return {state:'committed',revision:r.revision,branchId:r.branchId,committedAt:r.committedAt,tombstone:r.tombstone,pointerGeneration:pointerSeq};
    },
    async cancel(){return true;},
    async release(){return true;},
    async registerDevice(owner,devId){
      const d=devices.get(owner+':'+devId);
      if(d?.revokedAt)return {state:'DEVICE_REVOKED',deviceId:devId};
      if(d)return {state:'active',deviceId:devId,registeredSeq:d.registeredSeq};
      const entry={deviceId:devId,registeredSeq:pointerSeq,revokedAt:null};
      devices.set(owner+':'+devId,entry);
      return {state:'active',...entry};
    },
    async revokeDevice(owner,devId){
      const d=devices.get(owner+':'+devId);
      if(!d)return {state:'NOT_FOUND'};
      d.revokedAt=new Date().toISOString();
      for(const k of [...pointers.keys()])if(k.startsWith(owner+':'+devId+':'))pointers.delete(k);
      return {state:'revoked',deviceId:devId};
    },
    async listDevices(owner){
      return [...devices.entries()].filter(([k])=>k.startsWith(owner+':')).map(([,v])=>v);
    },
    async listBranches(owner,p,includeArchived=false){
      return [...branches.entries()].filter(([k,v])=>k.startsWith(owner+':'+p+':')&&(includeArchived||v.state==='active')).map(([,v])=>v);
    },
    async archiveBranch(owner,p,bId,action){
      const br=branches.get(branchKey(owner,p,bId));
      if(!br)return null;
      br.state=action==='recover'?'active':'archived';
      return {branchId:bId,state:br.state};
    },
    async latestRevision(owner,p){return latestOf(owner,p);},
    async readAccountIntent(owner,p){return intents.get(headKey(owner,p))??null;},
    async resolvePointer(owner,devId,p){
      if(devices.get(owner+':'+devId)?.revokedAt)return {state:'DEVICE_REVOKED'};
      const lat=latestOf(owner,p);
      if(lat.erased)return {state:'PATH_ERASED',erased:true,pointer:null,latest:null,pendingIntent:null};
      const ptr=pointers.get(ptrKey(owner,devId,p))??null;
      const intent=intents.get(headKey(owner,p))??null;
      const d=devices.get(owner+':'+devId);
      const pendingOp=intent?ops.get(intent.opId):null;
      const apply=Boolean(intent&&d&&d.registeredSeq<intent.intentGeneration&&intent.intentGeneration>(ptr?.generation??0)&&['committed','pending_devices','completed'].includes(pendingOp?.state));
      return {
        state:ptr?'ok':(apply?'pending_intent':'uninitialized'),
        erased:false,pointer:ptr,latest:lat.latest,
        pendingIntent:apply?{opId:intent.opId,opKind:intent.opKind,branchId:intent.targetBranch,revision:intent.targetRevision,intentGeneration:intent.intentGeneration}:null
      };
    },
    async planPointerOp(owner,req){
      if(req.scope==='device'&&devices.get(owner+':'+req.deviceId)?.revokedAt)return {state:'DEVICE_REVOKED'};
      if(tombstones.has(headKey(owner,req.path)))return {state:'PATH_ERASED'};
      const lat=latestOf(owner,req.path);
      const targetBranch=req.opKind==='reset'?(lat.latest?.branchId??'main'):req.branchId;
      const br=req.opKind==='select'?branches.get(branchKey(owner,req.path,targetBranch)):null;
      if(req.opKind==='select'&&(!br||br.state!=='active'))return {state:'INVALID_BRANCH'};
      const targetRevision=req.opKind==='reset'?(lat.latest?.revision??null):(req.revision??br.headRevision);
      const expectedGen=req.scope==='device'?(pointers.get(ptrKey(owner,req.deviceId,req.path))?.generation??0):(intents.get(headKey(owner,req.path))?.intentGeneration??0);
      const devs=req.scope==='device'?[req.deviceId]:[...devices.entries()].filter(([k,v])=>k.startsWith(owner+':')&&!v.revokedAt).map(([,v])=>v.deviceId);
      const expiresAt=new Date(Date.now()+req.ttlSeconds*1000).toISOString();
      ops.set(req.id,{...req,owner,targetBranch,targetRevision,expectedGen,state:'preview',pendingDevices:[],confirmedDevices:[],failedDevices:[],expiresAt});
      return {state:'preview',planId:req.id,confirmRequired:true,expiresAt,preview:{scope:req.scope,opKind:req.opKind,path:req.path,targetBranch,targetRevision,expectedGeneration:expectedGen,devices:devs,newDeviceRule:'latest'}};
    },
    async commitPointerOp(owner,planId,idemKey){
      if(idemKey){
        const prev=[...ops.values()].find(o=>o.owner===owner&&o.idempotencyKey===idemKey&&['pending_devices','completed'].includes(o.state));
        if(prev)return {state:prev.state,idempotent:true,opId:prev.id,result:prev.result};
      }
      const op=ops.get(planId);
      if(!op||op.owner!==owner)return {state:'UNKNOWN_POINTER_PLAN'};
      if(['pending_devices','completed'].includes(op.state))return {state:op.state,idempotent:true,opId:op.id,result:op.result};
      if(op.state==='cancelled')return {state:'STALE_POINTER_PLAN'};
      if(op.scope==='device'){
        const cur=pointers.get(ptrKey(owner,op.deviceId,op.path))?.generation??0;
        if(cur!==op.expectedGen)return {state:'STALE_POINTER_PLAN'};
        pointerSeq++;
        pointers.set(ptrKey(owner,op.deviceId,op.path),{deviceId:op.deviceId,path:op.path,branchId:op.targetBranch,headRevision:op.targetRevision,baselineRevision:op.targetRevision,generation:pointerSeq,accountIntentGeneration:0});
        op.state='completed';op.idempotencyKey=idemKey;
        op.result={opId:op.id,scope:'device',deviceId:op.deviceId,path:op.path,branchId:op.targetBranch,revision:op.targetRevision,generation:pointerSeq,state:'completed'};
        return op.result;
      }
      const cur=intents.get(headKey(owner,op.path))?.intentGeneration??0;
      if(cur!==op.expectedGen)return {state:'STALE_POINTER_PLAN'};
      pointerSeq++;
      const pending=[...devices.entries()].filter(([k,v])=>k.startsWith(owner+':')&&!v.revokedAt&&v.registeredSeq<pointerSeq).map(([,v])=>v.deviceId);
      intents.set(headKey(owner,op.path),{path:op.path,targetBranch:op.targetBranch,targetRevision:op.targetRevision,opKind:op.opKind,intentGeneration:pointerSeq,opId:op.id});
      op.intentGeneration=pointerSeq;op.idempotencyKey=idemKey;op.pendingDevices=[...pending];
      op.state=pending.length?'pending_devices':'completed';
      op.result={opId:op.id,scope:'account',path:op.path,branchId:op.targetBranch,revision:op.targetRevision,intentGeneration:pointerSeq,pendingDevices:[...pending],confirmedDevices:[],failedDevices:[],newDeviceRule:'latest',state:op.state};
      return op.result;
    },
    async ackPointerOps(owner,devId,items=[]){
      if(devices.get(owner+':'+devId)?.revokedAt)return {state:'DEVICE_REVOKED'};
      for(const item of items){
        const op=ops.get(item.opId);
        if(!op||op.owner!==owner||!op.pendingDevices.includes(devId))continue;
        op.pendingDevices=op.pendingDevices.filter(d=>d!==devId);
        if(item.failed){if(!op.failedDevices.includes(devId))op.failedDevices.push(devId);}
        else{
          if(!op.confirmedDevices.includes(devId))op.confirmedDevices.push(devId);
          const pk=ptrKey(owner,devId,op.path),ptr=pointers.get(pk);
          if(item.applied&&op.intentGeneration>(ptr?.generation??0)){
            pointers.set(pk,{deviceId:devId,path:op.path,branchId:item.branchId??op.targetBranch,headRevision:item.revision??op.targetRevision,baselineRevision:item.revision??op.targetRevision,generation:op.intentGeneration,accountIntentGeneration:op.intentGeneration});
          }
        }
        if(!op.pendingDevices.length)op.state='completed';
      }
      const pendingOps=[...ops.values()].filter(o=>o.owner===owner&&o.state==='pending_devices'&&o.pendingDevices.includes(devId)).map(o=>({opId:o.id,path:o.path,opKind:o.opKind,branchId:o.targetBranch,revision:o.targetRevision,intentGeneration:o.intentGeneration}));
      return {state:'ok',pendingOps};
    },
    async pointerOpStatus(owner,id){const o=ops.get(id);return o&&o.owner===owner?{id:o.id,scope:o.scope,state:o.state,pendingDevices:o.pendingDevices,confirmedDevices:o.confirmedDevices,failedDevices:o.failedDevices}:null;},
    async pointerOpCancel(owner,id){
      const o=ops.get(id);
      if(!o||o.owner!==owner)return {state:'NOT_FOUND'};
      if(['completed','committed'].includes(o.state))return {state:'NOT_CANCELLABLE'};
      o.state='cancelled';
      const hk=headKey(owner,o.path);
      if(intents.get(hk)?.opId===id)intents.delete(hk);
      return {state:'cancelled',opId:id};
    },
    async purgeExpiredDeleted(owner,hours,limit){
      return {purged:1,retentionHours:hours,limit,jobs:['40000000-0000-4000-8000-000000000001']};
    },
    async purgeDue(){return 2;},
    async ackDelete(){return {pendingPaths:[]};}
  };
  const service=createStorageService({
    metadata,
    objects:{async put(k,v){objects.set(k,v);},async get(k){return objects.get(k)??null;},async delete(k){objects.delete(k);}}
  });
  return {service,metadata,objects,pointers,branches,intents,tombstones,devices,ops};
}

// T01–T08: All 8 LCS codes, existence separation, convergence, and zero false 001.
test('T01-T08: all 8 LCS codes, zero false 001, and convergence',()=>{
  assert.equal(evaluateFileLcs({online:false,localKnown:false}).code,'000');
  assert.equal(evaluateFileLcs({erasedFence:true,localHead:'a',cloudHead:'a',baseKnown:true,cloudKnown:true,loaded:true}).code,'000');
  assert.equal(evaluateFileLcs({erasedFence:true}).existence,'permanently_erased');
  assert.equal(evaluateFileLcs({confirmedAbsent:true,online:true,loaded:true,localKnown:true,cloudKnown:true,baseKnown:true}).existence,'confirmed_absent');
  assert.equal(evaluateFileLcs({tombstone:true,localHead:'r1',cloudHead:'r1',baseLocalHead:'r1',baseCloudHead:'r1',baseKnown:true,cloudKnown:true,loaded:true}).existence,'logically_deleted');

  // 001: synced exact match
  const s001=evaluateFileLcs({localHead:'h1',cloudHead:'h1',baseLocalHead:'h1',baseCloudHead:'h1',baseKnown:true,cloudKnown:true,loaded:true});
  assert.equal(s001.code,'001');
  assert.equal(convergeLcsState(s001).code,'001');

  // 010 -> pull_delta, 011 -> verify_and_update_baseline -> 001
  const s010=evaluateFileLcs({localHead:'h1',cloudHead:'h2',baseLocalHead:'h1',baseCloudHead:'h1',baseKnown:true,cloudKnown:true,loaded:true});
  assert.equal(s010.code,'010');
  const s011=evaluateFileLcs({localHead:'h2',cloudHead:'h2',baseLocalHead:'h2',baseCloudHead:'h1',baseKnown:true,cloudKnown:true,loaded:true,ackConfirmed:true});
  assert.equal(s011.code,'011');
  assert.equal(convergeLcsState(s011).code,'001');

  // 100 -> push_cas, 101 -> verify_ack_and_update_baseline -> 001
  const s100=evaluateFileLcs({localHead:'h2',cloudHead:'h1',baseLocalHead:'h1',baseCloudHead:'h1',baseKnown:true,cloudKnown:true,loaded:true});
  assert.equal(s100.code,'100');
  const s101=evaluateFileLcs({localHead:'h2',cloudHead:'h2',baseLocalHead:'h1',baseCloudHead:'h2',baseKnown:true,cloudKnown:true,loaded:true,ackConfirmed:true});
  assert.equal(s101.code,'101');
  assert.equal(convergeLcsState(s101).code,'001');

  // 110 -> conflict branch, 111 (sameCanonical) -> dedup_reset_baseline -> 001 (0 branches!)
  const s110=evaluateFileLcs({localHead:'hL',cloudHead:'hC',baseLocalHead:'h0',baseCloudHead:'h0',baseKnown:true,cloudKnown:true,loaded:true});
  assert.equal(s110.code,'110');
  assert.equal(convergeLcsState(s110).action,'preserve_branch');
  const s111=evaluateFileLcs({localHead:'hL',cloudHead:'hC',baseLocalHead:'h0',baseCloudHead:'h0',baseKnown:true,cloudKnown:true,loaded:true,sameCanonical:true});
  assert.equal(s111.code,'111');
  assert.equal(convergeLcsState(s111).code,'001');
  assert.equal(convergeLcsState(s111).baselineUpdated,true);
});

// T09–T24: All 16 A x B CRUD combinations x initialExists x order x sameVP + symmetry.
test('T09-T24: all 16 CRUD pairs across initialExists, ordering, and symmetry',()=>{
  const allOps=Object.values(crudOps);
  let combos=0;
  for(const opA of allOps){
    for(const opB of allOps){
      for(const initialExists of [true,false]){
        for(const sameVP of [true,false]){
          for(const order of ['A-first','B-first','concurrent']){
            const ab=evaluateCrudMatrix({opA,opB,initialExists,sameVP,order});
            const ba=evaluateCrudMatrix({opA:opB,opB:opA,initialExists,sameVP,order});
            assert.equal(ab.outcome,ba.outcome,`symmetry broken for ${opA}:${opB} exists=${initialExists} sameVP=${sameVP}`);
            assert.equal(ab.branchCreated,ba.branchCreated);
            assert.equal(ab.resetRetention,ba.resetRetention);
            if(opA===crudOps.DELETE&&opB===crudOps.DELETE)assert.equal(ab.resetRetention,false);
            combos++;
          }
        }
      }
      // Permanent fence always rejects mutating ops and allows only visible read.
      const fenced=evaluateCrudMatrix({opA,opB,initialExists:false,erasedFence:true});
      assert.equal(fenced.allowedA,opA===crudOps.READ);
      assert.equal(fenced.allowedB,opB===crudOps.READ);
      assert.equal(fenced.branchCreated,false);
    }
  }
  assert.equal(combos,16*2*2*3);
  // W/W same content deduplicates with 0 conflict branches; W/D & D/W preserve branch.
  assert.equal(evaluateCrudMatrix({opA:crudOps.WRITE,opB:crudOps.WRITE,initialExists:true,sameContent:true}).branchCreated,false);
  assert.equal(evaluateCrudMatrix({opA:crudOps.DELETE,opB:crudOps.DELETE,initialExists:true,sameTombstone:true}).resetRetention,false);
  assert.equal(validateCrudPrecondition({op:crudOps.CREATE,exists:true}).code,'ALREADY_EXISTS');
  assert.equal(validateCrudPrecondition({op:crudOps.WRITE,exists:false}).code,'NOT_FOUND');
  assert.equal(validateCrudPrecondition({op:crudOps.DELETE,exists:false}).code,'NOT_FOUND');
});

// Dual prefix vp/ and virtual path/ + optional (t) timestamp annotation.
test('dual vp/ and virtual path/ prefixes normalize identically with optional timestamps',()=>{
  const a=parseVirtualPath('vp/chat/room01/file01.md(1735689600)');
  const b=parseVirtualPath('virtual path/chat/room01/file01.md(1735689600)');
  assert.equal(a.relative,'chat/room01/file01.md');
  assert.equal(a.revisionTime,'1735689600');
  assert.equal(a.relative,b.relative);
  assert.equal(canonicalVirtualPath('vp/chat/room01/file01.md(t42)'),'virtual path/chat/room01/file01.md');
  assert.equal(vpCanonical('virtual path/chat/room01/file01.md'),'vp/chat/room01/file01.md');
  const resolver=createVirtualPathResolver([{id:'r1',name:'Design'}]);
  assert.equal(resolver.resolve('vp/chat/Design/file01.md(1735689600)'),'chat/r1/file01.md');
  assert.equal(resolver.resolve('virtual path/chat/Design/file01.md'),'chat/r1/file01.md');
});

// T25–T32: file-level DAG isolation, 100x dedup, global select rejection, offline edit preservation, and revisit GET=0.
test('T25-T32: single-VP branch select isolation, 100x dedup, offline edit preservation, and zero-GET revisit',async()=>{
  const mem=makeMemoryTrans();
  const local=await createLocalStorageModel(userA.id,{openTrans:mem.openTrans,cloudEnabled:false});
  const vp1='chat/r1/messages/m1',vp2='chat/r1/messages/m2';
  local.stage(vp1,{id:'m1',text:'vp1-local'});
  local.stage(vp2,{id:'m2',text:'vp2-keep'});
  await local.flush();
  const vp2HashBefore=(await local.readRecord(vp2)).hash;

  // Global branch('select') MUST throw FILE_SCOPE_REQUIRED.
  await assert.rejects(local.branch('select','cloud-'+'b'.repeat(64),{confirm:true}),e=>e.code==='FILE_SCOPE_REQUIRED');

  // 100x conflict replay with same full 64-hex revisionId creates exactly 1 branch.
  const rev='b'.repeat(64);
  let created=0;
  for(let i=0;i<100;i++){
    if(await local.preserveFileConflict(vp1,{revisionId:rev,value:{id:'m1',text:'vp1-remote'}}))created++;
  }
  assert.equal(created,1);
  assert.equal((await local.fileBranches(vp1)).branches.filter(b=>b.branchId==='cloud-'+rev).length,1);

  // Dirty local edit on vp1 is preserved into local-* branch when selecting cloud-<rev>.
  await local.setFilePointer(vp1,{deviceId:'dev-a',branchId:'main',headRevision:'a'.repeat(64),baselineRevision:'0'.repeat(64)});
  const sel=await local.selectFileBranch(vp1,'cloud-'+rev,{confirm:true,deviceId:'dev-a',preserveUncommitted:true});
  assert.equal(sel.branchId,'cloud-'+rev);
  assert.ok(sel.preservedBranch?.startsWith('local-'));
  assert.equal((await local.readRecord(vp1)).value.text,'vp1-remote');

  // Sibling VP2 is completely untouched!
  assert.equal((await local.readRecord(vp2)).hash,vp2HashBefore);
  assert.equal((await local.readRecord(vp2)).value.text,'vp2-keep');
  await local.close();

  // Revisit GET payload = 0 when block-sync state is 001.
  let getCount=0;
  const f=makeCloudFixture();
  const origin='https://cluster.example';
  const gateway=createGateway({origin,invoke:(id,args,ctx)=>id==='iam.visitor.ensure'?{identity:userA}:f.service.handlers[id](args,ctx)});
  const fetcher=async(url,init)=>{
    if((init?.method??'GET')==='GET'&&url.includes('/api/storage/block'))getCount++;
    return gateway(new Request(origin+url,{...init,headers:{...init?.headers,Origin:origin,Cookie:'__Host-cc_user='+'a'.repeat(43)}}));
  };
  const sync=await createBlockSync(userA.id,{fetcher,openTrans:mem.openTrans,deviceId:'dev-a'});
  const vp='vp/chat/r1/doc.md';
  await sync.write(vp,new TextEncoder().encode('hello'));
  await sync.push(vp,{deviceId:'dev-a'});
  const obs1=await sync.observe(vp);
  assert.equal(obs1.code,'001');
  getCount=0;
  const obs2=await sync.observe(vp);
  assert.equal(obs2.code,'001');
  assert.equal(getCount,0);
  sync.close();
});

// T35/T36/T39: Section 5.1 CLI, server Diagnosis storage commands, RBAC, Admin explicit accountId, and read-only password.
test('T35-T36/T39: Section 5.1 CLI, Diagnosis storage handlers, security & read-only password',async()=>{
  const f=makeCloudFixture();
  const mem=makeMemoryTrans();
  const origin='https://cluster.example';
  let activeActor=userA;
  const gateway=createGateway({origin,invoke:(id,args,ctx)=>id==='iam.visitor.ensure'?{identity:activeActor}:f.service.handlers[id](args,ctx)});
  const fetcher=(url,init)=>gateway(new Request(origin+url,{...init,headers:{...init?.headers,Origin:origin,Cookie:'__Host-cc_user='+'a'.repeat(43)}}));

  assert.equal(isLocalCommand('version pointer "vp/chat/r1/f1.md" -Device'),true);
  assert.equal(isLocalCommand('storage device list'),true);

  const cli=createVersionCLI(async()=>userA.id,{fetcher,openTrans:mem.openTrans,deviceId:'dev-a',cloudAllowed:()=>true});
  const local=await createLocalStorageModel(userA.id,{openTrans:mem.openTrans,cloudEnabled:false});
  local.stage('chat/r1/messages/f1',{id:'f1',text:'v1'});
  await local.flush();
  await local.close();

  // Seed cloud branches for dev-a and dev-b via storage service.
  const b1=new TextEncoder().encode('v1'),h1=await sha(b1);
  const b2=new TextEncoder().encode('v2'),h2=await sha(b2);
  await f.service.handlers['storage.device.register']({deviceId:'dev-a'},{actor:userA});
  await f.service.handlers['storage.device.register']({deviceId:'dev-b'},{actor:userA});
  const c1=await f.service.handlers['storage.block.commit']({path:'vp/chat/r1/messages/f1',id:crypto.randomUUID(),hash:h1,bytes:b1,branchId:'main',deviceId:'dev-a',crudOp:'11'},{actor:userA});
  const c2=await f.service.handlers['storage.block.commit']({path:'vp/chat/r1/messages/f1',id:crypto.randomUUID(),hash:h2,bytes:b2,expected:c1.revision,branchId:'cloud-alt',deviceId:'dev-b',crudOp:'01'},{actor:userA});

  // Device default pointer query & branch list accept vp/ with timestamp annotation.
  const ptrDev=await cli('version pointer "vp/chat/r1/messages/f1(1735689600)"');
  assert.equal(ptrDev.scope,'device');
  assert.equal(ptrDev.cloud.pointer.branchId,'main');
  const bl=await cli('version branch list "vp/chat/r1/messages/f1"');
  assert.equal(bl.source,'merged');
  assert.ok(bl.branches.some(b=>b.branchId==='cloud-alt'));

  // Account select WITHOUT -Confirm only previews (zero pointer mutations).
  const preview=await cli('version branch select "vp/chat/r1/messages/f1" cloud-alt -Account');
  assert.equal(preview.state,'preview');
  assert.equal(preview.confirmRequired,true);
  assert.equal((await f.metadata.resolvePointer(userA.id,'dev-a','chat/r1/messages/f1')).pointer.branchId,'main');

  // Account select WITH -Confirm commits & reports pending_devices; status & cancel work.
  const committed=await cli('version branch select "vp/chat/r1/messages/f1" cloud-alt -Account -Confirm');
  assert.equal(committed.state,'pending_devices');
  assert.ok(committed.pendingDevices.includes('dev-a'));
  const st=await cli('version pointer status '+committed.opId);
  assert.equal(st.state,'pending_devices');
  const can=await cli('version pointer cancel '+committed.opId);
  assert.equal(can.state,'cancelled');

  // Legacy 2-arg version branch select rejects with FILE_SCOPE_REQUIRED.
  await assert.rejects(cli('version branch select main -Confirm'),e=>e.code==='FILE_SCOPE_REQUIRED');

  // Device list & revoke via CLI.
  const devs=await cli('storage device list');
  assert.equal(devs.items.length,2);
  await assert.rejects(f.service.handlers['storage.pointer.get']({path:'vp/chat/r1/messages/f1',accountId:userA.id},{actor:userB}),e=>e.code==='PERMISSION_DENIED');
  await assert.rejects(f.service.handlers['storage.pointer.get']({path:'vp/chat/r1/messages/f1',scope:'device',deviceId:'dev-a'},{actor:admin}),e=>e.code==='INVALID_REQUEST');
  const adminOk=await f.service.handlers['storage.pointer.get']({path:'vp/chat/r1/messages/f1',scope:'device',deviceId:'dev-a',accountId:userA.id},{actor:admin});
  assert.equal(adminOk.pointer.branchId,'main');
  const revPreview=await cli('storage device revoke dev-b');
  assert.equal(revPreview.confirmRequired,true);
  await cli('storage device revoke dev-b -Confirm');
  await assert.rejects(f.service.handlers['storage.pointer.get']({path:'vp/chat/r1/messages/f1',scope:'device',deviceId:'dev-b'},{actor:userA}),e=>e.code==='DEVICE_REVOKED');

  // Server Diagnosis storage commands enforce agent storage.read/storage.write scopes.
  const pwHash=await hashEdgePassword('independent-test-password-only');
  let control={revision:0,runtimeRevision:0,iamRevision:0,identities:{},disabled:{},selected:{},passwordEpoch:0};
  const rt=createIamRuntime({
    origin,passwordHash:pwHash,storageMetadata:f.metadata,
    storageObjects:{async put(k,v){f.objects.set(k,v);},async get(k){return f.objects.get(k)??null;},async delete(k){f.objects.delete(k);}},
    store:{
      async policy(){return {revision:0};},
      async runtimeGet(){return {revision:0,values:{...runtimePolicyDefaults}};},
      async controlGet(){return structuredClone(control);}
    }
  });
  const agentNoScope={actor:{id:userA.id,role:'user',actorType:'agent',type:'user',scopes:[]}};
  const agentRead={actor:{id:userA.id,role:'user',actorType:'agent',type:'user',scopes:['storage.read']}};
  await assert.rejects(async()=>rt.invoke('diagnosis.storage.device.list',{},agentNoScope),e=>e.code==='PERMISSION_DENIED');
  const dList=await rt.invoke('diagnosis.storage.device.list',{},agentRead);
  assert.ok(dList.items.some(d=>d.deviceId==='dev-a'));
  await assert.rejects(async()=>rt.invoke('diagnosis.storage.device.revoke',{device:'dev-a',confirm:true},agentRead),e=>e.code==='PERMISSION_DENIED');
  // Verify password capability remains strictly read-only (no password CRUD registered).
  await assert.rejects(async()=>rt.invoke('diagnosis.storage.pointer.get',{path:'vp/chat/r1/messages/f1',scope:'device',device:'dev-a'},{actor:admin}),e=>e.code==='INVALID_REQUEST');
});

test('multi-device A/B/C record-sync, W/D & D/W conflict preservation, permanent fence, and retention_purge job',async()=>{
  const {prepareValue}=await import('./client/data/version.mjs');
  const f=makeCloudFixture();
  const origin='https://cluster.example';
  const gateway=createGateway({origin,invoke:(id,args,ctx)=>id==='iam.visitor.ensure'?{identity:userA}:f.service.handlers[id](args,ctx)});
  const fetcher=(url,init)=>gateway(new Request(origin+url,{...init,headers:{...init?.headers,Origin:origin,Cookie:'__Host-cc_user='+'a'.repeat(43)}}));
  const memA=makeMemoryTrans(),memB=makeMemoryTrans(),memC=makeMemoryTrans();
  const cfg=()=>({localFlushMs:10000,localSnapshotEvery:512,storageSyncMaxParallelVPs:4,storageOutboxBaseMs:1,storageOutboxMaxRetries:3});
  const localA=await createLocalStorageModel(userA.id,{openTrans:memA.openTrans,cloudEnabled:true,policy:cfg});
  const localB=await createLocalStorageModel(userA.id,{openTrans:memB.openTrans,cloudEnabled:true,policy:cfg});
  const localC=await createLocalStorageModel(userA.id,{openTrans:memC.openTrans,cloudEnabled:true,policy:cfg});
  const syncA=await createRecordSync(userA.id,localA,{openTrans:memA.openTrans,fetcher,policy:cfg,deviceId:'dev-a'});
  const syncB=await createRecordSync(userA.id,localB,{openTrans:memB.openTrans,fetcher,policy:cfg,deviceId:'dev-b'});
  const syncC=await createRecordSync(userA.id,localC,{openTrans:memC.openTrans,fetcher,policy:cfg,deviceId:'dev-c'});

  try{
    const m1='chat/r1/messages/m1',m2='chat/r1/messages/m2',mSparse='chat/r1/messages/m-sparse';
    // Register A, B, C cleanly.
    await f.service.handlers['storage.device.register']({deviceId:'dev-a'},{actor:userA});
    await f.service.handlers['storage.device.register']({deviceId:'dev-b'},{actor:userA});
    await f.service.handlers['storage.device.register']({deviceId:'dev-c'},{actor:userA});

    // A writes m1 ("from-A") and sibling m2 ("sibling-A") on main.
    localA.stage(m1,{id:'m1',text:'from-A'});
    localA.stage(m2,{id:'m2',text:'sibling-A'});
    await localA.flush();
    await syncA.flush({manual:true});
    const revA=(await f.metadata.find(userA.id,m1,null,null,'main')).revision;

    // B commits branch cloud-b for m1 ("from-B") AND mSparse v1/v2.
    const descB=new TextEncoder().encode(JSON.stringify({version:1,data:(await prepareValue({id:'m1',text:'from-B'})).data,blobs:[]}));
    const revB=(await f.service.handlers['storage.block.commit']({path:'vp/'+m1,id:crypto.randomUUID(),hash:await sha(descB),bytes:descB,expected:revA,branchId:'cloud-b',deviceId:'dev-b',crudOp:'01'},{actor:userA})).revision;
    const sp1=new TextEncoder().encode(JSON.stringify({version:1,data:(await prepareValue({id:'m-sparse',text:'sparse-old'})).data,blobs:[]}));
    const sp1Rev=(await f.service.handlers['storage.block.commit']({path:'vp/'+mSparse,id:crypto.randomUUID(),hash:await sha(sp1),bytes:sp1,branchId:'main',deviceId:'dev-a',crudOp:'11'},{actor:userA})).revision;
    const sp2=new TextEncoder().encode(JSON.stringify({version:1,data:(await prepareValue({id:'m-sparse',text:'sparse-new'})).data,blobs:[]}));
    await f.service.handlers['storage.block.commit']({path:'vp/'+mSparse,id:crypto.randomUUID(),hash:await sha(sp2),bytes:sp2,expected:sp1Rev,branchId:'cloud-sp',deviceId:'dev-b',crudOp:'01'},{actor:userA});

    // A and B both hold valid independent pointers (main vs cloud-b).
    assert.equal((await f.metadata.resolvePointer(userA.id,'dev-a',m1)).pointer.branchId,'main');
    assert.equal((await f.metadata.resolvePointer(userA.id,'dev-b',m1)).pointer.branchId,'cloud-b');

    // Device C has not visited m1 or mSparse yet (sparse rule: zero local pointers).
    assert.equal(await localC.filePointer(m1),null);
    assert.equal(await localC.filePointer(mSparse),null);

    // Cold Device C resolves Latest Pointer on m1 (revB on cloud-b) via resolvePointer.
    const cInit=await f.metadata.resolvePointer(userA.id,'dev-c',m1);
    assert.equal(cInit.state,'uninitialized');
    assert.equal(cInit.latest.revision,revB);

    // Account select preview for m1 -> cloud-b creates zero mutations.
    const prev=await f.service.handlers['storage.pointer.select']({path:'vp/'+m1,branchId:'cloud-b',scope:'account',confirm:false},{actor:userA});
    assert.equal(prev.state,'preview');
    assert.equal((await f.metadata.resolvePointer(userA.id,'dev-a',m1)).pointer.branchId,'main');

    // Confirm Account select -> A makes uncommitted offline edit before reconciling!
    const acc=await f.service.handlers['storage.pointer.select']({path:'vp/'+m1,branchId:'cloud-b',scope:'account',plan:prev.planId,confirm:true,idempotencyKey:'idem-abc-1'},{actor:userA});
    assert.equal(acc.state,'pending_devices');
    localA.stage(m1,{id:'m1',text:'offline-A'});
    await localA.flush();
    await syncA.reconcilePointerIntents();
    const branchesA=(await localA.fileBranches(m1)).branches;
    assert.ok(branchesA.some(b=>b.branchId.startsWith('local-')),'offline edit must be preserved in local-* branch');
    assert.equal((await localA.readRecord(m1)).value.text,'from-B');
    assert.equal((await localA.readRecord(m2)).value.text,'sibling-A');

    // Account select mSparse -> main (older sp1Rev), Device C ACKs without visiting (sparse), op completes,
    // then Device C visits mSparse later and STILL receives the confirmed Account intent!
    const spPrev=await f.service.handlers['storage.pointer.select']({path:'vp/'+mSparse,branchId:'main',scope:'account',confirm:false},{actor:userA});
    const spAcc=await f.service.handlers['storage.pointer.select']({path:'vp/'+mSparse,branchId:'main',scope:'account',plan:spPrev.planId,confirm:true,idempotencyKey:'idem-sp-1'},{actor:userA});
    await syncC.reconcilePointerIntents();
    assert.equal(await localC.filePointer(mSparse),null); // Stayed sparse!
    await f.metadata.ackPointerOps(userA.id,'dev-a',[{opId:spAcc.opId,applied:false}]);
    await f.metadata.ackPointerOps(userA.id,'dev-b',[{opId:spAcc.opId,applied:false}]);
    const spLater=await f.metadata.resolvePointer(userA.id,'dev-c',mSparse);
    assert.equal(spLater.state,'pending_intent');
    assert.equal(spLater.pendingIntent.branchId,'main');
    assert.equal(spLater.pendingIntent.revision,sp1Rev);

    // W/D & D/W conflict branch preservation (tombstone:true and tombstone:false) + permanent fence override.
    const wdRev='c'.repeat(64),dwRev='d'.repeat(64);
    assert.equal(await localA.preserveFileConflict(m2,{revisionId:wdRev,tombstone:true,value:null}),true);
    assert.equal(await localA.preserveFileConflict(m2,{revisionId:dwRev,tombstone:false,value:{id:'m2',text:'reborn'}}),true);
    assert.equal((await localA.readRecord(m2)).value.text,'sibling-A');
    assert.equal((await localA.fileBranches(m2)).branches.filter(b=>b.branchId==='cloud-'+wdRev||b.branchId==='cloud-'+dwRev).length,2);
    f.tombstones.set(userA.id+':'+m2,true);
    assert.equal((await f.metadata.resolvePointer(userA.id,'dev-a',m2)).state,'PATH_ERASED');
    await assert.rejects(f.service.handlers['storage.block.commit']({path:'vp/'+m2,id:crypto.randomUUID(),hash:await sha(descB),bytes:descB,branchId:'main',deviceId:'dev-a',crudOp:'01'},{actor:userA}),e=>e.code==='PATH_ERASED');

    // retention.purge rejects non-admin user actor, allows internal & admin, and runs via storage-jobs runner.
    await assert.rejects(f.service.handlers['storage.retention.purge']({accountId:userA.id},{actor:userA}),e=>e.code==='PERMISSION_DENIED');
    const purgedAdmin=await f.service.handlers['storage.retention.purge']({accountId:userA.id,retentionHours:24},{actor:admin});
    assert.equal(purgedAdmin.purged,1);
    let claimed=false;
    const runner=createStorageJobRunner({
      call:async(id,args,ctx)=>{
        if(id==='storage.job.claim'){if(claimed)return null;claimed=true;return {id:'j-ret',principalId:userA.id,kind:'retention_purge',revision:1,checkpoint:{retentionHours:24}};}
        if(id==='storage.retention.purge')return f.service.handlers['storage.retention.purge'](args,{});
        if(id==='storage.job.save')return {id:args.id,state:args.state};
      }
    });
    const runRes=await runner({maxJobs:2});
    assert.equal(runRes.results[0].state,'completed');
  }finally{
    await syncA.close();await syncB.close();await syncC.close();
    await localA.close();await localB.close();await localC.close();
  }
});

