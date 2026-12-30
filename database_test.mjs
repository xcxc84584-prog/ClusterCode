import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createSystem} from './runtime/system.mjs';
import {installDatabase} from './modules/database/index.mjs';
import {createNeonControlPlane} from './providers/neon/neon-control.mjs';
import {createNeonAdapter} from './providers/neon/neon.mjs';
import {shardOf} from './dcam/address/routing.mjs';
import {openStateDirectory} from './infrastructure/persistence/state-file.mjs';
import {createDiagnosis} from './ui/diagnosis-core.mjs';

// Deterministic storage adapter exists ONLY in tests; production never imports it.
function fixtureAdapter(){
  const data=new Map(),backups=new Map(),failures=new Set();
  const rows=(n,s)=>{const k=n.group+':'+s;if(!data.has(k))data.set(k,new Map());return data.get(k);};
  const key=(ns,k)=>JSON.stringify([ns,k]);
  let block=null;
  return {data,backups,failures,hold(fn){block=fn;},capabilities:['health','managed-storage','transaction','snapshot','logical-backup','ttl','read-replica'],
    validate:async()=>({usedBytes:1024,capacityBytes:null}),health:async()=>({usedBytes:1024,capacityBytes:null}),
    async read(n,s,ns,k,now){if(failures.has(n.id))throw Object.assign(Error('down'),{code:'DATABASE_REQUEST_FAILED'});if(block)await block();const r=rows(n,s).get(key(ns,k));return r&&(r.expires===null||Number(r.expires)>now)?{value:structuredClone(r.value)}:null;},
    async write(n,s,ops){if(failures.has(n.id))throw Object.assign(Error('down'),{code:'DATABASE_REQUEST_FAILED'});const m=rows(n,s);for(const r of ops){const k=key(r.namespace,r.key);if(r.type==='delete')m.delete(k);else m.set(k,{namespace:r.namespace,key:r.key,value:structuredClone(r.value),expires:r.expires??null});}return {committed:true,count:ops.length};},
    async snapshot(n,s){if(failures.has(n.id))throw Error('down');return structuredClone([...rows(n,s).values()]);},
    async importShard(n,s,records){const m=rows(n,s);if(m.size)throw Error('not empty');for(const r of records)m.set(key(r.namespace,r.key),structuredClone(r));},
    async purge(n,now){let count=0;for(const [k,m] of data)if(k.startsWith(n.group+':'))for(const [id,r] of m)if(r.expires!==null&&Number(r.expires)<=now){m.delete(id);count++;}return count;},
    async saveBackup(n,id,manifest,payload){backups.set(n.group+id,structuredClone({manifest,payload}));},
    async loadBackup(n,id){return structuredClone(backups.get(n.group+id)??null);},
    async listBackups(){return [];},async deleteBackup(n,id){backups.delete(n.group+id);},async close(){}
  };
}
const token=Symbol(),isCode=code=>e=>e.code===code;
function setup({adapter=fixtureAdapter(),initial,persist,topologyStore,audit,now=Date.now}={}){
  const system=createSystem({authorize:k=>k===token?{id:'test',role:'admin'}:null});
  installDatabase(system,{adapter,initial,persist,topologyStore,audit,now});
  const cli=createDiagnosis({source:system.source(token)}),call=(op,args={})=>system.invokeInternal('database.'+op,args),source=system.source(token);
  const manage=(op,args={})=>source.execute({path:'diagnosis database '+op.replaceAll('.',' '),args});
  const rev=async()=> (await manage('topology.get')).revision;
  const change=async(op,args)=>manage(op,{...args,revision:await rev(),confirm:true});
  const add=async(id,cluster,group=id)=>{await change('node.register',{id,cluster,group,endpoint:id+'.neon.tech',credential:'DATABASE_URL_'+id.toUpperCase(),role:'primary'});await change('node.validate',{id});};
  return {system,cli,call,manage,change,add,adapter,rev};
}
test('empty clusters, real registry/CLI, permission checks, no data or invented capacity',async()=>{
  const f=setup();const list=await f.cli.execute('database cluster list');assert.equal(list.total,3);assert.ok(list.items.every(n=>n.nodes===0));
  assert.equal((await f.cli.execute('system api list -Module database -Limit 100')).total,48);
  assert.ok((await f.cli.execute('system api validate -Module database -Limit 100')).items.every(x=>x.valid));
  await assert.rejects(f.system.source(null).execute({path:'diagnosis database cluster list'}),isCode('PERMISSION_DENIED'));
  await assert.rejects(f.call('execute',{namespace:'test',key:'k',type:'put',value:1}),isCode('NO_ELIGIBLE_NODE'));
  assert.deepEqual(await f.call('metrics.query',{x:'time',y:'database.capacity.total',range:'1h'}),{points:[]});
  await f.add('nodea','DB02');assert.equal((await f.cli.execute('database node list -Cluster DB02')).total,1);
  assert.doesNotMatch(JSON.stringify(await f.manage('topology.get')),/DATABASE_URL_NODEA/);
  assert.deepEqual(await f.call('metrics.query',{x:'database.node',y:'database.capacity.used',range:'1h'}),{points:[{x:'nodea',y:1024}]});
  await assert.rejects(f.manage('node.drain',{id:'nodea',revision:0,confirm:true}),isCode('REVISION_CONFLICT'));
  await assert.rejects(f.manage('node.drain',{id:'nodea',revision:await f.rev()}),isCode('CONFIRM_REQUIRED'));f.cli.dispose();
});
test('DB02 pinned routes, isolated extensions, non-retry failure, verified migration and durable topology',async()=>{
  let state;const audit=[],f=setup({persist:(s,r)=>{assert.equal(state?.revision??0,r);state=s;},audit:e=>audit.push(e)});
  await f.add('nodea','DB02');await f.add('nodeb','DB02');await f.add('backup','DB03');
  const req={namespace:'app',key:'key',value:{x:1},type:'put'};
  await f.call('execute',req);const loc=await f.call('shard.locate',{namespace:req.namespace,key:req.key});assert.ok(loc.node);
  assert.deepEqual(await f.call('query',req),{found:true,value:{x:1}});
  const target=loc.node==='nodea'?'nodeb':'nodea';
  const ext={kind:'extension',id:'alpha',grants:['database.storage.write','database.storage.read']};
  await f.system.invokeExtension(ext,'database.storage.write',{key:'key',value:2});
  assert.equal((await f.system.invokeExtension(ext,'database.storage.read',{key:'key'})).value,2);
  assert.equal((await f.system.invokeExtension({...ext,id:'beta'},'database.storage.read',{key:'key'})).found,false);
  assert.throws(()=>f.system.invokeExtension(ext,'database.storage.read',{key:'key',namespace:'app'}),isCode('INVALID_REQUEST'));
  assert.throws(()=>f.system.invokeExtension(ext,'database.query',req),isCode('PERMISSION_DENIED'));
  const plan=await f.change('shard.migrate',{cluster:'DB02',shard:loc.shard,target});assert.equal(plan.sourceRetained,true);
  assert.equal((await f.call('shard.locate',{namespace:req.namespace,key:req.key})).node,target);
  f.adapter.failures.add(target);await assert.rejects(f.call('query',req),isCode('DATABASE_REQUEST_FAILED'));f.adapter.failures.delete(target);
  const reopened=setup({adapter:f.adapter,initial:state});await reopened.manage('node.health',{id:target});assert.equal((await reopened.call('query',req)).value.x,1);
  assert.ok(audit.some(e=>e.event==='database.write'));assert.doesNotMatch(JSON.stringify(audit),/\bkey\b/);f.cli.dispose();reopened.cli.dispose();
});
test('DB01 TTL and cleanup, invalid cross-shard transaction, bounded backpressure and reset safety',async()=>{
  let now=100000;const f=setup({now:()=>now});await f.add('cache','DB01');await f.add('db','DB02');
  const req={namespace:'app',key:'k',cluster:'DB01',type:'put',value:'temp',ttlMs:1000};await f.call('execute',req);
  assert.equal((await f.call('query',req)).value,'temp');now+=1000;assert.equal((await f.call('query',req)).found,false);assert.equal((await f.change('storage.purge',{id:'cache'})).deleted,1);
  const base={namespace:'app',key:'k',type:'put',value:1};await f.call('execute',base);
  let other='a';while(shardOf('app',other)===shardOf('app','k'))other+='a';
  await assert.rejects(f.call('transaction',{operations:[base,{...base,key:other}]}),isCode('CROSS_SHARD_TRANSACTION'));
  await f.change('routing.configure',{maxactive:1});let release;f.adapter.hold(()=>new Promise(r=>release=r));const pending=f.call('query',base);await assert.rejects(f.call('query',base),isCode('NODE_UNAVAILABLE'));await assert.rejects(f.change('node.drain',{id:'db'}),isCode('DATABASE_BUSY'));release();await pending;f.adapter.hold(null);
  const p=await f.cli.execute('system reset precise -Target database.metrics -DryRun');await f.cli.execute('system reset precise -Target database.metrics -Plan '+p.id+' -Revision '+p.revision+' -Confirm');
  assert.equal((await f.call('query',base)).value,1);f.cli.dispose();
});
test('DB03 backup verification, staged restore, corruption detection, deletion and no direct writes',async()=>{
  const f=setup();await f.add('primary','DB02');await f.add('archive','DB03');
  const req={namespace:'app',key:'key',value:{data:'record'},type:'put'};await f.call('execute',req);
  await f.add('restore','DB02');const loc=await f.call('shard.locate',{namespace:req.namespace,key:req.key});
  const b=await f.change('backup.create',{all:true,target:'archive'});assert.equal((await f.manage('backup.verify',{id:b.id})).verified,true);
  assert.equal((await f.change('backup.restore',{id:b.id,target:'restore',shard:loc.shard})).routeChanged,false);
  assert.equal((await f.call('shard.locate',{namespace:req.namespace,key:req.key})).node,'primary');
  await f.change('node.drain',{id:'primary'});
  await assert.rejects(f.change('backup.restore',{id:b.id,target:'restore',shard:loc.shard,activate:true}),isCode('CONFIRM_REQUIRED'));
  assert.equal((await f.change('backup.restore',{id:b.id,target:'restore',shard:loc.shard,activate:true,acceptdataloss:true})).routeChanged,true);
  assert.equal((await f.call('query',req)).value.data,'record');
  f.adapter.backups.get('archive'+b.id).payload[0].rows[0].value='corrupted';
  await assert.rejects(f.manage('backup.verify',{id:b.id}),isCode('CHECKSUM_MISMATCH'));
  await f.change('backup.delete',{id:b.id});assert.equal((await f.manage('backup.list')).total,0);
  await assert.rejects(f.call('execute',{...req,cluster:'DB03'}),isCode('PERMISSION_DENIED'));f.cli.dispose();
});
test('Neon adapter loads lazily, rejects unsafe or mismatched credentials, binds parameters, hides provider error',async()=>{
  let loaded=0;const statements=[],factory=()=>{const sql=()=>{};sql.query=(query,params)=>{statements.push({query,params});return Promise.resolve([{value:42}]);};sql.transaction=queries=>Promise.all(queries);return sql;};
  const a=createNeonAdapter({resolveSecret:()=> 'postgresql://u:secret@ep-example.neon.tech/db?sslmode=require',loadDriver:async()=>{loaded++;return {neon:factory};}});
  const n={endpoint:'ep-example.neon.tech',credential:'DATABASE_URL',role:'primary',group:'g'};
  assert.equal(loaded,0);await assert.rejects(a.read({...n,endpoint:'other.neon.tech'},1,'n','k',0),isCode('ENDPOINT_MISMATCH'));
  assert.equal((await a.read(n,1,'n',"x' OR true",0)).value,42);assert.ok(statements[0].query.includes('$3'));assert.ok(!statements[0].query.includes('OR true'));assert.equal(statements[0].params[2],"x' OR true");
  await a.write(n,1,[{namespace:'n',key:'x',type:'put',value:{x:1}}]);assert.equal(loaded,2);
  await assert.rejects(a.validate({...n,role:'replica'}),isCode('REPLICA_UNVERIFIED'));
  const bad=createNeonAdapter({resolveSecret:()=> 'postgresql://u:secret@ep-example.neon.tech/db',loadDriver:async()=>({neon:()=>({query:()=>{throw Error('secret');}})})});
  await assert.rejects(bad.read(n,1,'n','x',0),e=>e.code==='DATABASE_REQUEST_FAILED'&&!e.message.includes('secret'));
});
test('local topology persistence uses state directory CAS and no credential values',async()=>{
  const path=mkdtempSync(join(tmpdir(),'cluster-db-'));try{const state=openStateDirectory(path);const f=setup({...state.database});await f.add('primary','DB02');await state.close();const next=openStateDirectory(path);assert.equal(next.database.initial.nodes.primary.status,'online');assert.equal(next.database.initial.revision,2);assert.throws(()=>next.database.persist(next.database.initial,0),isCode('REVISION_CONFLICT'));await next.close();f.cli.dispose();}finally{rmSync(path,{recursive:true,force:true});}
});

test('1000 requests over multiple shards have bounded admission and correct results',async()=>{
  const f=setup();await f.add('a','DB02');await f.add('b','DB02');
  for(let i=0;i<1000;i++){await f.call('execute',{namespace:'load',key:'k'+i,value:i,type:'put'});}
  const topology=await f.manage('topology.get');assert.equal(new Set(Object.values(topology.shards)).size,2);
  for(let start=0;start<1000;start+=8){
    const results=await Promise.all(Array.from({length:Math.min(8,1000-start)},(_,i)=>f.call('query',{namespace:'load',key:'k'+(start+i)})));
    assert.ok(results.every((r,i)=>r.found&&r.value===start+i));
  }
  const status=await f.manage('routing.status');assert.equal(status.active,0);assert.ok(status.nodes.every(n=>n.observation.active===0));
  f.cli.dispose();
});

test('optional real Neon integration (explicit disposable database only)',{skip:process.env.CLUSTER_NEON_TEST!=='1'||!process.env.DATABASE_URL_TEST},async()=>{
  // Explicit opt-in: creates only the managed schema and a uniquely named test record
  // in the caller's disposable Neon database. No production connection fallback.
  const url=new URL(process.env.DATABASE_URL_TEST);
  const endpoint=url.hostname.replace(/-pooler(?=\.)/,'');
  const adapter=createNeonAdapter();
  const n={id:'neon-test',group:'cluster-code-integration',role:'primary',endpoint,credential:'DATABASE_URL_TEST'};
  const namespace='integration:'+crypto.randomUUID(),key='test',shard=shardOf(namespace,key);
  await adapter.validate(n);
  try{
    await adapter.write(n,shard,[{type:'put',namespace,key,value:{ok:true},expires:null}]);
    assert.deepEqual(await adapter.read(n,shard,namespace,key,Date.now()),{value:{ok:true}});
    const h=await adapter.health(n);assert.ok(Number.isFinite(h.usedBytes));assert.equal(h.capacityBytes,null);
  }finally{await adapter.write(n,shard,[{type:'delete',namespace,key}]);await adapter.close(n);}
});

test('capability differences are enforced and future contracts remain declared',async()=>{
  const f=setup();const base={capabilities:['health','managed-storage'],validate:async()=>({}),health:async()=>({}),read:async()=>null,write:async()=>({committed:true,count:1}),close:async()=>{}};
  await f.system.invokeInternal('database.provider.register',{id:'minimal',adapter:base});
  const meta={id:'minimal-db',cluster:'DB02',group:'minimal-group',endpoint:'minimal.example',credential:'DATABASE_URL_MINIMAL',provider:'minimal'};
  await f.change('node.register',meta);await f.change('node.validate',{id:meta.id});
  await assert.rejects(f.change('node.register',{...meta,id:'cache',cluster:'DB01',endpoint:'cache.example',group:'cache-group'}),isCode('CAPABILITY_UNAVAILABLE'));
  await assert.rejects(f.manage('provider.discover',{id:meta.id}),isCode('CAPABILITY_UNAVAILABLE'));
  const caps=await f.manage('provider.describe',{id:'minimal'});assert.equal(caps.capabilities.find(c=>c.id==='snapshot').status,'unavailable');
  await assert.rejects(f.system.invokeInternal('database.provider.register',{id:'bad',adapter:{...base,capabilities:[...base.capabilities,'snapshot']}}),isCode('INVALID_ADAPTER'));
  const declared=await f.cli.execute('system api list -Module database -Status declared -Limit 100');assert.equal(declared.total,5);
  assert.throws(()=>f.system.invokeInternal('database.coordinator.lease.acquire',{}),isCode('SERVICE_UNAVAILABLE'));
  assert.throws(()=>f.call('shard.locate',{namespace:'n',key:'k',unexpected:true}),isCode('INVALID_REQUEST'));
  f.cli.dispose();
});

test('topology commit ambiguity fails closed until authoritative reload',async()=>{
  let saved,failNext=false;
  const topologyStore={mode:'single-writer',durable:true,load:()=>saved,compareAndSwap(next,expected){assert.equal(saved?.revision??0,expected);saved=structuredClone(next);if(failNext){failNext=false;throw Object.assign(Error('uncertain result'),{code:'STATE_WRITE_FAILED'});}}};
  const f=setup({topologyStore});await f.add('primary','DB02');
  const input={namespace:'test',key:'k',type:'put',value:1};
  failNext=true;await assert.rejects(f.call('execute',input),isCode('STATE_WRITE_FAILED'));
  assert.equal((await f.manage('topology.status')).faulted,true);
  await assert.rejects(f.call('query',{namespace:'test',key:'other'}),isCode('TOPOLOGY_FAULTED'));
  await assert.rejects(f.call('execute',input),isCode('TOPOLOGY_FAULTED'));
  const reload=await f.change('topology.reload',{});assert.equal(reload.faulted,false);assert.equal(reload.revision,saved.revision);
  await f.manage('node.health',{id:'primary'});
  assert.equal((await f.call('query',input)).found,false);
  await f.call('execute',input);assert.equal((await f.call('query',input)).value,1);
  assert.throws(()=>setup({topologyStore:{...topologyStore,mode:'distributed'}}),isCode('INVALID_TOPOLOGY_STORE'));f.cli.dispose();
});

test('backup uncertain create/delete can reconcile and manifest tampering is detected',async()=>{
  const adapter=fixtureAdapter(),save=adapter.saveBackup,del=adapter.deleteBackup;let createFail=true,deleteFail=true;
  adapter.saveBackup=async(...args)=>{await save(...args);if(createFail){createFail=false;throw Object.assign(Error('unknown commit'),{code:'DATABASE_REQUEST_FAILED'});}};
  adapter.deleteBackup=async(...args)=>{await del(...args);if(deleteFail){deleteFail=false;throw Object.assign(Error('unknown commit'),{code:'DATABASE_REQUEST_FAILED'});}};
  const f=setup({adapter});await f.add('primary','DB02');await f.add('archive','DB03');await f.call('execute',{namespace:'test',key:'k',type:'put',value:1});
  await assert.rejects(f.change('backup.create',{all:true,target:'archive'}),isCode('DATABASE_REQUEST_FAILED'));
  const [b]=(await f.manage('backup.list')).items;assert.equal(b.status,'pending');
  await assert.rejects(f.manage('backup.verify',{id:b.id}),isCode('BACKUP_NOT_READY'));
  assert.equal((await f.change('backup.reconcile',{id:b.id})).status,'ready');
  const m=adapter.backups.get('archive'+b.id);m.manifest.topology.revision++;
  await assert.rejects(f.manage('backup.verify',{id:b.id}),isCode('CHECKSUM_MISMATCH'));m.manifest.topology.revision--;
  assert.equal((await f.manage('backup.verify',{id:b.id})).verified,true);
  await assert.rejects(f.change('backup.delete',{id:b.id}),isCode('DATABASE_REQUEST_FAILED'));
  assert.equal((await f.manage('backup.list')).items[0].status,'deleting');
  assert.equal((await f.change('backup.reconcile',{id:b.id})).status,'removed');
  assert.equal((await f.manage('backup.list')).total,0);f.cli.dispose();
});

test('retention plan protects newest backup and only applies confirmed eligible IDs',async()=>{
  let time=3600000;const f=setup({now:()=>time});await f.add('primary','DB02');await f.add('archive','DB03');
  await f.call('execute',{namespace:'test',key:'k',type:'put',value:1});const a=await f.change('backup.create',{all:true});
  time+=7200000;await f.manage('node.health',{id:'primary'});await f.manage('node.health',{id:'archive'});
  const b=await f.change('backup.create',{all:true});
  await f.change('backup.policy.configure',{keep:1,maxagehours:1,intervalminutes:5});
  const plan=await f.manage('backup.maintenance.plan');assert.deepEqual(plan.deleteCandidates,[a.id]);assert.equal(plan.fullBackupDue,false);
  await assert.rejects(f.change('backup.retention.apply',{id:[b.id]}),isCode('INVALID_TARGET'));
  const latest=f.adapter.backups.get('archive'+b.id);latest.manifest.topology.revision++;
  await assert.rejects(f.change('backup.retention.apply',{id:[a.id]}),isCode('CHECKSUM_MISMATCH'));latest.manifest.topology.revision--;
  const done=await f.change('backup.retention.apply',{id:[a.id]});assert.deepEqual(done.deleted,[a.id]);assert.equal((await f.manage('backup.list')).items[0].id,b.id);f.cli.dispose();
});

test('Neon read-only control plane verifies actual replica membership without network',async()=>{
  const calls=[],endpoints=[{id:'ep-a',project_id:'project-a',branch_id:'br-a',host:'ep-a.neon.tech',type:'read_write',secret:'ignored'},{id:'ep-b',project_id:'project-a',branch_id:'br-a',host:'ep-b.neon.tech',type:'read_only'}];
  const cp=createNeonControlPlane({resolveKey:()=> 'test-key',fetcher:async(url,options)=>{calls.push({url,options});return {ok:true,json:async()=>({endpoints})};}});
  const primary={group:'g',project:'project-a',branch:'br-a',compute:'ep-a',endpoint:'ep-a.neon.tech',role:'primary'};
  const replica={...primary,compute:'ep-b',endpoint:'ep-b.neon.tech',role:'replica'};
  assert.equal(await cp.verifyReplica(replica,primary),true);assert.equal(calls[0].options.method,'GET');assert.equal(calls[0].options.redirect,'error');
  assert.doesNotMatch(JSON.stringify(await cp.discoverTopology(primary)),/secret|test-key/);
  endpoints[1].branch_id='br-other';assert.equal(await cp.verifyReplica(replica,primary),false);
  const absent=createNeonControlPlane({resolveKey:()=>undefined,fetcher:()=>assert.fail('must not call network')});
  await assert.rejects(absent.discoverTopology(primary),isCode('CONTROL_PLANE_UNCONFIGURED'));
});

test('metrics API supports cluster filters and returns no synthetic unavailable points',async()=>{
  const f=setup();await f.add('a','DB01');await f.add('b','DB02');
  await f.call('execute',{cluster:'DB01',namespace:'app',key:'one',type:'put',value:1,ttlMs:1000});
  await f.call('execute',{cluster:'DB02',namespace:'app',key:'two',type:'put',value:2});
  const q=await f.manage('metrics.query',{x:'database.node',y:'database.request.count',range:'1h',cluster:'DB02'});
  assert.deepEqual(q.points,[{x:'b',y:1}]);
  assert.deepEqual((await f.manage('metrics.query',{x:'database.node',y:'database.replication.lag',range:'1h'})).points,[]);
  assert.equal((await f.manage('metrics.describe')).sampleLimit,2000);f.cli.dispose();
});

test('rebalance plan is bounded, revisioned, and does not change pinned routes',async()=>{
  const f=setup();await f.add('a','DB02');for(let i=0;i<20;i++)await f.call('execute',{namespace:'rebalance',key:'x'+i,type:'put',value:i});
  await f.add('b','DB02');const before=await f.manage('topology.get');
  const plan=await f.manage('shard.rebalance.plan',{cluster:'DB02',limit:5});assert.equal(plan.proposals.length,5);assert.ok(plan.proposals.every(p=>p.source==='a'&&p.target==='b'));assert.equal(plan.revision,before.revision);
  assert.deepEqual((await f.manage('topology.get')).shards,before.shards);f.cli.dispose();
});

test('Neon deployment preflights distinct endpoints and binds through durable database API',async()=>{
  const {neonNodes,bindNeon}=await import('./scripts/register-neon.mjs');
  const env={DATABASE_URL:'postgresql://u:p@db-a-pooler.neon.tech/db?sslmode=require',DATABASE_URL_2:'postgresql://u:p@db-b.neon.tech/db?sslmode=require',DATABASE_URL_3:'postgresql://u:p@db-c.neon.tech/db?sslmode=require'};
  const nodes=neonNodes(env);assert.equal(nodes[0].endpoint,'db-a.neon.tech');
  assert.throws(()=>neonNodes({...env,DATABASE_URL_2:env.DATABASE_URL}),/distinct/);
  assert.throws(()=>neonNodes({...env,CLUSTER_EXPECTED_DB01_ENDPOINT:'wrong.neon.tech'}),/Unexpected/);
  const path=mkdtempSync(join(tmpdir(),'cluster-neon-bind-')),adapter=fixtureAdapter();
  try{
    let state=openStateDirectory(path);
    try{
      const result=await bindNeon({state,nodes,adapter,verify:true});
      assert.equal(result.total,3);assert.ok(result.items.every(n=>n.nodes===1&&n.healthy===1));
    }finally{await state.close();}
    state=openStateDirectory(path);
    try{
      assert.equal(Object.keys(state.database.initial.backups).length,0);
      const result=await bindNeon({state,nodes,adapter});
      assert.ok(result.items.every(n=>n.nodes===1&&n.healthy===1));
      await assert.rejects(bindNeon({state,nodes:neonNodes({...env,DATABASE_URL:'postgresql://u:p@wrong.neon.tech/db'}),adapter}),/binding differs/);
    }finally{await state.close();}
  }finally{rmSync(path,{recursive:true,force:true});}
});

test('scoped migration excludes its shard, permits other shards and DB01; failure releases lock',async()=>{
 const adapter=fixtureAdapter(),original=adapter.snapshot;let hook;adapter.snapshot=(...args)=>hook?hook(...args):original(...args);const f=setup({adapter});
 await f.add('cache','DB01');await f.add('primary','DB02');await f.add('target','DB02');
 const ns='isolated',key='moving';let other='other';while(shardOf(ns,other)===shardOf(ns,key))other+='x';
 const request={namespace:ns,key,type:'put',value:1},otherReq={...request,key:other,value:2},cache={...request,cluster:'DB01',ttlMs:60000};
 await f.call('execute',request);await f.call('execute',otherReq);await f.call('execute',cache);
 const shard=await f.call('shard.locate',{namespace:ns,key}),target=shard.node==='primary'?'target':'primary';
 let release,started;const entered=new Promise(r=>started=r);
 hook=async(n,s)=>{if(n.id===shard.node&&s===shard.shard){started();await new Promise(r=>release=r);}return original(n,s);};
 const pending=f.change('shard.migrate',{cluster:'DB02',shard:shard.shard,target});await entered;
 assert.deepEqual((await f.call('routing.status')).maintenanceScopes,['DB02:'+shard.shard]);
 await assert.rejects(f.call('query',request),isCode('DATABASE_BUSY'));
 await assert.rejects(f.call('execute',request),isCode('DATABASE_BUSY'));
 assert.equal((await f.call('query',cache)).value,1);
 assert.equal((await f.call('query',otherReq)).value,2);
 // Concurrent creation in an unrelated shard must survive the migration commit.
 let fresh='fresh';while([shardOf(ns,key),shardOf(ns,other)].includes(shardOf(ns,fresh)))fresh+='x';
 await f.call('execute',{...request,key:fresh,value:3});
 release();await pending;
 assert.equal((await f.call('query',{namespace:ns,key:fresh})).value,3);
 assert.equal((await f.call('query',request)).value,1);
 const next=await f.call('shard.locate',{namespace:ns,key});
 hook=async()=>{throw Error('injected outage');};
 await assert.rejects(f.change('shard.migrate',{cluster:'DB02',shard:next.shard,target:shard.node}),/injected outage/);
 assert.equal((await f.call('routing.status')).maintenance,false);
 assert.equal((await f.call('query',request)).value,1);
 f.cli.dispose();
});

test('eventual DB02 reads fall back only to their pinned group primary after replica failure',async()=>{
 const audit=[],f=setup({audit:e=>audit.push(e)});await f.add('primary','DB02','groupa');await f.add('unrelated','DB02','groupb');
 const req={namespace:'fallback',key:'value',type:'put',value:42};await f.call('execute',req);
 const route=await f.call('shard.locate',{namespace:req.namespace,key:req.key}),primary=route.node,group=primary==='primary'?'groupa':'groupb';
 await f.change('node.register',{id:'replica',cluster:'DB02',group,endpoint:'replica.neon.tech',credential:'DATABASE_URL_REPLICA',role:'replica'});
 await f.change('node.validate',{id:'replica'});
 f.adapter.failures.add('replica');
 assert.equal((await f.call('query',{...req,consistency:'eventual'})).value,42);
 assert.ok(audit.some(e=>e.event==='database.read.fallback'&&e.target===primary&&typeof e.traceId==='string'));
 const count=audit.filter(e=>e.event==='database.read.fallback').length;
 f.adapter.failures.add(primary);
 await assert.rejects(f.call('query',{...req,consistency:'strong'}),isCode('DATABASE_REQUEST_FAILED'));
 assert.equal(audit.filter(e=>e.event==='database.read.fallback').length,count);
 await assert.rejects(f.call('execute',req),isCode('DATABASE_REQUEST_FAILED'));f.cli.dispose();
});

test('provider availability is isolated when a persisted provider is not mounted after restart',async()=>{
 let saved;const f=setup({persist:s=>saved=s});await f.add('primary','DB02');
 await f.call('provider.register',{id:'alternate',adapter:fixtureAdapter()});
 await f.change('node.register',{id:'alternate',cluster:'DB02',provider:'alternate',group:'alternate',endpoint:'alternate.example.net',credential:'DATABASE_URL_ALTERNATE',role:'primary'});
 await f.change('node.validate',{id:'alternate'});
 // Force a real pinned address on the alternate adapter, then leave it unmounted.
 await f.change('node.drain',{id:'primary'});
 const old={namespace:'provider-test',key:'old',type:'put',value:1};await f.call('execute',old);
 assert.equal((await f.call('shard.locate',{namespace:old.namespace,key:old.key})).node,'alternate');
 const next=setup({initial:saved,adapter:f.adapter});
 await next.change('node.validate',{id:'primary'});
 let key='new';while(shardOf(old.namespace,key)===shardOf(old.namespace,old.key))key+='x';
 await next.call('execute',{...old,key,value:2});
 assert.equal((await next.call('query',{namespace:old.namespace,key})).value,2);
 await assert.rejects(next.call('query',{namespace:old.namespace,key:old.key}),isCode('NODE_UNAVAILABLE'));
 f.cli.dispose();next.cli.dispose();
});
