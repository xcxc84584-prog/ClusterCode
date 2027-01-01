import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createIdentityProfile} from './runtime/identity-profile.mjs';
import {shardOf} from './dcam/address/routing.mjs';
import {createDiagnosisGateway,createMcpDispatcher} from './modules/net/diagnosis-gateway.mjs';
import {createDiagnosisEngine} from './modules/diagnosis/engine.mjs';
const ops=['policy','configure','runtimeGet','runtimeConfigure','taskClaim','taskSave','taskStatus','visitor','session','revoke','putFlow','consumeFlow','login','diagnosisResolve','diagnosisIssue','diagnosisList','diagnosisDescribe','diagnosisRevoke','diagnosisAudit','diagnosisLogs','audit','logs','cleanup'];
const fake=(id,override={})=>({...Object.fromEntries(ops.map(op=>[op,async args=>({id,op,args})])),...override});
const groups=(first,second)=>[{id:'a',provider:'test',primary:{id:'a-primary',store:first},replicas:[{id:'a-replica',verified:true,store:fake('replica')}]},{id:'b',provider:'test',primary:{id:'b-primary',store:second},replicas:[]}];
const buckets=Array.from({length:256},(_,i)=>i<128?'a':'b');
const makeOwner=g=>{for(let i=0;i<10000;i++){const id=crypto.randomUUID();if(buckets[shardOf('identity-owner',id)]===g)return id;}throw Error('Cannot find owner');};
const userA=makeOwner('a'),userB=makeOwner('b');
const topology=(a,b)=>({revision:7,control:'a',buckets,groups:groups(a,b)});
const directory={locate:async(key,{revision})=>({revision,group:key.admin?'a':key.owner?buckets[shardOf('identity-owner',key.owner)]:key.hash==='b-session'?'b':'a'})};
const global={execute:async(op)=>({global:op})};

test('DB02 owner routing, opaque directory, control and global operations; no implicit multi-shard activation',async()=>{
 const spec=topology(fake('a'),fake('b'));
 assert.throws(()=>createIdentityProfile({topology:spec}),e=>e.code==='CAPABILITY_UNAVAILABLE');
 const store=createIdentityProfile({topology:spec,directory,global});
 assert.equal((await store.diagnosisIssue({owner:userA,role:'user'})).id,'a');
 assert.equal((await store.diagnosisList({owner:userB,role:'user'})).id,'b');
 assert.equal((await store.session({hash:'b-session'})).id,'b');
 assert.equal((await store.runtimeGet({})).id,'a');
 assert.equal((await store.diagnosisLogs({})).global,'diagnosisLogs');
 assert.equal((await store.cleanup({})).global,'cleanup');
 assert.equal(store.identityTopology().revision,7);
 const plan=store.identityPlan({shard:0,target:'b',revision:7});
 assert.equal(plan.executable,false);assert.deepEqual(store.identityTopology().buckets,buckets);
 assert.throws(()=>store.identityPlan({shard:0,target:'b',revision:6}),e=>e.code==='REVISION_CONFLICT');
 const wrong=createIdentityProfile({topology:spec,directory:{locate:async()=>({revision:7,group:'b'})},global});
 await assert.rejects(wrong.diagnosisList({owner:userA,role:'user'}),e=>e.code==='ROUTE_UNAVAILABLE');
});
test('replicas serve only explicit eventual reads with fresh verified lag; no wrong-shard fallback',async()=>{
 let t=1000;
 const a=fake('a'),b=fake('b');
 const store=createIdentityProfile({topology:topology(a,b),directory,global,now:()=>t});
 const args={user:userA};
 assert.equal((await store.diagnosisLogs({...args,consistency:'eventual'})).id,'a'); // no observation
 store.observeReplica('a-replica',{replicationLagMs:20});
 assert.equal((await store.diagnosisLogs(args)).id,'a');
 assert.equal((await store.diagnosisLogs({...args,consistency:'eventual'})).id,'replica');
 assert.equal((await store.session({hash:'a-session',consistency:'eventual'})).id,'a');
 store.observeReplica('a-replica',{replicationLagMs:50000});
 assert.equal((await store.diagnosisLogs({...args,consistency:'eventual'})).id,'a');
 store.observeReplica('a-replica',{replicationLagMs:20});t+=61000;
 assert.equal((await store.diagnosisLogs({...args,consistency:'eventual'})).id,'a');
 assert.equal((await store.diagnosisLogs({user:userB,consistency:'eventual'})).id,'b');
});
test('per-node admission scales across authorities; writes never retry other nodes; business errors do not trip circuit',async()=>{
 let release;const hold=new Promise(r=>release=r);let aCalls=0,bCalls=0;
 const a=fake('a',{diagnosisIssue:async()=>{aCalls++;await hold;return 'a';},diagnosisList:async()=>{throw Object.assign(Error(),{code:'BACKPRESSURE'});}});
 const b=fake('b',{diagnosisIssue:async()=>{bCalls++;return 'b';}});
 const store=createIdentityProfile({topology:topology(a,b),directory,global});
 store.setRuntimePolicy({identityNodeMaxActive:1});
 const running=store.diagnosisIssue({owner:userA,role:'user'});await new Promise(r=>setImmediate(r));
 await assert.rejects(store.diagnosisIssue({owner:userA,role:'user'}),e=>e.code==='BACKPRESSURE');
 assert.equal(await store.diagnosisIssue({owner:userB,role:'user'}),'b');
 release();assert.equal(await running,'a');assert.equal(aCalls,1);assert.equal(bCalls,1);
 for(let i=0;i<4;i++)await assert.rejects(store.diagnosisList({owner:userA,role:'user'}),e=>e.code==='BACKPRESSURE');
 assert.equal(store.identityTopology().observations.find(x=>x.id==='a-primary').until,0);
 const bad=createIdentityProfile({topology:topology(fake('a',{diagnosisIssue:async()=>{throw Error('provider disconnected');}}),b),directory,global});
 await assert.rejects(bad.diagnosisIssue({owner:userA,role:'user'}),/provider disconnected/);assert.equal(bCalls,1);
});
test('gateway never replies success for a slow command after deadline; malformed commands audited',async()=>{
 const origin='https://test.invalid',actor={id:userA,role:'user',actorType:'user',scopes:['identity.read']};
 const gateway=createDiagnosisGateway({origin,policy:()=>({diagnosisConcurrency:1,diagnosisTimeoutMs:15}),invoke:async(id)=>{
  if(id==='iam.diagnosis.resolve')return actor;await new Promise(r=>setTimeout(r,30));return {committed:true};
 }});
 const result=await gateway(new Request(origin+'/api/diagnosis/execute',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:'{"line":"whoami"}'}));
 assert.equal(result.status,409);assert.equal((await result.json()).code,'OUTCOME_UNKNOWN');assert.ok(result.headers.get('x-cc-trace-id'));
 const events=[],engine=createDiagnosisEngine({call:async(id,args)=>events.push(args),apiList:()=>[],stats:()=>({})});
 await assert.rejects(engine.execute({line:'whoami "'},{actor,traceId:crypto.randomUUID(),transport:'web'}),e=>e.code==='INVALID_SYNTAX');assert.equal(events.length,1);assert.equal(events[0].outcome,'rejected');
});
test('MCP tools advertised reflect delegation scope',async()=>{
 const actor={role:'admin',actorType:'agent',scopes:['net.read']};
 const dispatch=createMcpDispatcher(async()=>({}));
 const {body}=await dispatch({message:{jsonrpc:'2.0',id:1,method:'tools/list'}},{actor});
 assert.ok(body.result.tools.some(t=>t.name==='diagnosis.execute'));
 assert.ok(!body.result.tools.some(t=>['diagnosis.status','diagnosis.describe','diagnosis.task'].includes(t.name)));
});

test('visitor placement cannot persist a newly generated principal at the wrong authority',async()=>{
 const spec=topology(fake('a'),fake('b'));
 const bad=createIdentityProfile({topology:spec,directory:{locate:async()=>({revision:7,group:'a'})},global});
 await assert.rejects(bad.visitor({create:true,id:userB,hash:'visitor'}),e=>e.code==='ROUTE_UNAVAILABLE');
 const good=createIdentityProfile({topology:spec,directory,global});
 assert.equal((await good.visitor({create:true,id:userB,hash:'visitor'})).id,'b');
});
test('bounded admin ingress preserves recovery slot and rejects origin before policy I/O',async()=>{
 const origin='https://test.invalid';let release,entered,reads=0;
 const hold=new Promise(r=>release=r),wait=new Promise(r=>entered=r);
 const gateway=createDiagnosisGateway({origin,policy:()=>({diagnosisConcurrency:1,diagnosisAdminConcurrency:1,diagnosisTimeoutMs:1000}),prepare:async()=>{reads++;},invoke:async id=>{
  if(id==='iam.admin.authenticate')return {token:'A'.repeat(43),expiresAt:new Date(Date.now()+60000).toISOString()};
  if(id==='iam.diagnosis.resolve'){entered();await hold;return {id:userA};}return {};
 }});
 const request=(path,originHeader=origin)=>new Request(origin+path,{method:'POST',headers:{Origin:originHeader,'Content-Type':'application/json'},body:'{}'});
 assert.equal((await gateway(request('/api/diagnosis/execute','https://evil.invalid'))).status,403);assert.equal(reads,0);
 const pending=gateway(request('/api/diagnosis/execute'));await wait;
 assert.equal((await gateway(request('/api/diagnosis/execute'))).status,429);
 assert.equal((await gateway(request('/api/diagnosis/admin'))).status,200);release();assert.equal((await pending).status,200);
});

test('OAuth multi-authority requires a durable principal reservation before any write',async()=>{
 const spec=topology(fake('a'),fake('b')),args={id:userA,issuer:'issuer',subject:'subject',hash:'new-token'};
 const absent=createIdentityProfile({topology:spec,directory:{locate:async()=>({revision:7,group:'b'})},global});
 await assert.rejects(absent.login(args),e=>e.code==='ROUTE_UNAVAILABLE');
 const valid=createIdentityProfile({topology:spec,directory:{locate:async key=>({revision:7,group:key.operation==='session'?'a':'b',principalId:userB})},global});
 const created=await valid.login(args);assert.equal(created.id,'b');assert.equal(created.args.id,userB);assert.equal(created.args.expectedPrincipalId,userB);
 await assert.rejects(valid.login({...args,oldHash:'old-token'}),e=>e.code==='ROUTE_UNAVAILABLE');
});

test('DB02 circuit rejects open and parallel half-open calls, then recovers without write replay',async()=>{
 let time=1000,calls=0,release,entered,mode='fail';
 const hold=new Promise(r=>release=r),wait=new Promise(r=>entered=r);
 const store=createIdentityProfile({store:fake('primary',{diagnosisIssue:async()=>{calls++;if(mode==='fail')throw Error('simulated DB outage');if(mode==='hold'){entered();await hold;}return 'committed';}}),now:()=>time});
 store.setRuntimePolicy({identityBreakerFailures:2,identityBreakerCooldownMs:1000});
 const op=()=>store.diagnosisIssue({owner:userA,role:'user'});
 await assert.rejects(op(),/outage/);await assert.rejects(op(),/outage/);
 assert.equal(store.identityTopology().observations[0].circuit,'open');await assert.rejects(op(),{code:'BACKPRESSURE'});assert.equal(calls,2);
 time+=1001;mode='hold';const first=op();await wait;
 assert.equal(store.identityTopology().observations[0].circuit,'half-open');await assert.rejects(op(),{code:'BACKPRESSURE'});assert.equal(calls,3);
 release();assert.equal(await first,'committed');assert.equal(store.identityTopology().observations[0].circuit,'closed');
 mode='ok';assert.equal(await op(),'committed');assert.equal(calls,4);
});

test('P0: storage/observation failure cannot open the edge identity circuit, and normal traffic leaves reserved slots',async()=>{
 let time=1000,release;const hold=new Promise(r=>release=r);
 const store=createIdentityProfile({edge:true,now:()=>time,store:fake('primary',{
   controlGet:async()=>{throw Error('background provider failed');},
   diagnosisList:async()=>{await hold;return 'list';},
   session:async()=>({id:'verified'})
 })});
 store.setRuntimePolicy({identityNodeMaxActive:4,identityBreakerFailures:1});
 for(let i=0;i<3;i++)await assert.rejects(store.controlGet({},{admissionLane:'normal'}),/background provider failed/);
 assert.equal(store.identityTopology().observations[0].circuit,'closed');
 const normal=Array.from({length:3},()=>store.diagnosisList({owner:userA},{admissionLane:'normal'}));
 await new Promise(r=>setImmediate(r));
 await assert.rejects(store.diagnosisList({owner:userA},{admissionLane:'normal'}),{code:'BACKPRESSURE',admissionCause:'IDENTITY_NODE_LIMIT'});
 assert.equal((await store.session({hash:'known'},{admissionLane:'identity'})).id,'verified');
 release();await Promise.all(normal);
 assert.equal(store.identityTopology().observations[0].active,0);
});

test('P0: an abandoned half-open probe cannot strand an edge identity circuit or mutate the recovered counters',async()=>{
 let time=1000,fail=true,blockProbe=false,release,entered;
 const hold=new Promise(r=>release=r),ready=new Promise(r=>entered=r);
 const store=createIdentityProfile({edge:true,now:()=>time,store:fake('primary',{
   policy:async()=>{if(blockProbe){entered();await hold;}return {revision:1};},
   session:async()=>{if(fail)throw Error('offline');return {id:'verified'};}
 })});
 store.setRuntimePolicy({identityBreakerFailures:1,identityBreakerCooldownMs:1000,identityNodeMaxActive:2});
 await assert.rejects(store.session({},{admissionLane:'identity'}),/offline/);
 assert.equal(store.identityTopology().observations[0].circuit,'open');
 time+=1001;blockProbe=true;fail=false;
 const abandoned=store.session({},{admissionLane:'identity',deadlineAt:time+1000});
 await ready;assert.equal(store.identityTopology().observations[0].circuit,'half-open');
 await assert.rejects(store.session({},{admissionLane:'identity'}),{code:'BACKPRESSURE',admissionCause:'IDENTITY_HALF_OPEN'});
 time+=121000;blockProbe=false;
 assert.equal((await store.session({},{admissionLane:'identity'})).id,'verified');
 assert.equal(store.identityTopology().observations[0].circuit,'closed');
 release();await assert.rejects(abandoned,{code:'CANCELLED'});
 assert.equal(store.identityTopology().observations[0].active,0);
 assert.equal(store.identityTopology().observations[0].circuit,'closed');
});

test('P0: authenticated Google/session HTTP entry remains available while normal database lane is saturated',async()=>{
 const {createIamRuntime}=await import('./runtime/iam-runtime.mjs');
 let release;const hold=new Promise(r=>release=r),origin='https://edge.test';
 const store=createIdentityProfile({edge:true,store:fake('primary',{
   controlGet:async()=>({disabled:{},selected:{}}),
   runtimeGet:async()=>({revision:0,values:(await import('./contracts/public/iam-policy.mjs')).runtimePolicyDefaults}),
   policy:async()=>({visitorDays:7,visitorTouchMin:10,oauthSeconds:300}),
   session:async()=>({id:userA,kind:'user',expires_at:'2099-01-01'}),
   diagnosisList:async()=>{await hold;return [];}
 })});
 const runtime=createIamRuntime({edge:true,origin,store,google:{clientId:'client',clientSecret:'test'},limits:{database:4,iam:4}});
 // Load policy then apply a small realistic budget for this isolated fixture.
 await runtime.handle(new Request(origin+'/api/auth/session'));
 store.setRuntimePolicy({identityNodeMaxActive:4});
 const normal=Array.from({length:3},()=>runtime.invoke('database.diagnosis.list',{owner:userA},{admissionLane:'normal'}));
 await new Promise(r=>setImmediate(r));
 const headers={Cookie:'__Host-cc_user='+'a'.repeat(43),Origin:origin};
 const session=await runtime.handle(new Request(origin+'/api/auth/session',{headers}));
 assert.equal(session.status,200);assert.equal((await session.json()).identity.id,userA);
 const login=await runtime.handle(new Request(origin+'/api/auth/google/start',{method:'POST',headers}));
 assert.equal(login.status,200);
 release();await Promise.all(normal);
});
