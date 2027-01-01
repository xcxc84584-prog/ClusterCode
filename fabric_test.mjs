import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createModuleTree} from './dcam/module/dependency-tree.mjs';
import {createAddressResolver} from './dcam/address/api-address.mjs';
import {createFabric} from './fabric/dispatch.mjs';
import {createSystem} from './runtime/system.mjs';
import {createDiagnosis} from './ui/diagnosis-core.mjs';
import {apiContract} from './contracts/public/api-contract.mjs';
import {createCoordinator,emptyTopology} from './modules/database/coordinator.mjs';
import {shardOf} from './dcam/address/routing.mjs';
import {allowed,inspect} from './scripts/check-architecture.mjs';
const manifest=()=>JSON.parse(readFileSync(new URL('./config/module-tree.json',import.meta.url),'utf8'));
const code=expected=>e=>e.code===expected;

test('module tree is balanced, immutable and rejects duplicate parents, cycles and unknown owners',()=>{
 const input=manifest(),tree=createModuleTree(input);
 assert.deepEqual(tree.path('database'),['runtime','execution','database']);
 assert.equal(tree.direct('runtime','database'),false);
 assert.equal(tree.direct('database','address'),true);
 assert.equal(tree.direct('address','database'),false);
 input.nodes.execution.push('system');
 assert.throws(()=>createModuleTree(input),code('INVALID_MODULE_TREE'));
 const invalid=manifest();invalid.nodes.address=['runtime'];
 assert.throws(()=>createModuleTree(invalid),code('INVALID_MODULE_TREE'));
 const missing=manifest();missing.apiOwners.database='not-registered';
 assert.throws(()=>createModuleTree(missing),code('INVALID_MODULE_TREE'));
 assert.deepEqual(tree.path('database'),['runtime','execution','database']);
});
test('Fabric routes synchronous and asynchronous handlers; per-port pressure and errors do not block siblings',async()=>{
 const tree=createModuleTree(manifest()),events=[];
 const fabric=createFabric({tree,resolver:createAddressResolver(tree),limits:{database:1},audit:e=>events.push(e)});
 let release;
 const pending=fabric.dispatch('database.query',()=>new Promise(r=>release=r),{secret:'must-not-log'},{traceId:'example-trace'});
 assert.throws(()=>fabric.dispatch('database.query',()=>1),code('BACKPRESSURE'));
 assert.equal(fabric.dispatch('parameter.list',()=>42),42);
 assert.throws(()=>fabric.dispatch('system.api.list',()=>{throw Error('failure');}),/failure/);
 release('ok');assert.equal(await pending,'ok');
 assert.equal(fabric.dispatch('database.query',()=>7),7);
 assert.equal(fabric.stats().ports.find(p=>p.owner==='database').active,0);
 assert.equal(fabric.stats().ports.find(p=>p.owner==='database').rejected,1);
 assert.ok(events.some(e=>e.traceId==='example-trace'&&e.outcome==='ok'));
 assert.ok(events.some(e=>e.event==='fabric.rejected'&&e.code==='BACKPRESSURE'));
 assert.equal(fabric.check().valid,true);assert.equal(fabric.check().distributed,false);
 assert.doesNotMatch(JSON.stringify(events),/must-not-log/);
});
test('actual CLI and registered APIs share Fabric; identity and declaration checks are preserved',async()=>{
 const token=Symbol(),logs=[],system=createSystem({authorize:t=>t===token?{id:'admin',role:'admin'}:null,audit:e=>logs.push(e)});
 const cli=createDiagnosis({source:system.source(token)});
 try{
  system.registerApi(apiContract('example.read','Example',{},'integer',{request:{},response:1},{defaultIdentity:'mapi',allowedIdentities:['mapi','sapi']}),()=>1);
  assert.equal(system.invokeExtension({kind:'extension',id:'test',grants:['example.read']},'example.read',{}),1);
  assert.throws(()=>system.invokeExtension({kind:'extension',id:'test',grants:[]},'example.read',{}),code('PERMISSION_DENIED'));
  assert.deepEqual((await cli.execute('fabric resolve -Id system.api.list')).path,['runtime','control','management','system']);
  await assert.rejects(cli.execute('fabric resolve -Id missing.read'),code('UNKNOWN_API'));
  await cli.execute('system api list -Limit 1');
  const event=logs.find(e=>e.event==='system.management.result'&&e.operation==='api list');
  assert.ok(logs.some(e=>e.event==='fabric.result'&&e.traceId===event.traceId&&e.api==='system.api.list'));
  assert.ok((await cli.execute('fabric stats')).ports.some(p=>p.owner==='extension'&&p.completed===1));
 }finally{cli.dispose();}
});
test('architecture checks actual relative imports, forbids sibling and reverse edges',()=>{
 assert.deepEqual(inspect().errors,[]);
 assert.equal(allowed('modules/database/index.mjs','dcam/data/adapters.mjs'),true);
 assert.equal(allowed('providers/neon/neon.mjs','modules/database/index.mjs'),false);
 assert.equal(allowed('dcam/control/parameter-system.mjs','dcam/address/routing.mjs'),false);
 assert.equal(allowed('ui/app.mjs','contracts/primitives.mjs'),false);
});
test('32-node isolated workload can exceed old global cap; configured budget still bounds it',async()=>{
 const topo=emptyTopology(),keys=new Map();
 for(let i=0;i<32;i++){const id='n'+i;topo.nodes[id]={id,cluster:'DB02',provider:'test',group:id,endpoint:id+'.example.com',credential:'DATABASE_URL_'+i,role:'primary',status:'online'};}
 for(let i=0;keys.size<256;i++){const key='k'+i,s=shardOf('test',key);if(!keys.has(s)){keys.set(s,key);topo.shards['DB02:'+s]='n'+(s%32);}}
 const adapter={capabilities:['health','managed-storage'],health:async()=>({}),read:async()=>({value:1}),close:async()=>{}};
 const c=createCoordinator({initial:topo,adapters:{requireCapabilities:()=>adapter}});
 while(c.operations['cluster.list']({}).items[1].eligible<32)await c.refreshDue();
 const batch=()=>Promise.allSettled([...keys.values()].map(key=>c.operations.query({namespace:'test',key})));
 assert.equal((await batch()).filter(r=>r.status==='fulfilled').length,256);
 await c.operations['routing.configure']({revision:0,confirm:true,globalmaxactive:128});
 assert.equal((await batch()).filter(r=>r.status==='fulfilled').length,128);
 await c.close();
});
test('hot Fabric admission change limits new requests, never cancels existing calls or blocks control',async()=>{
 const system=createSystem(),pending=[];
 system.registerApi(apiContract('database.demo','Probe',{},'integer',{request:{},response:1}),()=>new Promise(resolve=>pending.push(resolve)));
 const a=system.invokeInternal('database.demo',{}),b=system.invokeInternal('database.demo',{});
 system.invokeInternal('fabric.limit.configure',{database:1,revision:0,confirm:true});
 assert.throws(()=>system.invokeInternal('database.demo',{}),code('BACKPRESSURE'));
 assert.equal(system.invokeInternal('fabric.limit.get',{}).limits.database,1);
 pending[0](1);assert.equal(await a,1);
 assert.throws(()=>system.invokeInternal('database.demo',{}),code('BACKPRESSURE'));
 pending[1](2);assert.equal(await b,2);
 const c=system.invokeInternal('database.demo',{});pending[2](3);assert.equal(await c,3);
});

test('P0: same-owner nested bridges reuse only a live private permit; unrelated requests stay bounded',async()=>{
 const tree=createModuleTree(manifest()),fabric=createFabric({tree,resolver:createAddressResolver(tree),limits:{database:1}});
 let release,entered;
 const hold=new Promise(r=>release=r),ready=new Promise(r=>entered=r);
 const first=fabric.dispatch('database.outer',async(_a,ctx)=>{
   const result=fabric.dispatch('database.inner',()=>42,{},ctx);
   entered();await hold;return result;
 },{},{traceId:'same'});
 await ready;
 assert.throws(()=>fabric.dispatch('database.inner',()=>1,{},{traceId:'same'}),code('BACKPRESSURE'));
 release();assert.equal(await first,42);
 assert.equal(fabric.stats().ports.find(p=>p.owner==='database').active,0);
});

test('P0: reserved IAM/DB admission remains available and abandoned edge permits expire safely',async()=>{
 let time=1000;const tree=createModuleTree(manifest()),events=[];
 const fabric=createFabric({tree,resolver:createAddressResolver(tree),limits:{database:4},edge:true,now:()=>time,audit:e=>events.push(e)});
 const releases=[];
 const old=Array.from({length:3},()=>fabric.dispatch('database.control.get',()=>new Promise(r=>releases.push(r)),{},{admissionLane:'normal',deadlineAt:2000}));
 assert.throws(()=>fabric.dispatch('database.control.get',()=>0,{},{admissionLane:'normal'}),code('BACKPRESSURE'));
 assert.equal(fabric.dispatch('database.iam.session',()=>1,{},{admissionLane:'identity'}),1);
 time=122001;
 let releaseCurrent;
 const current=fabric.dispatch('database.iam.session',()=>new Promise(r=>releaseCurrent=r),{},{admissionLane:'identity'});
 assert.equal(fabric.stats().ports.find(p=>p.owner==='database').active,1);
 for(const r of releases)r(9);
 for(const p of old)await assert.rejects(p,code('OUTCOME_UNKNOWN'));
 assert.equal(fabric.stats().ports.find(p=>p.owner==='database').active,1);
 assert.equal(fabric.stats().ports.find(p=>p.owner==='database').expired,3);
 releaseCurrent(7);assert.equal(await current,7);assert.equal(fabric.stats().ports.find(p=>p.owner==='database').active,0);
 assert.ok(events.some(e=>e.event==='fabric.permit.expired'));
});

test('P0: parallel sibling calls cannot borrow the same nested permit',async()=>{
 const tree=createModuleTree(manifest()),fabric=createFabric({tree,resolver:createAddressResolver(tree),limits:{database:1}});
 await fabric.dispatch('database.outer',async(_a,ctx)=>{
   let release;const one=fabric.dispatch('database.inner',()=>new Promise(r=>release=r),{},ctx);
   assert.throws(()=>fabric.dispatch('database.second',()=>2,{},ctx),{code:'BACKPRESSURE'});
   release(1);assert.equal(await one,1);
   assert.equal(fabric.dispatch('database.second',()=>2,{},ctx),2);
 },{});
 assert.equal(fabric.stats().ports.find(p=>p.owner==='database').active,0);
});

test('PR52 regression: storage reconciliation can use the reserved control slot while bulk reads are saturated',async()=>{
 const tree=createModuleTree(manifest()),fabric=createFabric({tree,resolver:createAddressResolver(tree),limits:{storage:4},edge:true});
 const releases=[];
 const bulk=Array.from({length:3},()=>fabric.dispatch('storage.index.page',()=>new Promise(r=>releases.push(r)),{}));
 assert.throws(()=>fabric.dispatch('storage.index.page',()=>1),code('BACKPRESSURE'));
 for(const op of ['storage.device.register','storage.delete.ack','storage.pointer.ack']){
   assert.equal(fabric.dispatch(op,()=>42),42);
 }
 for(const release of releases)release(1);await Promise.all(bulk);
 assert.equal(fabric.stats().ports.find(p=>p.owner==='storage').active,0);
});
