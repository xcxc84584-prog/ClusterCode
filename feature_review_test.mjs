import test from 'node:test';
import assert from 'node:assert/strict';
import {createProviderManifest} from './runtime/provider-manifest.mjs';
import {createIam} from './modules/iam/service.mjs';
import {createDiagnosisIdentity} from './modules/iam/diagnosis-identity.mjs';
import {runtimePolicyDefaults} from './contracts/public/iam-policy.mjs';
import {identityType,validLevelId,validLevelName} from './contracts/public/identity-types.mjs';
import {permissions} from './contracts/public/diagnosis-policy.mjs';
import {createRoomStore} from './ui/room-store.mjs';
import {indexMarkdown} from './ui/markdown-index.mjs';
import {protectMath} from './ui/markdown-math.mjs';
import {protectSvg} from './ui/markdown-svg.mjs';
import {markdownTokens} from './ui/markdown-syntax.mjs';
import {createGlobalControl} from './modules/diagnosis/control.mjs';
test('four IAM identities are derived from login kind and extensible integer registry',async()=>{
 assert.equal(identityType({kind:'visitor'}),'visitor');
 assert.equal(identityType({kind:'user'}),'user');
 assert.equal(identityType({kind:'user',member_level:42}),'member');
 assert.equal(identityType({kind:'user',member_level:42,blocked:true}),'blacklist');
 assert.equal(validLevelId(42),true);assert.equal(validLevelId(1.2),false);assert.equal(validLevelName('enterprise'),true);
 assert.deepEqual(permissions('blacklist'),[]);assert.deepEqual(permissions('unknown'),[]);assert.deepEqual(permissions('member'),permissions('user'));
 let row={id:crypto.randomUUID(),kind:'user',member_level:42,level_name:'enterprise',expires_at:new Date(Date.now()+60000).toISOString()};
 const iam=createIam({providers:[],call:async(id)=>id.endsWith('policy')?{}:row});
 const args={userToken:'a'.repeat(43)};
 assert.deepEqual((await iam.ensure(args,{})).identity,{id:row.id,type:'member',name:'',expiresAt:row.expires_at,memberLevel:42,memberName:'enterprise'});
 const diagnosis=createDiagnosisIdentity({call:async()=>{},resolveBrowser:iam.ensure,policy:()=>runtimePolicyDefaults});
 assert.equal((await diagnosis.resolve({mode:'user',...args},{})).role,'member');
 row={...row,blocked:true};assert.equal((await iam.ensure(args,{})).identity.type,'blacklist');
 await assert.rejects(diagnosis.resolve({mode:'user',...args},{}),{code:'INVALID_IDENTITY'});
});
test('read-only provider metrics distinguish unknown, healthy, failed and expired observation',async()=>{
 let time=1000;const events=[];
 const p=createProviderManifest({google:true,neonConfigured:true,edge:true,now:()=>time,freshMs:()=>1000,audit:e=>events.push(e)});
 assert.equal(p.list()[0].health,'unknown');assert.equal(p.metrics().items[0].count,null);
 await p.observe('google.oauth',async()=>{time+=20;return {secret:'not logged'};},{traceId:'trace'});
 assert.equal(p.list()[0].health,'healthy');assert.equal(p.metrics().items[0].p95Ms,20);
 await assert.rejects(p.observe('google.oauth',async()=>{time+=30;throw Object.assign(Error('private'),{code:'PROVIDER_FAILED'});}));
 assert.equal(p.list()[0].health,'unhealthy');assert.equal(p.metrics().items[0].failed,1);
 assert.equal(p.metrics().items[0].errorRate,50);assert.equal(p.metrics().items[0].meanLatencyMs,25);
 assert.ok(!JSON.stringify(events).includes('private'));assert.ok(!JSON.stringify(events).includes('not logged'));
 time+=1001;assert.equal(p.list()[0].health,'unknown');
 for(let i=0;i<2100;i++)await p.observe('database.identity',()=>true);
 assert.equal(p.metrics().truncated,true);assert.equal(p.metrics().items.find(x=>x.capability==='database.identity').count,2048);
});
test('provider probe and membership controls require human admin; no secret probe',async()=>{
 const p=createProviderManifest({google:true,passwordConfigured:true,neonConfigured:true});
 const writes=[],call=async(id,args)=>id.endsWith('.get')?{revision:0,disabled:{}}:(writes.push({id,args}),args);
 const control=createGlobalControl({call,providers:p,probe:async()=>{},registry:{},stats:()=>({}),effective:()=>({})});
 const admin={actor:{id:'admin',role:'admin',actorType:'admin'}};
 await assert.rejects(control['diagnosis.iam.identity.set']({confirm:true},{actor:{role:'user'}}),{code:'PERMISSION_DENIED'});
 await assert.rejects(control['diagnosis.iam.level.register']({id:10,name:'enterprise'},admin),{code:'CONFIRM_REQUIRED'});
 await control['diagnosis.iam.level.register']({id:10,name:'enterprise',confirm:true},admin);assert.equal(writes[0].id,'database.control.memberregister');
 await assert.rejects(control['diagnosis.supplier.provider.probe']({capability:'password.verify'},admin),{code:'CAPABILITY_UNAVAILABLE'});
 assert.equal((await control['diagnosis.supplier.provider.probe']({capability:'google.oauth'},admin)).outcome,'ok');
});
test('Markdown source stays intact and BVnote index protects inline/fenced math and SVG',()=>{
 const room=createRoomStore(),text='# Title\n\n**bold**\n\n~~~js\nconst x = "$x$";\n~~~\n\n$$x+1$$\n\n<svg xmlns="http://www.w3.org/2000/svg"><circle r="2"/></svg>';
 room.append('room',{id:'a',role:'assistant',text});
 assert.equal(room.message('room','a').format,'markdown');assert.equal(room.message('room','a').text,text);
 room.updateMessages('room',['a'],{text:text+'\nnext'});assert.equal(room.message('room','a').text,text+'\nnext');
 assert.deepEqual(indexMarkdown(text).headings.map(x=>x.title),['Title']);
 assert.equal(protectMath(text).tokens.length,1);assert.equal(protectSvg(text).tokens.length,1);
 assert.equal(markdownTokens('const x = 1','javascript')[0][0].role,'keyword');
});

test('attachment replacement preserves message identity and indexed ownership, rejects collisions',()=>{
 const store=createRoomStore(),a={id:'a',name:'a.md',file:new Blob(['a'])},b={id:'b',name:'b.png',file:new Blob(['b'])};
 store.addAttachments('r',[a]);assert.equal(store.attachmentOwner('r','a'),null);
 assert.equal(store.append('r',{id:'m',role:'user',text:'note',files:[a]}),true);store.clearDraft('r');
 assert.equal(store.attachmentOwner('r','a'),'m');
 assert.equal(store.append('r',{id:'other',role:'user',text:'',files:[b]}),true);
 assert.equal(store.replaceAttachments('r','m',[a,b]),false);
 assert.equal(store.replaceAttachments('r','m',[{...a,name:'renamed.md',favorite:true}]),true);
 assert.equal(store.message('r','m').text,'note');assert.equal(store.file('r','a').name,'renamed.md');
 assert.equal(store.replaceAttachments('r','other',[]),true);
 assert.equal(store.message('r','other'),undefined);assert.equal(store.file('r','b'),undefined);
 assert.equal(store.attachmentOwner('r','b'),undefined);
 assert.equal(store.replaceAttachments('r','m',[]),true);assert.equal(store.message('r','m').text,'note');
});

test('independent admin probes never inherit another request cancellation',async()=>{
 const p=createProviderManifest({google:true});
 let release,entered;const stalled=new Promise(r=>release=r),started=new Promise(r=>entered=r);
 const calls=[],control=createGlobalControl({call:async()=>({revision:0,disabled:{}}),providers:p,probe:async(_cap,ctx)=>{
  calls.push(ctx.traceId);if(ctx.traceId==='first'){entered();await stalled;ctx.signal.throwIfAborted();}
 },registry:{},stats:()=>({}),effective:()=>({})});
 const probe=control['diagnosis.supplier.provider.probe'],actor={id:'admin',role:'admin',actorType:'admin'},controller=new AbortController();
 const first=probe({capability:'google.oauth'},{actor,traceId:'first',signal:controller.signal});
 await started;let timer;
 try{
  const second=await Promise.race([probe({capability:'google.oauth'},{actor,traceId:'second'}),new Promise((_,reject)=>timer=setTimeout(()=>reject(Error('probe cross-request wait')),500))]);
  assert.equal(second.outcome,'ok');assert.deepEqual(calls,['first','second']);
  controller.abort();
 }finally{clearTimeout(timer);release();}
 assert.equal((await first).outcome,'cancelled');
});
test('UI telemetry compresses repeats and preserves failure classification',async()=>{
 const {createTelemetryHandler}=await import('./modules/iam/telemetry.mjs');
 const events=[],handler=createTelemetryHandler({resolveIdentity:async()=>({identity:{id:'server-id',type:'visitor'}}),audit:event=>events.push(event)});
 assert.deepEqual(await handler({rows:[{event:'ui.init'},{event:'ui.init'},{event:'ui.runtime.error'},{event:'chat.download.finished',outcome:'cancelled',durationMs:200}]},{traceId:'trace'}),{accepted:4});
 assert.equal(events.length,3);assert.equal(events[0].count,2);assert.equal(events[0].principalId,'server-id');
 assert.equal(events[1].outcome,'failed');assert.equal(events[2].outcome,'cancelled');
 await assert.rejects(handler({rows:[{event:'ui.init',principalId:'forged'}]},{}),{code:'INVALID_REQUEST'});
});
test('no-op room removal preserves indexed room view and position',()=>{
 const room=createRoomStore();room.append('r',{id:'a',text:'A'});room.append('r',{id:'b',text:'B'});
 const view=room.messages('r');room.removeMessages('r',new Set(['missing']));
 assert.equal(room.messages('r'),view);room.removeMessages('r',new Set(['a']));
 room.updateMessages('r',['b'],{text:'updated'});assert.equal(room.messages('r')[0].text,'updated');
});

test('native ZIP cancels a stalled stream read without waiting for its next chunk',async()=>{
 const {buildNativeFilesZip}=await import('./ui/native-zip.mjs');
 const controller=new AbortController();let entered,cancelled=false;
 const started=new Promise(r=>entered=r),stream=new ReadableStream({pull(){entered();return new Promise(()=>{});},cancel(){cancelled=true;}});
 const pending=buildNativeFilesZip([{name:'stalled.txt',size:1}],()=>stream,{signal:controller.signal});
 await started;controller.abort();
 let timer;try{
  await assert.rejects(Promise.race([pending,new Promise((_,reject)=>timer=setTimeout(()=>reject(Error('ZIP did not abort pending read')),500))]),{name:'AbortError'});
  assert.equal(cancelled,true);
 }finally{clearTimeout(timer);}
});

test('AST import inspection ignores comments and strings, catches computed and re-export edges',async()=>{
 const {importReferences}=await import('./scripts/check-architecture.mjs');
 const result=importReferences(`// import foo from './fake.mjs'
 const label="import x from './another-fake.mjs'";
 export {x} from './real.mjs'; import('./lazy.mjs'); import(label); require(label);`);
 assert.deepEqual(result.imports.map(r=>r.spec).sort(),['./lazy.mjs','./real.mjs']);
 assert.equal(result.errors.length,2);
});
test('provider overload isolates other suppliers and half-open recovery is single-flight',async()=>{
 let time=1000,release,entered;const hold=new Promise(r=>release=r),wait=new Promise(r=>entered=r);
 const p=createProviderManifest({google:true,now:()=>time,additional:[{id:'testoauth',capability:'testoauth.oauth',kind:'identity',configured:true,probe:true}],admission:()=>({maxActive:2,maxFailures:2,cooldownMs:1000})});
 const fail=()=>p.observe('google.oauth',()=>{throw Error('simulated outage');});
 await assert.rejects(fail());await assert.rejects(fail());
 assert.throws(()=>p.observe('google.oauth',()=>true),{code:'BACKPRESSURE'});
 assert.equal(await p.observe('testoauth.oauth',()=>true),true);
 time+=1001;const pending=p.observe('google.oauth',async()=>{entered();await hold;return true;});await wait;
 assert.throws(()=>p.observe('google.oauth',()=>true),{code:'BACKPRESSURE'});
 release();await pending;assert.equal(p.list()[0].circuit,'closed');
 // 20k operations, bounded rolling metrics and no retained user payload.
 for(let i=0;i<20000;i++)await p.observe('google.oauth',()=>true);
 assert.equal(p.metrics().items[0].count,2048);assert.equal(p.metrics().truncated,true);
});
test('dependency validation stays bounded on diamonds and tracks declared handlers',async()=>{
 const {createApiRegistry}=await import('./dcam/module/api-registry.mjs');
 const {apiContract}=await import('./contracts/public/api-contract.mjs');
 const r=createApiRegistry();
 for(let i=0;i<60;i++)r.register(apiContract('example.n'+i,'test',{}, {},{request:{},response:{}},{dependencies:i<2?[]:['example.n'+(i-1),'example.n'+(i-2)]}),i===0?undefined:()=>true);
 const item=r.list({id:'example.n59'},'validate').items[0];
 assert.equal(item.valid,true);assert.equal(item.active,false);assert.deepEqual(item.unbound,['example.n0']);
 r.bind('example.n0',()=>true);assert.equal(r.list({id:'example.n59'},'validate').items[0].active,true);
 assert.throws(()=>r.replaceState({revision:1,identities:{'bad':'mapi'}}),{code:'INVALID_STATE'});
 assert.throws(()=>r.listGranted({grants:[]}),{code:'PERMISSION_DENIED'});
});
test('UI durable event batch only carries server-derived identity and safe fields',async()=>{
 const {createTelemetryHandler}=await import('./modules/iam/telemetry.mjs');
 const {validObservationBatch,observationFilter}=await import('./contracts/public/observations.mjs');
 const principal=crypto.randomUUID(),traceId=crypto.randomUUID();let batch;
 const h=createTelemetryHandler({resolveIdentity:async()=>({identity:{id:principal,type:'visitor'}}),persist:async b=>{batch=b;assert.ok(validObservationBatch(b));return {inserted:2};}});
 assert.deepEqual(await h({rows:[{event:'ui.init'},{event:'ui.init'}]},{traceId}),{accepted:2,persisted:2});
 assert.equal(batch.rows.length,1);assert.equal(batch.rows[0].principalId,principal);assert.equal(batch.rows[0].count,2);
 assert.equal(validObservationBatch({...batch,rows:[{...batch.rows[0],secret:'not allowed'}]}),false);
 assert.throws(()=>observationFilter({hours:9999}),{code:'INVALID_REQUEST'});
});
