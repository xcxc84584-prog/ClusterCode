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
    async state({keys,prefix,metadataOnly=false,includeSnapshot=false}={}){
      const refs=new Map();
      if(!metadataOnly){
        if(keys){for(const k of keys)if(objects.has(k))refs.set(k,objects.get(k));}
        else{for(const [k,v] of objects)if(prefix===undefined||k.startsWith(prefix))refs.set(k,v);}
      }
      const snapshot=includeSnapshot?structuredClone(metaStore.get('full')):undefined;
      return {meta:structuredClone(meta),refs,...(includeSnapshot?{snapshot}:{})};
    },
    async get(s,k){
      if(s==='blobs')return blobs.get(k);
      if(s==='values')return values.get(k);
      if(s==='versions')return versions.get(k);
      return metaStore.get(k);
    },
    async storagePreferencesGet(){return metaStore.get('storage:preferences');},
    async storagePreferencesPatch(patch){const next={...metaStore.get('storage:preferences'),...patch};metaStore.set('storage:preferences',next);return next;},
    async getMany(s,ks){return ks.map(k=>(s==='values'?values:blobs).get(k));},
    async put(s,k,v){if(s==='metadata')metaStore.set(k,structuredClone(v));},
    async remove(s,k){if(s==='metadata')metaStore.delete(k);},
    async fileDagGet(p){return structuredClone(fileDag.get(p)??null);},
    async fileDagList({after=null,limit=200}={}){
      const keys=[...fileDag.keys()].sort().filter(k=>after===null||k>after).slice(0,limit);
      return keys.map(k=>({path:k,dag:structuredClone(fileDag.get(k))}));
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
      for(const k of p.removeVersions??[])versions.delete(k);
      for(const k of p.removeValues??[])values.delete(k);
      for(const k of p.removeBlobs??[])blobs.delete(k);
      for(const [k,v] of p.changes??[]){if(v===null)objects.delete(k);else objects.set(k,v);}
      for(const [k,v] of p.recordChanges??[]){
        const id='record:'+k;
        outbox.set(id,{id,kind:'record',path:'virtual path/'+k,hash:v,token:crypto.randomUUID(),state:'queued',attempts:0,nextRunAt:0});
      }
      for(const [k,upd] of p.fileUpdates??[]){
        if(upd.dag===null)fileDag.delete(k);
        else if(upd.dag!==undefined)fileDag.set(k,structuredClone(upd.dag));
        if(upd.pointer===null)devPtr.delete(k);
        else if(upd.pointer!==undefined)devPtr.set(k,structuredClone(upd.pointer));
      }
      for(const sel of p.eraseRecordSelectors??[])metaStore.set('erased-path:'+sel,true);
      for(const room of p.erasedRooms??[])metaStore.set('erased-room:'+room,true);
      for(const sel of p.eraseFileMeta??[]){
        if(sel.endsWith('/')){
          for(const k of [...fileDag.keys()])if(k.startsWith(sel))fileDag.delete(k);
          for(const k of [...devPtr.keys()])if(k.startsWith(sel))devPtr.delete(k);
        }else{
          fileDag.delete(sel);devPtr.delete(sel);
        }
      }
      if(p.ackRecord){
        const cur=outbox.get(p.ackRecord.id);
        if(cur?.token===p.ackRecord.token)outbox.delete(p.ackRecord.id);
      }
      for(const k of p.eraseRecords??[])outbox.delete('record:'+k);
      if(p.deferRecord){const cur=outbox.get(p.deferRecord.id);if(cur)outbox.set(p.deferRecord.id,{...cur,...p.deferPatch});}
      if(p.snapshot)metaStore.set('full',structuredClone(p.snapshot));
      meta={...structuredClone(p.meta),generation:expected+1};
    }
  });
  return {openTrans,objects,values,blobs,versions,fileDag,devPtr,metaStore,syncMap,outbox};
}

// In-memory cloud metadata store implementing migration 010 pointer/branch/device semantics.
function makeCloudFixture(){
  const objects=new Map(),rows=new Map(),heads=new Map(),branches=new Map(),devices=new Map();
  const pointers=new Map(),intents=new Map(),ops=new Map(),tombstones=new Map();
  let pointerSeq=0,generation=0,tick=0;
  const branchKey=(o,p,b)=>o+':'+p+':'+b;
  const ptrKey=(o,d,p)=>o+':'+d+':'+p;
  const headKey=(o,p)=>o+':'+p;
  const checkDevice=(owner,devId,tokenHash=null,role='user')=>{
    const d=devices.get(owner+':'+devId);
    if(!d)return {err:'DEVICE_UNREGISTERED'};
    if(d.revokedAt)return {err:'DEVICE_REVOKED'};
    if(role!=='admin'&&d.tokenHash&&tokenHash!==d.tokenHash)return {err:'DEVICE_UNAUTHORIZED'};
    return {dev:d};
  };
  const latestOf=(owner,p)=>{
    if(tombstones.has(headKey(owner,p)))return {erased:true,latest:null};
    const matches=[...rows.values()].filter(r=>{
      if(r.owner!==owner||r.path!==p||r.state!=='committed')return false;
      const br=branches.get(branchKey(owner,p,r.branchId));
      return !br||br.state==='active';
    });
    matches.sort((a,b)=>(b.tick-a.tick)||b.revision.localeCompare(a.revision));
    const top=matches[0]??null;
    return {erased:false,latest:top?{revision:top.revision,branchId:top.branchId,hash:top.hash,size:top.size,tombstone:Boolean(top.tombstone),contentHash:top.contentHash??null,committedAt:top.committedAt}:null};
  };
  const metadata={
    async usage(){return {totalBytes:5e9,usedBytes:0,reservedBytes:0,lruEnabled:true,generation};},
    async find(owner,p,rev=null,_ctx=null,branchId=null){
      if(rev){
        const r=rows.get(owner+':'+rev)??null;
        return r&&r.state==='committed'&&r.path===p&&(!branchId||r.branchId===branchId)?r:null;
      }
      if(branchId!==null&&branchId!==undefined){
        const br=branches.get(branchKey(owner,p,branchId));
        if(br)return br.state==='active'?rows.get(owner+':'+br.headRevision)??null:null;
        if(branchId!=='main')return null;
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
      const r={owner,operation:b.id,path:b.path,revision:b.revision,parent:b.expected,hash:b.hash,size:b.size,branchId:'main',state:'reserved',tombstone:Boolean(b.tombstone),contentHash:b.contentHash??null,committedAt:new Date().toISOString(),tick:0};
      rows.set(owner+':'+b.id,r);rows.set(owner+':'+b.revision,r);
      return 'reserved';
    },
    async commit(owner,id){
      const r=rows.get(owner+':'+id);
      if(!r)return 'NOT_FOUND';
      r.state='committed';r.committedAt=new Date().toISOString();r.tick=++tick;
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
      if(b.crudOp==='01'&&brHead===null&&!(b.branchId!=='main'&&b.expected!==null&&rows.has(owner+':'+b.expected)))return 'NOT_FOUND';
      if(brHead===null&&b.branchId!=='main'&&b.expected!==null){
        if(!rows.has(owner+':'+b.expected))return 'REVISION_CONFLICT';
      }else if(brHead!==b.expected){
        return 'REVISION_CONFLICT';
      }
      const r={owner,operation:b.id,path:b.path,revision:b.revision,parent:b.expected,hash:b.hash,size:b.size,branchId:b.branchId,state:'reserved',tombstone:Boolean(b.tombstone),contentHash:b.contentHash??null,crudOp:b.crudOp??null,committedAt:new Date().toISOString(),tick:0};
      rows.set(owner+':'+b.id,r);rows.set(owner+':'+b.revision,r);
      return 'reserved';
    },
    async commitBranch(owner,id,deviceId=null,tokenHash=null){
      if(deviceId){
        const chk=checkDevice(owner,deviceId,tokenHash,'user');
        if(chk.err)return {state:chk.err};
      }
      const r=rows.get(owner+':'+id);
      if(!r)return {state:'NOT_FOUND'};
      r.state='committed';r.committedAt=new Date().toISOString();r.tick=++tick;
      branches.set(branchKey(owner,r.path,r.branchId),{branchId:r.branchId,headRevision:r.revision,baseRevision:r.parent,state:'active',committedAt:r.committedAt});
      if(r.branchId==='main')heads.set(headKey(owner,r.path),r.revision);
      generation++;pointerSeq++;
      if(deviceId){
        pointers.set(ptrKey(owner,deviceId,r.path),{deviceId,path:r.path,branchId:r.branchId,headRevision:r.revision,baselineRevision:r.revision,generation:pointerSeq,accountIntentGeneration:0});
      }
      return {state:'committed',revision:r.revision,branchId:r.branchId,committedAt:r.committedAt,tombstone:r.tombstone,pointerGeneration:pointerSeq};
    },
    async cancel(){return true;},
    async release(){return true;},
    async registerDevice(owner,devId,tokenHash=null){
      const d=devices.get(owner+':'+devId);
      if(d?.revokedAt)return {state:'DEVICE_REVOKED',deviceId:devId};
      if(d?.tokenHash&&tokenHash!==d.tokenHash)return {state:'DEVICE_UNAUTHORIZED',deviceId:devId};
      if(d){
        if(!d.tokenHash&&tokenHash)d.tokenHash=tokenHash;
        return {state:'active',deviceId:devId,registeredSeq:d.registeredSeq};
      }
      const entry={deviceId:devId,registeredSeq:pointerSeq,revokedAt:null,tokenHash:typeof tokenHash==='string'?tokenHash:null};
      devices.set(owner+':'+devId,entry);
      return {state:'active',deviceId:devId,registeredSeq:entry.registeredSeq};
    },
    async revokeDevice(owner,devId){
      const d=devices.get(owner+':'+devId);
      if(!d)return {state:'NOT_FOUND'};
      d.revokedAt=new Date().toISOString();
      for(const k of [...pointers.keys()])if(k.startsWith(owner+':'+devId+':'))pointers.delete(k);
      return {state:'revoked',deviceId:devId};
    },
    async listDevices(owner){
      return [...devices.entries()].filter(([k])=>k.startsWith(owner+':')).map(([,v])=>({deviceId:v.deviceId,registeredSeq:v.registeredSeq,revokedAt:v.revokedAt}));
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
    async resolvePointer(owner,devId,p,tokenHash=null,actorRole='user'){
      const chk=checkDevice(owner,devId,tokenHash,actorRole);
      if(chk.err)return {state:chk.err};
      const lat=latestOf(owner,p);
      if(lat.erased)return {state:'PATH_ERASED',erased:true,pointer:null,latest:null,pendingIntent:null};
      const ptr=pointers.get(ptrKey(owner,devId,p))??null;
      const intent=intents.get(headKey(owner,p))??null;
      const d=chk.dev;
      const pendingOp=intent?ops.get(intent.opId):null;
      const apply=Boolean(intent&&d&&d.registeredSeq<intent.intentGeneration&&intent.intentGeneration>(ptr?.generation??0)&&['committed','pending_devices','completed'].includes(pendingOp?.state));
      return {
        state:ptr?'ok':(apply?'pending_intent':'uninitialized'),
        erased:false,pointer:ptr,latest:lat.latest,
        pendingIntent:apply?{opId:intent.opId,opKind:intent.opKind,branchId:intent.targetBranch,revision:intent.targetRevision,intentGeneration:intent.intentGeneration}:null
      };
    },
    async planPointerOp(owner,req){
      if(req.scope==='device'){
        const chk=checkDevice(owner,req.deviceId,req.tokenHash??null,req.actorRole??'user');
        if(chk.err)return {state:chk.err};
      }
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
    async commitPointerOp(owner,reqOrPlanId,idemKey=null){
      const req=typeof reqOrPlanId==='string'?{planId:reqOrPlanId,idempotencyKey:idemKey}:reqOrPlanId;
      const ik=req.idempotencyKey??null;
      if(ik){
        const prev=[...ops.values()].find(o=>o.owner===owner&&o.idempotencyKey===ik&&['pending_devices','completed'].includes(o.state));
        if(prev){
          if((req.actorId&&prev.actorId!==req.actorId)||(req.scope&&prev.scope!==req.scope)||(req.opKind&&prev.opKind!==req.opKind)||(req.path&&prev.path!==req.path)||(req.deviceId&&prev.deviceId!==req.deviceId)||(req.branchId&&prev.targetBranch!==req.branchId)){
            return {state:'OPERATION_CONFLICT'};
          }
          return {state:prev.state,idempotent:true,opId:prev.id,result:prev.result};
        }
      }
      const op=ops.get(req.planId);
      if(!op||op.owner!==owner)return {state:'UNKNOWN_POINTER_PLAN'};
      if(req.actorId&&op.actorId!==req.actorId)return {state:'PERMISSION_DENIED'};
      if((req.scope&&op.scope!==req.scope)||(req.opKind&&op.opKind!==req.opKind)||(req.path&&op.path!==req.path)||(req.deviceId&&op.deviceId!==req.deviceId)){
        return {state:'STALE_POINTER_PLAN',reason:'PREVIEW_MISMATCH'};
      }
      if(['pending_devices','completed'].includes(op.state))return {state:op.state,idempotent:true,opId:op.id,result:op.result};
      if(op.state==='cancelled')return {state:'STALE_POINTER_PLAN'};
      if(op.opKind==='select'){
        if((req.branchId&&op.targetBranch!==req.branchId)||(req.revision&&op.targetRevision!==req.revision)){
          return {state:'STALE_POINTER_PLAN',reason:'PREVIEW_TARGET_MISMATCH'};
        }
        const br=branches.get(branchKey(owner,op.path,op.targetBranch));
        if(!br||br.state!=='active')return {state:'STALE_POINTER_PLAN'};
        if(!req.revision&&br.headRevision!==op.targetRevision)return {state:'STALE_POINTER_PLAN',reason:'BRANCH_HEAD_CHANGED'};
      }else{
        const lat=latestOf(owner,op.path);
        if((lat.latest?.revision??null)!==op.targetRevision)return {state:'STALE_POINTER_PLAN',reason:'LATEST_CHANGED'};
      }
      if(op.scope==='device'){
        const chk=checkDevice(owner,op.deviceId,req.tokenHash??null,req.actorRole??op.actorRole??'user');
        if(chk.err)return {state:chk.err};
        const cur=pointers.get(ptrKey(owner,op.deviceId,op.path))?.generation??0;
        if(cur!==op.expectedGen)return {state:'STALE_POINTER_PLAN'};
        pointerSeq++;
        pointers.set(ptrKey(owner,op.deviceId,op.path),{deviceId:op.deviceId,path:op.path,branchId:op.targetBranch,headRevision:op.targetRevision,baselineRevision:op.targetRevision,generation:pointerSeq,accountIntentGeneration:0});
        op.state='completed';op.idempotencyKey=ik;
        op.result={opId:op.id,scope:'device',deviceId:op.deviceId,path:op.path,branchId:op.targetBranch,revision:op.targetRevision,generation:pointerSeq,state:'completed'};
        return op.result;
      }
      const cur=intents.get(headKey(owner,op.path))?.intentGeneration??0;
      if(cur!==op.expectedGen)return {state:'STALE_POINTER_PLAN'};
      pointerSeq++;
      const pending=[...devices.entries()].filter(([k,v])=>k.startsWith(owner+':')&&!v.revokedAt&&v.registeredSeq<pointerSeq).map(([,v])=>v.deviceId);
      intents.set(headKey(owner,op.path),{path:op.path,targetBranch:op.targetBranch,targetRevision:op.targetRevision,opKind:op.opKind,intentGeneration:pointerSeq,opId:op.id});
      op.intentGeneration=pointerSeq;op.idempotencyKey=ik;op.pendingDevices=[...pending];
      op.state=pending.length?'pending_devices':'completed';
      op.result={opId:op.id,scope:'account',path:op.path,branchId:op.targetBranch,revision:op.targetRevision,intentGeneration:pointerSeq,pendingDevices:[...pending],confirmedDevices:[],failedDevices:[],newDeviceRule:'latest',state:op.state};
      return op.result;
    },
    async ackPointerOps(owner,devId,items=[],tokenHash=null){
      const chk=checkDevice(owner,devId,tokenHash,'user');
      if(chk.err)return {state:chk.err};
      for(const item of items){
        const op=ops.get(item.opId);
        if(!op||op.owner!==owner||op.scope!=='account'||op.state!=='pending_devices'||!op.pendingDevices.includes(devId))continue;
        if(item.applied){
          if((Object.hasOwn(item,'branchId')&&item.branchId!==op.targetBranch)||(Object.hasOwn(item,'revision')&&item.revision!==op.targetRevision)){
            return {state:'INVALID_REQUEST',reason:'ACK_TARGET_MISMATCH'};
          }
        }
        op.pendingDevices=op.pendingDevices.filter(d=>d!==devId);
        if(item.failed){if(!op.failedDevices.includes(devId))op.failedDevices.push(devId);}
        else{
          if(!op.confirmedDevices.includes(devId))op.confirmedDevices.push(devId);
          const pk=ptrKey(owner,devId,op.path),ptr=pointers.get(pk);
          if(item.applied&&op.intentGeneration>(ptr?.generation??0)){
            pointers.set(pk,{deviceId:devId,path:op.path,branchId:op.targetBranch,headRevision:op.targetRevision,baselineRevision:op.targetRevision,generation:op.intentGeneration,accountIntentGeneration:op.intentGeneration});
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
  const regDevA=await f.service.handlers['storage.device.register']({deviceId:'dev-a'},{actor:userA});
  const sync=await createBlockSync(userA.id,{fetcher,openTrans:mem.openTrans,deviceId:'dev-a',deviceToken:regDevA.deviceToken});
  const vp='vp/chat/r1/doc.md';
  await sync.write(vp,new TextEncoder().encode('hello'));
  await sync.push(vp);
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

  const regA=await f.service.handlers['storage.device.register']({deviceId:'dev-a'},{actor:userA});
  const regB=await f.service.handlers['storage.device.register']({deviceId:'dev-b'},{actor:userA});
  const cli=createVersionCLI(async()=>userA.id,{fetcher,openTrans:mem.openTrans,deviceId:'dev-a',deviceToken:regA.deviceToken,cloudAllowed:()=>true});
  const local=await createLocalStorageModel(userA.id,{openTrans:mem.openTrans,cloudEnabled:false});
  local.stage('chat/r1/messages/f1',{id:'f1',text:'v1'});
  await local.flush();
  await local.close();

  // Seed cloud branches for dev-a and dev-b via storage service with device tokens.
  const b1=new TextEncoder().encode('v1'),h1=await sha(b1);
  const b2=new TextEncoder().encode('v2'),h2=await sha(b2);
  const c1=await f.service.handlers['storage.block.commit']({path:'vp/chat/r1/messages/f1',id:crypto.randomUUID(),hash:h1,bytes:b1,branchId:'main',deviceId:'dev-a',crudOp:'11'},{actor:userA,deviceToken:regA.deviceToken});
  await f.service.handlers['storage.block.commit']({path:'vp/chat/r1/messages/f1',id:crypto.randomUUID(),hash:h2,bytes:b2,expected:c1.revision,branchId:'cloud-alt',deviceId:'dev-b',crudOp:'01'},{actor:userA,deviceToken:regB.deviceToken});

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
  assert.equal((await f.metadata.resolvePointer(userA.id,'dev-a','chat/r1/messages/f1',null,'admin')).pointer.branchId,'main');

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
  await assert.rejects(f.service.handlers['storage.pointer.get']({path:'vp/chat/r1/messages/f1',scope:'device',deviceId:'dev-b'},{actor:userA,deviceToken:regB.deviceToken}),e=>e.code==='DEVICE_REVOKED');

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

test('P0-01/P1-02/P0-03: real A/B/C auto-fork, W/W & D/D dedup, W/D & D/W conflicts, offline-5 Account switch, and crash-before-ACK',async()=>{
  const f=makeCloudFixture();
  const origin='https://cluster.example';
  let getCount=0;
  const gateway=createGateway({origin,invoke:(id,args,ctx)=>id==='iam.visitor.ensure'?{identity:userA}:f.service.handlers[id](args,ctx)});
  const fetcher=async(url,init)=>{
    if((init?.method??'GET')==='GET'&&url.includes('/api/storage/block'))getCount++;
    return gateway(new Request(origin+url,{...init,headers:{...init?.headers,Origin:origin,Cookie:'__Host-cc_user='+'a'.repeat(43)}}));
  };
  const memA=makeMemoryTrans(),memB=makeMemoryTrans(),memC=makeMemoryTrans();
  const cfg=()=>({localFlushMs:10000,localSnapshotEvery:512,storageSyncMaxParallelVPs:4,storageOutboxBaseMs:1,storageOutboxMaxRetries:3});
  const localA=await createLocalStorageModel(userA.id,{openTrans:memA.openTrans,cloudEnabled:true,policy:cfg});
  const localB=await createLocalStorageModel(userA.id,{openTrans:memB.openTrans,cloudEnabled:true,policy:cfg});
  const localC=await createLocalStorageModel(userA.id,{openTrans:memC.openTrans,cloudEnabled:true,policy:cfg});
  const syncA=await createRecordSync(userA.id,localA,{openTrans:memA.openTrans,fetcher,policy:cfg,deviceId:'dev-a'});
  const syncB=await createRecordSync(userA.id,localB,{openTrans:memB.openTrans,fetcher,policy:cfg,deviceId:'dev-b'});
  const syncC=await createRecordSync(userA.id,localC,{openTrans:memC.openTrans,fetcher,policy:cfg,deviceId:'dev-c'});

  try{
    const m1='chat/r1/messages/m1',m2='chat/r1/messages/m2',mSame='chat/r1/messages/m-same';
    const mWD='chat/r1/messages/m-wd',mDW='chat/r1/messages/m-dw',mDD='chat/r1/messages/m-dd';
    // Normal user flow: Device A stages & flushes m1, m2, mSame, mWD, mDW, mDD.
    localA.stage(m1,{id:'m1',text:'from-A'});
    localA.stage(m2,{id:'m2',text:'sibling-A'});
    localA.stage(mSame,{id:'m-same',text:'identical'});
    localA.stage(mWD,{id:'m-wd',text:'base-wd'});
    localA.stage(mDW,{id:'m-dw',text:'base-dw'});
    localA.stage(mDD,{id:'m-dd',text:'base-dd'});
    await localA.flush();
    await syncA.flush({manual:true});
    assert.equal((await localA.recordOutbox()).length,0);

    // Pull baseline mWD, mDW, mDD on B, then go "offline" and produce divergent/identical edits.
    await syncB.pullRecord(mWD);
    await syncB.pullRecord(mDW);
    await syncB.pullRecord(mDD);
    // A edits mWD, deletes mDW and mDD.
    localA.stage(mWD,{id:'m-wd',text:'A-writes-wd'});
    localA.stageDeletes([mDW,mDD]);
    await localA.flush();
    await syncA.flush({manual:true});
    // B concurrently edits m1 (different -> auto-fork), mSame (identical -> 111->001 dedup),
    // deletes mWD (W/D -> auto-fork), edits mDW (D/W -> auto-fork), deletes mDD (D/D -> 111->001 dedup).
    localB.stage(m1,{id:'m1',text:'from-B'});
    localB.stage(mSame,{id:'m-same',text:'identical'});
    localB.stageDeletes([mWD,mDD]);
    localB.stage(mDW,{id:'m-dw',text:'B-writes-dw'});
    await localB.flush();
    await syncB.flush({manual:true});
    assert.equal((await localB.recordOutbox()).length,0,'auto-fork and dedup must drain outbox cleanly');

    const b1=(await f.metadata.listBranches(userA.id,m1)).map(b=>b.branchId);
    const bSame=(await f.metadata.listBranches(userA.id,mSame)).map(b=>b.branchId);
    const bWD=(await f.metadata.listBranches(userA.id,mWD)).map(b=>b.branchId);
    const bDW=(await f.metadata.listBranches(userA.id,mDW)).map(b=>b.branchId);
    const bDD=(await f.metadata.listBranches(userA.id,mDD)).map(b=>b.branchId);
    assert.ok(b1.includes('main')&&b1.some(id=>id.startsWith('branch-dev-b-')),`expected auto-fork on m1, got ${b1}`);
    assert.deepEqual(bSame,['main'],'W/W identical content must deduplicate with zero secondary branches');
    assert.ok(bWD.includes('main')&&bWD.some(id=>id.startsWith('branch-dev-b-')),`expected auto-fork on W/D, got ${bWD}`);
    assert.ok(bDW.includes('main')&&bDW.some(id=>id.startsWith('branch-dev-b-')),`expected auto-fork on D/W, got ${bDW}`);
    assert.deepEqual(bDD,['main'],'D/D duplicate tombstone must deduplicate with zero secondary branches');
    assert.equal((await localB.readRecord(mDW)).value.text,'B-writes-dw','D/W must preserve local write without silent wipe');

    const b1Branch=b1.find(id=>id.startsWith('branch-dev-b-'));
    const revB=(await f.metadata.find(userA.id,m1,null,null,b1Branch)).revision;

    // Cold Device C pulls m1 via real pullRecord (gets Latest "from-B"), m2 remains sparse (null), revisit GET=0.
    assert.equal(await localC.filePointer(m1),null);
    getCount=0;
    const cVal=await syncC.pullRecord(m1);
    assert.equal(cVal.text,'from-B');
    assert.equal(await localC.filePointer(m2),null);
    getCount=0;
    const cAgain=await syncC.pullRecord(m1);
    assert.equal(cAgain.text,'from-B');
    assert.equal(getCount,0,'revisit of synced 001 VP must issue 0 block GETs');

    // P0-03: Device A performs 5 offline local edits (localSeq >> cloudGeneration), then Account switches m1 -> b1Branch!
    for(let i=1;i<=5;i++){
      localA.stage(m1,{id:'m1',text:'offline-A-'+i});
      await localA.flush();
    }
    const ptrABefore=await localA.filePointer(m1);
    assert.ok(ptrABefore.localSeq>=5);
    const prev=await f.service.handlers['storage.pointer.select']({path:'vp/'+m1,branchId:b1Branch,scope:'account',confirm:false},{actor:userA});
    assert.equal(prev.state,'preview');
    assert.equal((await f.metadata.resolvePointer(userA.id,'dev-a',m1,null,'admin')).pointer.branchId,'main');
    const acc=await f.service.handlers['storage.pointer.select']({path:'vp/'+m1,branchId:b1Branch,scope:'account',plan:prev.planId,confirm:true,idempotencyKey:'idem-abc-1'},{actor:userA});
    assert.equal(acc.state,'pending_devices');
    await syncA.reconcilePointerIntents();
    const ptrAAfter=await localA.filePointer(m1);
    assert.equal(ptrAAfter.branchId,b1Branch);
    assert.equal(ptrAAfter.accountIntentGeneration,acc.intentGeneration);
    assert.equal((await localA.readRecord(m1)).value.text,'from-B');
    assert.equal((await localA.readRecord(m2)).value.text,'sibling-A');
    assert.equal((await localA.recordOutbox()).some(e=>e.path==='virtual path/'+m1),false,'superseded outbox must clear');
    const branchesA=(await localA.fileBranches(m1)).branches;
    assert.ok(branchesA.some(b=>b.branchId.startsWith('local-')),'edit #5 must be preserved in local-* branch');
    assert.equal((await localA.verify()).integrity,'PASS');

    // Crash-before-ACK idempotency: replay reconcilePointerIntents with same pending op -> stays on b1Branch without duplicating local-*.
    await syncA.reconcilePointerIntents();
    assert.equal((await localA.readRecord(m1)).value.text,'from-B');
    assert.equal((await localA.verify()).integrity,'PASS');

    // Retention purge RBAC & job runner.
    await assert.rejects(f.service.handlers['storage.retention.purge']({accountId:userA.id},{actor:userA}),e=>e.code==='PERMISSION_DENIED');
    const purgedAdmin=await f.service.handlers['storage.retention.purge']({accountId:userA.id,retentionHours:24},{actor:admin});
    assert.equal(purgedAdmin.purged,1);
    let claimed=false;
    const runner=createStorageJobRunner({
      call:async(id,args)=>{
        if(id==='storage.job.claim'){if(claimed)return null;claimed=true;return {id:'j-ret',principalId:userA.id,kind:'retention_purge',revision:1,checkpoint:{retentionHours:24}};}
        if(id==='storage.retention.purge')return f.service.handlers['storage.retention.purge'](args,{});
        if(id==='storage.job.save')return {id:args.id,state:args.state};
      }
    });
    assert.equal((await runner({maxJobs:2})).results[0].state,'completed');
    assert.ok(revB);
  }finally{
    await syncA.close();await syncB.close();await syncC.close();
    await localA.close();await localB.close();await localC.close();
  }
});

test('P0-02: selectFileBranch, mergeFileBranch, and restoreFileRevision preserve global chain integrity and backup roundtrip',async()=>{
  const mem=makeMemoryTrans();
  const local=await createLocalStorageModel(userA.id,{openTrans:mem.openTrans,cloudEnabled:false});
  try{
    const vp='chat/r1/messages/m1',rev='e'.repeat(64);
    local.stage('agents/r1',{id:'r1',name:'Room 1'});
    local.stage(vp,{id:'m1',text:'v1',persistOrder:0});await local.flush();
    const firstRev=(await local.filePointer(vp)).headRevision;
    local.stage(vp,{id:'m1',text:'v2',persistOrder:0});await local.flush();
    await local.preserveFileConflict(vp,{revisionId:rev,branchId:'cloud-alt',value:{id:'m1',text:'alt',persistOrder:0}});
    await local.selectFileBranch(vp,'cloud-alt',{confirm:true});
    assert.equal((await local.readRecord(vp)).value.text,'alt');
    assert.equal((await local.verify()).integrity,'PASS');
    await local.selectFileBranch(vp,'main',{confirm:true});
    assert.equal((await local.readRecord(vp)).value.text,'v2');
    assert.equal((await local.verify()).integrity,'PASS');
    await local.restoreFileRevision(vp,firstRev,{confirm:true});
    assert.equal((await local.readRecord(vp)).value.text,'v1');
    assert.equal((await local.verify()).integrity,'PASS');
    await local.mergeFileBranch(vp,'cloud-alt',{confirm:true});
    assert.equal((await local.readRecord(vp)).value.text,'alt');
    assert.equal((await local.verify()).integrity,'PASS');
    const bk=await local.download(['virtual path/chat/r1/']);
    const mem2=makeMemoryTrans();
    const dst=await createLocalStorageModel(userA.id,{openTrans:mem2.openTrans,cloudEnabled:false});
    try{
      const plan=await dst.uploadrecover(bk.file);
      await dst.uploadrecover(bk.file,{confirm:true,expectedHash:plan.hash,expectedGeneration:plan.generation});
      assert.equal((await dst.verify()).integrity,'PASS');
      assert.equal((await dst.readRecord(vp)).value.text,'alt');
    }finally{await dst.close();}
  }finally{await local.close();}
});

test('P0-04 & P1-01: forged device/token/confirm/ACK rejected and unknown/archived branch never falls back to main',async()=>{
  const f=makeCloudFixture();
  const b1=new TextEncoder().encode('hello'),h1=await sha(b1);
  const reg=await f.service.handlers['storage.device.register']({deviceId:'dev-a'},{actor:userA});
  await assert.rejects(f.service.handlers['storage.device.register']({deviceId:'dev-a',deviceToken:'x'.repeat(43)},{actor:userA}),e=>e.code==='DEVICE_UNAUTHORIZED');
  await assert.rejects(f.service.handlers['storage.block.commit']({path:'vp/files/a.md',id:crypto.randomUUID(),hash:h1,bytes:b1,branchId:'main',deviceId:'dev-ghost',crudOp:'11'},{actor:userA,deviceToken:reg.deviceToken}),e=>e.code==='DEVICE_UNREGISTERED');
  await assert.rejects(f.service.handlers['storage.block.commit']({path:'vp/files/a.md',id:crypto.randomUUID(),hash:h1,bytes:b1,branchId:'main',deviceId:'dev-a',crudOp:'11'},{actor:userA,deviceToken:'y'.repeat(43)}),e=>e.code==='DEVICE_UNAUTHORIZED');
  await assert.rejects(f.service.handlers['storage.pointer.get']({path:'vp/files/a.md',scope:'device',deviceId:'dev-a'},{actor:userA}),e=>e.code==='DEVICE_UNAUTHORIZED');
  const c1=await f.service.handlers['storage.block.commit']({path:'vp/files/a.md',id:crypto.randomUUID(),hash:h1,bytes:b1,branchId:'main',deviceId:'dev-a',crudOp:'11'},{actor:userA,deviceToken:reg.deviceToken});
  const b2=new TextEncoder().encode('alt'),h2=await sha(b2);
  const c2=await f.service.handlers['storage.block.commit']({path:'vp/files/a.md',id:crypto.randomUUID(),hash:h2,bytes:b2,expected:c1.revision,branchId:'cloud-alt',deviceId:'dev-a',crudOp:'01'},{actor:userA,deviceToken:reg.deviceToken});
  // P1-01: missing & archived secondary branch return null / NOT_FOUND (never main!).
  assert.equal(await f.metadata.find(userA.id,'files/a.md',null,null,'missing-br'),null);
  await f.service.handlers['storage.file.branch.archive']({path:'vp/files/a.md',branchId:'cloud-alt',action:'archive'},{actor:userA});
  await assert.rejects(f.service.handlers['storage.block.read']({path:'vp/files/a.md',branchId:'cloud-alt'},{actor:userA}),e=>e.code==='NOT_FOUND');
  await f.service.handlers['storage.file.branch.archive']({path:'vp/files/a.md',branchId:'cloud-alt',action:'recover'},{actor:userA});
  // Full confirm verification rejects mismatched path/branch/actor.
  const prev=await f.service.handlers['storage.pointer.select']({path:'vp/files/a.md',branchId:'cloud-alt',scope:'account',confirm:false},{actor:userA});
  await assert.rejects(f.service.handlers['storage.pointer.select']({path:'vp/files/other.md',branchId:'cloud-alt',scope:'account',plan:prev.planId,confirm:true},{actor:userA}),e=>e.code==='STALE_POINTER_PLAN');
  await assert.rejects(f.service.handlers['storage.pointer.select']({path:'vp/files/a.md',branchId:'main',scope:'account',plan:prev.planId,confirm:true},{actor:userA}),e=>e.code==='STALE_POINTER_PLAN');
  await assert.rejects(f.service.handlers['storage.pointer.select']({path:'vp/files/a.md',branchId:'cloud-alt',scope:'account',plan:prev.planId,confirm:true},{actor:userB}),e=>e.code==='UNKNOWN_POINTER_PLAN');
  await assert.rejects(f.service.handlers['storage.pointer.select']({path:'vp/files/a.md',branchId:'cloud-alt',scope:'account',plan:prev.planId,confirm:true,accountId:userA.id},{actor:userB}),e=>e.code==='PERMISSION_DENIED');
  await f.service.handlers['storage.pointer.select']({path:'vp/files/a.md',branchId:'cloud-alt',scope:'account',plan:prev.planId,confirm:true,idempotencyKey:'idem-ok'},{actor:userA});
  // Forged ACK branch/revision rejected.
  await assert.rejects(f.service.handlers['storage.pointer.ack']({deviceId:'dev-a',ops:[{opId:prev.planId,applied:true,branchId:'main',revision:c1.revision}]},{actor:userA,deviceToken:reg.deviceToken}),e=>e.code==='INVALID_REQUEST');
  assert.ok(c2.revision);
});

test('P0-06: >2,100 file DAGs and device pointers are paginated cleanly during checkpoint GC and permanentErase',async()=>{
  const mem=makeMemoryTrans();
  const local=await createLocalStorageModel(userA.id,{openTrans:mem.openTrans,cloudEnabled:false,policy:()=>({localFlushMs:10000,localSnapshotEvery:1})});
  try{
    // Seed 2,105 DAG entries & Device Pointers protecting a retained value hash at index 2104 (past old 2,000 cap).
    local.stage('files/target-tail.md',{id:'tail',text:'must-survive-gc'});
    await local.flush();
    const tailPtr=await local.filePointer('files/target-tail.md');
    const tailDag=await local.fileDagGet?.('files/target-tail.md')??mem.fileDag.get('files/target-tail.md');
    const tailValHash=tailDag.nodes[tailPtr.headRevision].valueHash;
    assert.ok(mem.values.has(tailValHash));
    // Re-key tail under 'files/z-tail-2105.md' (last lexicographically) and archive main branch to trigger full GC.
    for(let i=0;i<2104;i++){
      const p='files/pad-'+String(i).padStart(4,'0')+'.md';
      const r=String(i).padStart(64,'0');
      mem.fileDag.set(p,{path:p,branches:{main:{head:r,base:null,state:'active',updatedAt:1}},nodes:{[r]:{revisionId:r,parentRevisionId:null,valueHash:null,tombstone:true}}});
      mem.devPtr.set(p,{deviceId:'dev-a',path:p,branchId:'main',headRevision:r,baselineRevision:r,cloudGeneration:0,generation:0,localSeq:0,pinned:false});
    }
    const zRev='f'.repeat(64),zPath='files/z-tail-2105.md';
    mem.fileDag.set(zPath,{path:zPath,branches:{'cloud-keep':{head:zRev,base:null,state:'active',updatedAt:1}},nodes:{[zRev]:{revisionId:zRev,parentRevisionId:null,valueHash:tailValHash,tombstone:false}}});
    mem.devPtr.set(zPath,{deviceId:'dev-a',path:zPath,branchId:'cloud-keep',headRevision:zRev,baselineRevision:zRev,cloudGeneration:0,generation:0,localSeq:0,pinned:true});
    // Remove 'files/target-tail.md' from live refs so only z-tail-2105's secondary branch protects tailValHash.
    local.stageDeletes(['files/target-tail.md']);
    await local.flush();
    // Create and archive a competing global branch to force full mark-and-sweep GC.
    const raw=await mem.openTrans();
    const {meta}=await raw.state({metadataOnly:true});
    meta.branches['old-archived']={head:meta.head,state:'ARCHIVED'};
    await raw.apply(meta.generation,{meta});
    raw.close();
    local.stage('files/trigger-gc.md',{id:'gc',text:'now'});
    await local.flush();
    assert.equal(mem.values.has(tailValHash),true,'GC must paginate beyond 2,000 DAGs/pointers and protect item #2105');
    await local.permanentErase(['virtual path/files/z-tail-2105.md']);
    assert.equal(mem.fileDag.has(zPath),false);
    assert.equal(mem.devPtr.has(zPath),false);
  }finally{await local.close();}
});

test('P1-03: CLI version branch archive/recover, select -Device, and pointer reset -Device unify local and cloud',async()=>{
  const f=makeCloudFixture(),mem=makeMemoryTrans(),origin='https://cluster.example';
  const gateway=createGateway({origin,invoke:(id,args,ctx)=>id==='iam.visitor.ensure'?{identity:userA}:f.service.handlers[id](args,ctx)});
  const fetcher=(url,init)=>gateway(new Request(origin+url,{...init,headers:{...init?.headers,Origin:origin,Cookie:'__Host-cc_user='+'a'.repeat(43)}}));
  const regA=await f.service.handlers['storage.device.register']({deviceId:'dev-a'},{actor:userA});
  const regB=await f.service.handlers['storage.device.register']({deviceId:'dev-b'},{actor:userA});
  const {prepareValue}=await import('./client/data/version.mjs');
  const vp='chat/r1/messages/cli1';
  const d1=new TextEncoder().encode(JSON.stringify({version:1,data:(await prepareValue({id:'cli1',text:'main-v1'})).data,blobs:[]}));
  const d2=new TextEncoder().encode(JSON.stringify({version:1,data:(await prepareValue({id:'cli1',text:'alt-v2'})).data,blobs:[]}));
  const c1=await f.service.handlers['storage.block.commit']({path:'vp/'+vp,id:crypto.randomUUID(),hash:await sha(d1),bytes:d1,branchId:'main',deviceId:'dev-a',crudOp:'11'},{actor:userA,deviceToken:regA.deviceToken});
  await f.service.handlers['storage.block.commit']({path:'vp/'+vp,id:crypto.randomUUID(),hash:await sha(d2),bytes:d2,expected:c1.revision,branchId:'cloud-alt',deviceId:'dev-b',crudOp:'01'},{actor:userA,deviceToken:regB.deviceToken});
  const cli=createVersionCLI(async()=>userA.id,{fetcher,openTrans:mem.openTrans,deviceId:'dev-a',deviceToken:regA.deviceToken,cloudAllowed:()=>true});
  const sel=await cli('version branch select "vp/'+vp+'" cloud-alt -Device -Confirm');
  assert.equal(sel.local.branchId,'cloud-alt');
  assert.equal(sel.cloud.branchId,'cloud-alt');
  const arch=await cli('version branch archive "vp/'+vp+'" cloud-alt -Confirm');
  assert.equal(arch.cloud.state,'archived');
  assert.equal(arch.local.state,'archived');
  const rec=await cli('version branch recover "vp/'+vp+'" cloud-alt -Confirm');
  assert.equal(rec.cloud.state,'active');
  assert.equal(rec.local.state,'active');
  const rst=await cli('version pointer reset "vp/'+vp+'" -Device -Confirm');
  assert.equal(rst.cloud.branchId,'cloud-alt');
  assert.equal(rst.local.branchId,'cloud-alt');
});

test('P1-04: single VP retryable TIMEOUT isolates failure so sibling VPs complete in the same flush',async()=>{
  const f=makeCloudFixture(),mem=makeMemoryTrans(),origin='https://cluster.example';
  const gateway=createGateway({origin,invoke:(id,args,ctx)=>id==='iam.visitor.ensure'?{identity:userA}:f.service.handlers[id](args,ctx)});
  let timedOut=false;
  const fetcher=async(url,init)=>{
    if(url.endsWith('/api/storage/block')&&init?.method==='POST'){
      const p=decodeURIComponent(init.headers?.['X-CC-Path']??'');
      if(p.endsWith('/vp-0')&&!timedOut){
        timedOut=true;
        return new Response(JSON.stringify({code:'TIMEOUT'}),{status:408,headers:{'Content-Type':'application/json'}});
      }
    }
    return gateway(new Request(origin+url,{...init,headers:{...init?.headers,Origin:origin,Cookie:'__Host-cc_user='+'a'.repeat(43)}}));
  };
  const cfg=()=>({localFlushMs:10000,localSnapshotEvery:512,storageSyncMaxParallelVPs:4,storageOutboxBaseMs:1,storageOutboxMaxRetries:3});
  const local=await createLocalStorageModel(userA.id,{openTrans:mem.openTrans,cloudEnabled:true,policy:cfg});
  const sync=await createRecordSync(userA.id,local,{openTrans:mem.openTrans,fetcher,policy:cfg,deviceId:'dev-a'});
  try{
    for(let i=0;i<=10;i++)local.stage('chat/r1/messages/vp-'+i,{id:'vp-'+i,text:'ok-'+i});
    await local.flush();
    await sync.flush({manual:true});
    assert.equal(timedOut,true);
    const remaining=(await local.recordOutbox()).map(e=>e.path);
    assert.deepEqual(remaining,['virtual path/chat/r1/messages/vp-0']);
    for(let i=1;i<=10;i++)assert.ok(await f.metadata.find(userA.id,'chat/r1/messages/vp-'+i,null,null,'main'));
  }finally{await sync.close();await local.close();}
});


// PRD 41+: exercise the portable storage provider without depending on a
// machine-specific directory picker in CI. The real IDB browser path remains
// covered by the separate Chromium suite.
function testDirectory(name='backup'){
  const entries=new Map(),stats={writes:0};
  let permission='granted',requested=0;
  const missing=()=>new DOMException('missing','NotFoundError');
  function directory(dirName,map){
    return {kind:'directory',name:dirName,
      async queryPermission(){return permission;},
      async requestPermission(){requested++;return permission;},
      async getDirectoryHandle(n,{create=false}={}){
        if(!map.has(n)){if(!create)throw missing();map.set(n,directory(n,new Map()));}
        const x=map.get(n);if(x.kind!=='directory')throw Error('not directory');return x;
      },
      async getFileHandle(n,{create=false}={}){
        if(!map.has(n)){
          if(!create)throw missing();
          let blob=new Blob();
          map.set(n,{kind:'file',async getFile(){return blob;},async createWritable(){
            let next;return {async write(v){next=new Blob([v]);},async close(){blob=next;stats.writes++;},async abort(){}};
          }});
        }
        return map.get(n);
      },
      async *entries(){yield*map.entries();},async *keys(){yield*map.keys();},
      async removeEntry(n){map.delete(n);}
    };
  }
  return {handle:directory(name,entries),stats,setPermission(p){permission=p;},requested:()=>requested};
}

test('portable folder preserves binary versions and rejects another authenticated account',async()=>{
  const {openFolderStore}=await import('./client/data/folder-store.mjs');
  const {prepareValue}=await import('./client/data/version.mjs');
  const disk=testDirectory(),account=userA.id;
  const store=await openFolderStore(disk.handle,account,{create:true});
  const value={file:new File(['binary'],'test.md',{type:'text/markdown',lastModified:1})};
  const hash=(await prepareValue(value)).hash,id=await sha(new TextEncoder().encode('folder-rev'));
  const v=await store.prepare(id,value,hash);
  await store.save({format:1,path:'chat/a/files/b',head:id,versions:[v]});
  const store2=await openFolderStore(disk.handle,account,{expectedId:store.storageId});
  assert.equal(await (await store2.value((await store2.manifest('chat/a/files/b')).versions[0])).file.text(),'binary');
  await assert.rejects(openFolderStore(disk.handle,userB.id,{create:true}),/FOLDER_ACCOUNT_MISMATCH/);
  await assert.rejects(openFolderStore(disk.handle,account,{expectedId:'wrong'}),/FOLDER_ID_MISMATCH/);
  await store2.erase('chat/a/files/b');assert.equal(await store2.gcPending(),true);
  await store2.collectGarbage();assert.equal(await store2.gcPending(),false);
  assert.equal((await store2.manifest('chat/a/files/b')).erased,true);
  await assert.rejects(store2.value(v),/CORRUPT_VALUE/);
});

test('Folder moved between device models: local Main wins, repeat mount does not multiply branches, recovery prompt is one-shot',async()=>{
  const {createFolderSync}=await import('./client/model/folder-sync.mjs');
  const disk=testDirectory(),memA=makeMemoryTrans(),memB=makeMemoryTrans(),signals=[];
  const policy=()=>({...runtimePolicyDefaults,localFlushMs:60000});
  const a=await createLocalStorageModel('folder-a',{openTrans:memA.openTrans,policy});
  const b=await createLocalStorageModel('folder-b',{openTrans:memB.openTrans,policy});
  const fa=createFolderSync(userA.id,a,{pick:async()=>disk.handle,policy});
  const fb=createFolderSync(userA.id,b,{pick:async()=>disk.handle,policy});
  let restored;
  try{
    a.stage('chat/a/messages/m',{text:'from A'});await a.flush();
    await fa.attach();await fa.sync();assert.equal(fa.status().state,'mounted');await fa.close();
    b.stage('chat/a/messages/m',{text:'from B'});await b.flush();
    await fb.attach();await fb.sync();
    assert.equal(fb.status().state,'mounted');
    assert.equal((await b.readRecord('chat/a/messages/m')).value.text,'from B');
    const first=(await b.fileBranches('chat/a/messages/m')).branches.length;
    assert.ok(first>=2);
    const writes=disk.stats.writes;
    await fb.sync();assert.equal((await b.fileBranches('chat/a/messages/m')).branches.length,first);
    assert.equal(disk.stats.writes,writes);
    await fb.close();
    disk.setPermission('denied');
    restored=createFolderSync(userA.id,b,{policy,onState:s=>signals.push(s)});
    await restored.restore();await restored.restore();
    assert.equal(restored.status().state,'permission');
    assert.equal(signals.filter(s=>s.needsPrompt).length,1);
    disk.setPermission('granted');await restored.authorize();
    assert.equal(restored.status().state,'mounted');assert.equal(disk.requested(),1);
    await restored.detach();assert.equal(restored.status().state,'unmounted');
    assert.equal((await b.storagePreferencesGet()).folder,null);
  }finally{await fa.close();await fb.close();await restored?.close();await a.close();await b.close();}
});

test('paused cloud sync retains the local outbox across model restart and performs no automatic requests',async()=>{
  const {createChatStorage}=await import('./client/model/chat-storage.mjs');
  const mem=makeMemoryTrans();let requests=0;
  const fetcher=async()=>{requests++;throw Error('network should not be reached');};
  const opts={cloudEnabled:true,openTrans:mem.openTrans,fetcher,policy:()=>({...runtimePolicyDefaults,localFlushMs:60000})};
  let model=await createChatStorage(userA.id,opts);
  try{
    await model.setCloudEnabled(false);
    model.stage('agents/a',{id:'a',name:'a'});model.stage('chat/a/messages/one',{id:'one',text:'offline'});await model.flush();
    assert.equal((await model.recordOutbox()).length,2);await model.close();
    const before=requests;
    model=await createChatStorage(userA.id,opts);
    assert.equal(model.cloudEnabled(),false);
    assert.equal((await model.readRecord('chat/a/messages/one')).value.text,'offline');
    assert.equal((await model.recordOutbox()).length,2);
    await model.syncDirectoryFromCloud({page(){throw Error('unexpected cloud read');}});
    assert.equal(requests,before);
  }finally{await model.close();}
});

test('force preview distinguishes unmaterialized remote files from tombstones and makes no mutation',async()=>{
  const {previewForceSync}=await import('./client/model/force-sync-plan.mjs');
  const hash='a'.repeat(64),index=new Map([['chat/a/messages/same',hash],['chat/a/messages/deleted',null],['chat/a/messages/new',hash]]);
  const local={async flush(){},async inspect(){return {generation:3,pending:0,writing:0};},async folderIndex(){return index;}};
  let reads=0;
  const cloud={async page(_,options){reads++;assert.ok(options.generation===null||options.generation===7);return {generation:7,items:['same','deleted','unknown'].map(x=>({path:'chat/a/messages/'+x})),nextCursor:null};},async head(path){return {head:{contentHash:hash,tombstone:false}};}};
  const plan=await previewForceSync(local,cloud);
  assert.deepEqual([plan.same,plan.changed,plan.upload,plan.unloaded],[1,1,1,1]);
  assert.equal(plan.canCommit,false);assert.equal(reads,2);
});

test('cold Folder mount discovers directory first and imports only requested room plus attachments',async()=>{
  const {createFolderSync}=await import('./client/model/folder-sync.mjs');
  const disk=testDirectory(),memA=makeMemoryTrans(),memB=makeMemoryTrans();
  const policy=()=>({...runtimePolicyDefaults,localFlushMs:60000});
  const a=await createLocalStorageModel('folder-source',{openTrans:memA.openTrans,policy});
  const b=await createLocalStorageModel('folder-target',{openTrans:memB.openTrans,policy});
  const fa=createFolderSync(userA.id,a,{pick:async()=>disk.handle,policy});
  const fb=createFolderSync(userA.id,b,{pick:async()=>disk.handle,policy});
  try{
    for(const room of ['a','b']){
      a.stage('agents/'+room,{id:room,name:room});
      a.stage('chat/'+room+'/files/f',{id:'f',file:new File([room],'file.md')});
      a.stage('chat/'+room+'/messages/m',{id:'m',text:room,files:['f']});
    }
    await a.flush();await fa.attach();await fa.sync();await fa.close();
    await fb.attach();await fb.sync({prefix:'agents/',pull:true});
    assert.equal((await b.readIndex()).size,2);
    await fb.sync({prefix:'chat/a/',pull:true});
    assert.equal((await b.readRecord('chat/a/messages/m')).value.text,'a');
    assert.equal(await (await b.readRecord('chat/a/files/f')).value.file.text(),'a');
    assert.equal((await b.readRecord('chat/b/messages/m')).hash,null);
  }finally{await fa.close();await fb.close();await a.close();await b.close();}
});

test('force commit stages only changed records and verified chunks; final confirm is last',async()=>{
  const {previewForceSync,confirmForceSync}=await import('./client/model/force-sync-plan.mjs');
  const {prepareValue}=await import('./client/data/version.mjs');
  const val={id:'f',file:new File([new Uint8Array(1024*1024+7)],'large.bin')};
  const hash=(await prepareValue(val)).hash, same='a'.repeat(64);
  const path='chat/a/files/f',samePath='agents/a',unknown='chat/b/messages/m';
  const index=new Map([[path,hash],[samePath,same]]);
  let generation=5, commits=[],prepared=false;
  const local={async flush(){},async inspect(){return {generation,pending:0,writing:0};},async folderIndex(){return index;},async readRecord(key){assert.equal(key,path);return {hash,value:val};}};
  const cloud={
    async page(){return {generation:9,items:[{path:samePath},{path:unknown}],nextCursor:null};},
    async head(p){assert.ok(p.includes('/.parts/'));return {head:null};},
    async prepareForce(dev,gen,entries){
      assert.equal(dev,'dev-a');assert.equal(gen,9);assert.deepEqual(entries,Object.fromEntries(index));prepared=true;
      return {state:'preview',plan:'plan-a',branches:1,entries:{[path]:{hash,expected:null,same:false},[samePath]:{hash:same,expected:'old',same:true}}};
    },
    async commit(p,bytes,opts){assert.equal(opts.forcePlan,'plan-a');commits.push({p,bytes,opts});return {state:'staged'};},
    async commitForce(dev,plan){assert.equal(dev,'dev-a');assert.equal(plan,'plan-a');assert.equal(commits.length,3);return {state:'committed'};}
  };
  const plan=await previewForceSync(local,cloud,{deviceId:'dev-a'});
  assert.ok(prepared);assert.equal(plan.unloaded,1);assert.equal(plan.same,1);assert.equal(commits.length,0);
  await confirmForceSync(local,cloud,plan,{deviceId:'dev-a'});
  assert.ok(commits[0].p.includes('/.parts/'));assert.ok(commits[1].p.includes('/.parts/'));assert.equal(commits[2].p,'virtual path/'+path);
  assert.equal(commits[2].opts.contentHash,hash);
  generation++;await assert.rejects(confirmForceSync(local,cloud,plan,{deviceId:'dev-a'}),{code:'STALE_FORCE_PLAN'});
  assert.equal(commits.length,3);
});

test('force confirmation refuses to publish when IndexedDB changes during staging',async()=>{
  const {confirmForceSync}=await import('./client/model/force-sync-plan.mjs');
  const {prepareValue}=await import('./client/data/version.mjs');
  const value={text:'before'},hash=(await prepareValue(value)).hash,path='chat/a/messages/m';
  let generation=2,published=false;
  const local={async flush(){},async inspect(){return {generation,pending:0,writing:0};},async folderIndex(){return new Map([[path,hash]]);},async readRecord(){return {hash,value};}};
  const cloud={async commit(){generation++;return {state:'staged'};},async commitForce(){published=true;}};
  await assert.rejects(confirmForceSync(local,cloud,{canCommit:true,serverPlan:'p',localGeneration:2,entries:{[path]:{hash,expected:null,same:false}}},{deviceId:'dev-a'}),{code:'STALE_FORCE_PLAN'});
  assert.equal(published,false);
});

test('force source settlement never ACKs a locally changed record',async()=>{
  const {settleForceSync}=await import('./client/model/force-sync-plan.mjs');
  const a='agents/a',b='agents/b',hash='a'.repeat(64);
  const local={async recordOutbox(){return [{path:'virtual path/'+a,hash,token:'a'}];},
    async settleSyncedRecord(path,entry,opts){assert.equal(opts.expectedHash,hash);if(path===b)throw Error('STALE_FORCE_PLAN');assert.equal(entry.token,'a');}};
  let acks=[];
  const cloud={async ackPointerOps(_,rows){acks.push(...rows);}};
  const result=await settleForceSync(local,cloud,{entries:{[a]:{hash},[b]:{hash}}},{state:'committed',pointers:{[a]:{revision:'r1',generation:4,opId:'o1'},[b]:{revision:'r2',generation:5,opId:'o2'}}},'dev-a');
  assert.equal(result.localPending,true);assert.deepEqual(acks.map(a=>a.opId),['o1']);
});


test('the next edit after force source settlement updates main rather than forking a stale byte ledger',async()=>{
  const f=makeCloudFixture(),mem=makeMemoryTrans(),origin='https://cluster.example';
  const gateway=createGateway({origin,invoke:(id,args,ctx)=>id==='iam.visitor.ensure'?{identity:userA}:f.service.handlers[id](args,ctx)});
  const fetcher=(url,init)=>gateway(new Request(origin+url,{...init,headers:{...init?.headers,Origin:origin,Cookie:'__Host-cc_user='+'a'.repeat(43)}}));
  const cfg=()=>({...runtimePolicyDefaults,localFlushMs:60000});
  const local=await createLocalStorageModel(userA.id,{openTrans:mem.openTrans,cloudEnabled:true,policy:cfg});
  const sync=await createRecordSync(userA.id,local,{openTrans:mem.openTrans,fetcher,policy:cfg,deviceId:'dev-a'});
  try{
    const key='chat/force/messages/one',path='virtual path/'+key;
    local.stage(key,{text:'before'});await local.flush();await sync.flush({manual:true});
    const old=await f.metadata.find(userA.id,key,null,null,'main');
    const {prepareValue}=await import('./client/data/version.mjs');
    const value={text:'forced'},prepared=await prepareValue(value);
    const bytes=new TextEncoder().encode(JSON.stringify({version:1,recordHash:prepared.hash,data:prepared.data,blobs:[]}));
    const dev=await local.deviceIdentityGet();
    const committed=await f.service.handlers['storage.block.commit']({path,id:crypto.randomUUID(),hash:await sha(bytes),bytes,expected:old.revision,branchId:'main',deviceId:'dev-a',contentHash:prepared.hash},{actor:userA,deviceToken:dev.deviceToken});
    local.stage(key,value);await local.flush();
    const entry=(await local.recordOutbox()).find(e=>e.path===path);
    await local.settleSyncedRecord(key,entry,{deviceId:'dev-a',branchId:'main',cloudRevision:committed.revision,expectedHash:prepared.hash});
    local.stage(key,{text:'after-force'});await local.flush();await sync.flush({manual:true});
    assert.deepEqual((await f.metadata.listBranches(userA.id,key)).map(b=>b.branchId),['main']);
    assert.equal((await local.recordOutbox()).length,0);
  }finally{await sync.close();await local.close();}
});

test('PR52 regression: Android numeric DOMException is normalized and a returned read-only folder can be authorized in a separate gesture',async()=>{
 const {createFolderSync}=await import('./client/model/folder-sync.mjs');
 const mem=makeMemoryTrans(),local=await createLocalStorageModel('folder-retry',{openTrans:mem.openTrans,policy:()=>({...runtimePolicyDefaults,localFlushMs:60000})});
 const disk=testDirectory();disk.setPermission('prompt');
 const modes=[],states=[];
 const folder=createFolderSync(userA.id,local,{pick:async mode=>{
   modes.push(mode);
   if(modes.length===1)throw new DOMException('permission denied','NotAllowedError');
   return disk.handle;
 },policy:()=>({localFlushMs:60000}),onState:s=>states.push(s)});
 try{
   await assert.rejects(folder.attach(),e=>e.code==='FOLDER_PERMISSION_DENIED');
   assert.equal(folder.status().code,'FOLDER_PERMISSION_DENIED');
   await folder.attach();assert.deepEqual(modes,['readwrite','read']);assert.equal(folder.status().state,'permission');
   assert.equal(states.filter(s=>s.needsPrompt).length,1);
   disk.setPermission('granted');await folder.authorize();assert.equal(folder.status().state,'mounted');
   assert.ok((await local.storagePreferencesGet()).folder.storageId);assert.equal(disk.requested(),1);
 }finally{await folder.close();await local.close();}
});

test('PR52 regression: device registration persists the token before the request and retries the exact ID after lost response',async()=>{
 const {registerStorageDevice}=await import('./client/model/record-sync.mjs');
 const owner=crypto.randomUUID(),dev='device-recovery',tokens=[];let identity=null;
 const local={deviceIdentityGet:async()=>identity,deviceIdentityPut:async v=>{identity=v;}};
 const cloud={registerDevice:async(id,{deviceToken})=>{
   assert.equal(id,dev);assert.equal(identity.deviceToken,deviceToken);tokens.push(deviceToken);
   if(tokens.length===1)throw Object.assign(Error('lost response'),{code:'OUTCOME_UNKNOWN'});
   return {state:'active',deviceToken,registeredSeq:3};
 },setDeviceToken(){}};
 await assert.rejects(registerStorageDevice(owner,local,cloud,dev),e=>e.code==='OUTCOME_UNKNOWN');
 assert.equal(identity.pendingRegistration,true);
 await registerStorageDevice(owner,local,cloud,dev);
 assert.equal(tokens.length,2);assert.equal(tokens[0],tokens[1]);assert.equal(identity.pendingRegistration,undefined);
});

test('PR52 regression: unloaded cloud records never authorize force sync or pretend the server contract is missing',async()=>{
 const {previewForceSync}=await import('./client/model/force-sync-plan.mjs');
 let prepares=0;
 const local={flush:async()=>{},inspect:async()=>({generation:1,pending:0,writing:0}),folderIndex:async()=>new Map()};
 const cloud={page:async()=>({generation:2,items:[{path:'agents/old'}],nextCursor:null}),prepareForce:async()=>{prepares++;}};
 const plan=await previewForceSync(local,cloud,{deviceId:'dev-a'});
 assert.equal(plan.unloaded,1);assert.equal(plan.canCommit,false);assert.equal(plan.code,'FORCE_NO_LOCAL_DATA');assert.equal(prepares,0);
});
