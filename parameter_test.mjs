import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createSystem} from './runtime/system.mjs';
import {installParameters} from './dcam/control/parameter-system.mjs';
import {installDatabaseProfile as installDatabase} from './runtime/database-profile.mjs';
import {openStateDirectory} from './infrastructure/persistence/state-file.mjs';
import {createDiagnosis} from './ui/diagnosis-core.mjs';
import {createCoordinator,emptyTopology} from './modules/database/coordinator.mjs';
import {shardOf} from './dcam/address/routing.mjs';
const token=Symbol(),code=c=>e=>e.code===c;
function setup(state={},now=Date.now){
 const system=createSystem({...state,authorize:t=>t===token?{id:'admin',role:'admin'}:null});
 const parameters=installParameters(system,{...state.parameters,now,intervalMs:0});
 const database=installDatabase(system,{...state.database,parameters,now});
 const cli=createDiagnosis({source:system.source(token)});
 return {system,parameters,database,cli,call:(op,args={})=>system.invokeInternal(op,args)};
}
test('parameter CLI uses owner revisions, supports wildcard inspection and protected writes',async()=>{
 const f=setup();try{
 const all=await f.cli.execute('parameter list -Module database');assert.equal(all.total,9);
 assert.equal((await f.cli.execute('parameter describe -Id database.routing.*')).total,6);
 const set=await f.cli.execute('parameter set -Id database.routing.maxActive -Value 32 -Revision 0 -Confirm');assert.equal(set.values['database.routing.maxActive'],32);
 assert.equal((await f.call('database.routing.status')).config.maxActive,32);
 await assert.rejects(f.cli.execute('parameter set -Id database.routing.maxActive -Value 99 -Revision 1 -Confirm'),code('INVALID_VALUE'));
 await assert.rejects(f.cli.execute('parameter set -Id database.routing.maxActive -Value 16 -Revision 0 -Confirm'),code('REVISION_CONFLICT'));
 await assert.rejects(f.cli.execute('parameter set -Id database.routing.maxActive,database.backup.keep -Value 4 -Revision 1 -Confirm'),code('CROSS_OWNER_BATCH'));
 await assert.rejects(f.system.source(null).execute({path:'diagnosis parameter list',args:{}}),code('PERMISSION_DENIED'));
 const plan=await f.cli.execute('system reset precise -Target parameter.database.routing.maxactive -DryRun');
 const job=await f.cli.execute('system reset precise -Target parameter.database.routing.maxactive -Plan '+plan.id+' -Revision '+plan.revision+' -Confirm');assert.equal(job.status,'completed');
 assert.equal((await f.call('database.routing.status')).config.maxActive,8);
 const map=JSON.stringify({'database.routing.maxActive':12,'database.routing.maxFailures':5});
 assert.equal((await f.call('parameter.validate',{value:map})).valid,true);
 const version=(await f.call('database.routing.status')).revision;
 const imported=await f.call('parameter.import',{value:map,revision:version,confirm:true});assert.equal(imported.values['database.routing.maxActive'],12);assert.equal(imported.values['database.routing.maxFailures'],5);
 assert.equal((await f.call('parameter.export',{id:['database.routing.*']})).total,6);
 const internalPlan=await f.call('system.reset.global',{dryrun:true});assert.equal(internalPlan.scope,'global');
 }finally{f.cli.dispose();await f.parameters.close();await f.database.close();}
});
test('persisted schedule survives restart, applies through owner API and is not replayed',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'cc-parameter-'));let now=Date.parse('2030-01-01T00:00:00Z'),state=openStateDirectory(dir),f=setup(state,()=>now);
 try{
 const p=await f.cli.execute('parameter schedule -Id database.routing.maxActive -Value 16 -At 2030-01-01T00:01:00Z -Revision 0 -Confirm');
 assert.equal(p.job.status,'pending');await f.parameters.tick();assert.equal((await f.call('database.routing.status')).config.maxActive,8);
 await f.parameters.close();await f.database.close();await state.close();
 state=openStateDirectory(dir);f=setup(state,()=>now);now+=60000;await f.parameters.tick();
 assert.equal((await f.call('database.routing.status')).config.maxActive,16);
 assert.equal((await f.cli.execute('parameter schedule list')).items[0].status,'completed');
 const rev=(await f.call('database.routing.status')).revision;await f.parameters.tick();assert.equal((await f.call('database.routing.status')).revision,rev);
 }finally{await f.parameters.close();await f.database.close();await state.close();rmSync(dir,{recursive:true,force:true});}
});
test('128 healthy test nodes remain eligible; full node admits delete but rejects put',async()=>{
 let now=0;const topo=emptyTopology(),adapter={capabilities:['health','managed-storage'],health:async()=>({usedBytes:1,capacityBytes:10}),read:async()=>null,write:async()=>({committed:true,count:1}),close:async()=>{}};
 for(let i=0;i<128;i++){const id='n'+i;topo.nodes[id]={id,cluster:'DB02',provider:'neon',group:id,endpoint:id+'.neon.tech',credential:'DATABASE_URL_'+i,role:'primary',status:'online'};}
 const c=createCoordinator({initial:topo,adapters:{requireCapabilities:()=>adapter},now:()=>now});
 for(let i=0;i<100;i++){now+=5000;await c.refreshDue();}
 assert.equal(c.operations['cluster.list']({}).items.find(x=>x.id==='DB02').eligible,128);
 const mini=emptyTopology();mini.nodes.n0=topo.nodes.n0;mini.shards['DB02:'+shardOf('app','x')]='n0';
 const f=createCoordinator({initial:mini,adapters:{requireCapabilities:()=>({...adapter,health:async()=>({usedBytes:10,capacityBytes:10})})},now:()=>now});
 await f.operations['node.health']({id:'n0'});assert.equal((await f.operations.execute({namespace:'app',key:'x',type:'delete'})).committed,true);
 await assert.rejects(f.operations.execute({namespace:'app',key:'x',type:'put',value:1}),code('NODE_UNAVAILABLE'));
});
test('scheduler retries only pre-commit busy, cancellation prevents application',async()=>{
 let now=Date.parse('2030-01-01T00:00:00Z'),attempts=0,revision=0,value=1;
 const system=createSystem(),p=installParameters(system,{now:()=>now,intervalMs:0});
 p.register('test.config',{contracts:[{id:'test.config.size',defaultValue:1,validate:v=>Number.isInteger(v)&&v>0}],read:()=>({revision,values:{'test.config.size':value}}),apply:(patch)=>{if(++attempts===1)throw Object.assign(Error('busy'),{code:'DATABASE_BUSY'});value=patch['test.config.size'];return {revision:++revision,values:patch};}});
 const create=(val,rev)=>system.invokeInternal('parameter.schedule',{id:['test.config.size'],value:String(val),at:'2030-01-01T00:01:00Z',revision:rev,confirm:true});
 try{
  const first=await create(2,0),second=await create(3,first.revision);
  await system.invokeInternal('parameter.schedule.cancel',{id:second.job.id,revision:second.revision,confirm:true});
  now+=60000;await p.tick();assert.equal(attempts,1);assert.equal(value,1);
  assert.equal((await system.invokeInternal('parameter.schedule.list',{})).items.find(j=>j.id===first.job.id).status,'pending');
  now+=2000;await p.tick();assert.equal(value,2);assert.equal(attempts,2);
  const jobs=(await system.invokeInternal('parameter.schedule.list',{})).items;assert.equal(jobs.find(j=>j.id===first.job.id).status,'completed');assert.equal(jobs.find(j=>j.id===second.job.id).status,'cancelled');
 }finally{await p.close();}
});
test('Fabric port policy is CLI-schedulable, persists across restart and keeps control available',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'fabric-policy-'));let now=Date.parse('2032-01-01T00:00:00Z'),state=openStateDirectory(dir),f=setup(state,()=>now);
 try{
  f.system.registerFabricParameters(f.parameters);
  assert.equal((await f.cli.execute('parameter list -Module fabric')).total,2);
  await f.cli.execute('fabric limit configure -Database 1 -Revision 0 -Confirm');
  assert.equal((await f.cli.execute('fabric limit get')).limits.database,1);
  await assert.rejects(f.cli.execute('fabric limit configure -Database 2 -Revision 0 -Confirm'),code('REVISION_CONFLICT'));
  await f.cli.execute('parameter schedule -Id fabric.port.database -Value 4 -At 2032-01-01T00:01:00Z -Revision 0 -Confirm');
  await f.parameters.close();await f.database.close();await state.close();
  state=openStateDirectory(dir);f=setup(state,()=>now);f.system.registerFabricParameters(f.parameters);
  assert.equal((await f.cli.execute('fabric limit get')).limits.database,1);
  now+=60000;await f.parameters.tick();
  assert.equal((await f.cli.execute('fabric limit get')).limits.database,4);
  const rows=await f.cli.execute('parameter get -Id fabric.port.database');
  assert.equal(rows.items[0].effectiveValue,4);
  await assert.rejects(f.cli.execute('parameter set -Id database.routing.healthMaxAge -Value 1000 -Revision 0 -Confirm'),code('INVALID_VALUE'));
 }finally{f.cli.dispose();await f.parameters.close();await f.database.close();await state.close();rmSync(dir,{recursive:true,force:true});}
});
