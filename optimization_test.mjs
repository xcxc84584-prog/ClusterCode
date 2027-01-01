import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createCleanupTask} from './modules/task/cleanup.mjs';
import {createRuntimeCore} from './runtime/core.mjs';
import {createIamRuntime} from './runtime/iam-runtime.mjs';
import {createSystem} from './runtime/system.mjs';
import {installParameters} from './dcam/control/parameter-system.mjs';
import {installIamManagement} from './modules/iam/management.mjs';
import {identityHandler} from './modules/database/identity-capability.mjs';
import {runtimePolicyDefaults as defaults} from './contracts/public/iam-policy.mjs';
import {createInlineProgress} from './ui/progress.mjs';
import {readTelemetry} from './modules/net/telemetry.mjs';
import {createNeonIdentityStore} from './providers/neon/identity-store.mjs';
import {spawnSync} from 'node:child_process';

test('shared runtime core preserves trace and principal, but isolates local admission',()=>{
 const events=[],a=createRuntimeCore({limits:{database:1},audit:e=>events.push(e)}),b=createRuntimeCore();
 let release;
 const pending=a.fabric.dispatch('database.query',()=>new Promise(r=>release=r),{}, {traceId:'trace',actor:{id:'admin',role:'admin'}});
 assert.throws(()=>a.fabric.dispatch('database.query',()=>0,{}),e=>e.code==='BACKPRESSURE');
 assert.equal(b.fabric.dispatch('database.query',()=>2,{}),2);
 release(1);
 return pending.then(()=>assert.ok(events.some(e=>e.event==='fabric.result'&&e.traceId==='trace'&&e.principalId==='admin')));
});

test('cleanup pauses at bounded work, resumes across new executors and only completes after actual work',async()=>{
 let rec=null,remaining=5;
 const call=async(id,args)=>{
   if(id==='database.task.claim'){if(rec?.state==='running')return null;rec={revision:(rec?.revision??0)+1,state:'running',lease:args.lease,checkpoint:rec?.state==='completed'?{batches:0}:rec?.checkpoint??{batches:0}};return structuredClone(rec);}
   if(id==='database.task.save'){if(rec.lease!==args.lease||rec.revision!==args.revision)return null;rec={...rec,state:args.state,revision:rec.revision+1,checkpoint:structuredClone(args.checkpoint)};return structuredClone(rec);}
   assert.equal(id,'database.iam.cleanup');return {more:--remaining>0};
 };
 const run=()=>createCleanupTask({call,rounds:2,batch:1})({});
 assert.deepEqual(await run(),{status:'paused',checkpoint:{batches:2}});
 assert.deepEqual(await run(),{status:'paused',checkpoint:{batches:4}});
 assert.deepEqual(await run(),{status:'completed',checkpoint:{batches:5}});
 assert.equal(rec.state,'completed');
 rec.state='running';assert.equal((await run()).status,'busy');
});

test('edge policy refreshed on subsequent requests and unconfigured parameter groups remain inspectable',async()=>{
 let time=10000,revision=0,values={...defaults,iamConcurrency:3};const store={async runtimeGet(){return {revision,values};}};
 const rt=createIamRuntime({store,origin:'https://example.invalid',now:()=>time});
 await rt.handle(new Request('https://example.invalid/api/auth/provider'));
 assert.equal(rt.stats().ports.find(p=>p.owner==='iam').limit,3);
 revision++;values={...values,iamConcurrency:7};time+=5001;
 await rt.handle(new Request('https://example.invalid/api/auth/provider'));
 assert.equal(rt.stats().ports.find(p=>p.owner==='iam').limit,7);
 const sys=createSystem(),param=installParameters(sys,{intervalMs:0});
 try{
  installIamManagement(sys,store,param,id=>identityHandler(store,id));
  const list=await sys.invokeInternal('parameter.list',{module:['runtime']});
  assert.equal(list.items.find(x=>x.id==='runtime.edge.iamConcurrency').effectiveValue,7);
  const unavailable=await sys.invokeInternal('parameter.list',{module:['iam']});
  assert.equal(unavailable.items[0].availability,'unavailable');
 }finally{await param.close();}
});

test('progress is delayed and never invents a percent; telemetry rejects principal and arbitrary text',async()=>{
 let hasValue=true;const bar={removeAttribute(){hasValue=false;}},label={},host={hidden:true,querySelector:s=>s==='progress'?bar:label};
 const progress=createInlineProgress(host,{delayMs:5});const quick=progress.start('fast');quick.finish();
 await new Promise(r=>setTimeout(r,10));assert.equal(host.hidden,true);
 const slow=progress.start('unknown');await new Promise(r=>setTimeout(r,10));assert.equal(host.hidden,false);assert.equal(hasValue,false);
 slow.update(2,4);assert.equal(bar.value,2);assert.equal(bar.max,4);slow.finish();assert.equal(host.hidden,true);
 const request=body=>new Request('https://example.invalid/',{method:'POST',body:JSON.stringify(body)});
 assert.deepEqual(await readTelemetry(request([{event:'ui.init'}])),[{event:'ui.init'}]);
 assert.equal(await readTelemetry(request([{event:'ui.init',principalId:'forged'}])),null);
 assert.equal(await readTelemetry(request([{event:'not.an.event'}])),null);
});

// Optional integration: execute the actual adapter SQL against the CI's disposable
// PostgreSQL container (not Neon or any production database).
const container=process.env.CC_POSTGRES_CONTAINER;
function csv(text){
 const lines=[];let row=[],value='',quoted=false;
 for(let i=0;i<text.length;i++){
  const c=text[i];if(c==='"'){if(quoted&&text[i+1]==='"'){value+='"';i++;}else quoted=!quoted;}
  else if(!quoted&&(c===','||c==='\n')){row.push(value);value='';if(c==='\n'){lines.push(row);row=[];}}
  else value+=c;
 }
 if(value||row.length){row.push(value);lines.push(row);}
 const keys=lines.shift()??[];
 return lines.filter(r=>r.length===keys.length).map(r=>Object.fromEntries(keys.map((k,i)=>[k,r[i]==='__NULL__'?null:['revision','visitorDays','visitorTouchMin','sessionMinutes','oauthSeconds','timeoutMs'].includes(k)?Number(r[i]):['values','checkpoint'].includes(k)?JSON.parse(r[i]):r[i]])));
}
const literal=v=>v===null||v===undefined?'NULL':typeof v==='number'?String(v):"'"+String(v).replaceAll("'","''")+"'";
const postgresSql=async(strings,...args)=>{
 const query=strings.reduce((text,part,i)=>text+part+(i<args.length?literal(args[i]):''),'');
 const result=spawnSync('docker',['exec','-i',container,'psql','-U','postgres','-v','ON_ERROR_STOP=1','--csv','-q','-P','null=__NULL__'],{input:query+';\n',encoding:'utf8'});
 if(result.status!==0)throw Error(result.stderr);return csv(result.stdout);
};
test('actual PostgreSQL IAM/runtime policy and task SQL migrations + fenced checkpoint', {skip:!container},async()=>{
 const store=createNeonIdentityStore({sql:postgresSql});
 const initial=await store.runtimeGet();assert.equal(initial.values.netConcurrency,defaults.netConcurrency);
 const next=await store.runtimeConfigure({revision:initial.revision,patch:{netConcurrency:12}});assert.equal(next.values.netConcurrency,12);
 await assert.rejects(store.runtimeConfigure({revision:initial.revision,patch:{netConcurrency:15}}),e=>e.code==='REVISION_CONFLICT');
 const id='iam-expiry-cleanup',lease=crypto.randomUUID(),other=crypto.randomUUID();
 const claim=await store.taskClaim({id,lease,leaseSeconds:120});assert.equal(claim.state,'running');
 assert.equal(await store.taskClaim({id,lease:other,leaseSeconds:120}),null);
 assert.equal(await store.taskSave({id,lease:other,revision:claim.revision,state:'completed',checkpoint:{batches:1},leaseSeconds:120}),null);
 const paused=await store.taskSave({id,lease,revision:claim.revision,state:'paused',checkpoint:{batches:2},leaseSeconds:120});assert.equal(paused.state,'paused');
 const resumed=await store.taskClaim({id,lease:other,leaseSeconds:120});assert.deepEqual(resumed.checkpoint,{batches:2});
 const clean=await store.cleanup({batch:1});assert.equal(clean.more,false);
 const completed=await store.taskSave({id,lease:other,revision:resumed.revision,state:'completed',checkpoint:{batches:3},leaseSeconds:120});assert.equal(completed.state,'completed');
 assert.equal((await store.taskStatus({id})).checkpoint.batches,3);
 const visitor=await store.visitor({hash:'test-digest',id:crypto.randomUUID(),days:7,touchMin:10,create:true,traceId:crypto.randomUUID()});assert.equal(visitor.kind,'visitor');
 await postgresSql`UPDATE cc_iam_principal SET expires_at=now()-interval '1 minute' WHERE id=${visitor.id}::uuid`;
 assert.equal(await store.visitor({hash:'test-digest',days:7,touchMin:10,create:false,touch:true,traceId:crypto.randomUUID()}),null);
 const remaining=await postgresSql`SELECT id FROM cc_iam_principal WHERE id=${visitor.id}::uuid`;assert.equal(remaining.length,0);
});

test('cookie-free identity checks avoid SQL; concurrent visitor reads coalesce IAM policy reads',async()=>{
 let count=0,visitorReads=0;const store={async policy(){count++;await new Promise(r=>setTimeout(r,5));return {visitorDays:7,visitorTouchMin:10};},async visitor(){visitorReads++;return null;}};
 const rt=createIamRuntime({store,origin:'https://example.invalid'});
 const checks=jar=>Promise.all(Array.from({length:32},()=>rt.handle(new Request('https://example.invalid/api/auth/session',{headers:jar?{Cookie:jar}:{}}))));
 const empty=await checks(null);assert.ok(empty.every(r=>r.status===200));assert.equal(count,0);assert.equal(visitorReads,0);
 const results=await checks('__Host-cc_visitor='+ 'a'.repeat(43));assert.ok(results.every(r=>r.status===200));assert.equal(count,1);assert.equal(visitorReads,32);
});

test('actual PostgreSQL storage job retry gate and fenced completion', {skip:!container},async()=>{
 const {createNeonStorageStore}=await import('./providers/neon/storage-store.mjs');
 const storage=createNeonStorageStore({sql:postgresSql}),owner=crypto.randomUUID(),lease=crypto.randomUUID(),lease2=crypto.randomUUID();
 await postgresSql`INSERT INTO cc_iam_principal(id,kind,issuer,subject) VALUES(${owner}::uuid,'user','fixture',${owner})`;
 await postgresSql`INSERT INTO cc_storage_account(principal_id) VALUES(${owner}::uuid)`;
 const job=await storage.jobCreate(owner,'bulk_delete',{deleteKeys:['accounts/'+owner+'/blocks/a']});
 try{
   const claimed=await storage.jobClaim(lease,120);assert.equal(claimed.id,job.id);
   const paused=await storage.jobSave({id:job.id,lease,revision:claimed.revision,state:'paused',checkpoint:{...claimed.checkpoint,retryAt:Date.now()+600000},errorCode:'BACKPRESSURE',leaseSeconds:120});
   assert.equal(paused.state,'paused');assert.equal(await storage.jobClaim(lease2,120),null);
   await postgresSql`UPDATE cc_storage_job SET checkpoint=checkpoint||'{"retryAt":0}'::jsonb WHERE id=${job.id}::uuid`;
   const resumed=await storage.jobClaim(lease2,120);assert.equal(resumed.id,job.id);
   assert.equal(await storage.jobSave({id:job.id,lease,revision:resumed.revision,state:'completed',leaseSeconds:120}),null);
   const done=await storage.jobSave({id:job.id,lease:lease2,revision:resumed.revision,state:'pending_devices',checkpoint:{deleteKeys:[]},leaseSeconds:120});
   assert.equal(done.state,'completed','no device tombstones remain');
   assert.equal((await storage.jobStatus(owner,job.id)).state,'completed');
   await postgresSql`INSERT INTO cc_storage_tombstone(principal_id,path,fence_generation,state)
     VALUES(${owner}::uuid,'chat/deleted-room/',1,'completed'),(${owner}::uuid,'chat/partial-room/messages/one',1,'completed')`;
   assert.equal(await storage.roomErased(owner,'chat/deleted-room/'),true);
   assert.equal(await storage.roomErased(owner,'chat/deleted-room-neighbor/'),false);
   assert.equal(await storage.roomErased(owner,'chat/partial-room/'),false);
   assert.equal(await storage.roomErased(crypto.randomUUID(),'chat/deleted-room/'),false);
 }finally{
   await postgresSql`DELETE FROM cc_storage_tombstone WHERE principal_id=${owner}::uuid`;
   await postgresSql`DELETE FROM cc_storage_job WHERE id=${job.id}::uuid`;
   await postgresSql`DELETE FROM cc_storage_account WHERE principal_id=${owner}::uuid`;
   await postgresSql`DELETE FROM cc_iam_principal WHERE id=${owner}::uuid`;
 }
});
