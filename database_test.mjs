import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createSystem} from './backend/system.mjs';
import {installDatabase} from './backend/database/index.mjs';
import {createNeonAdapter} from './backend/database/neon.mjs';
import {shardOf} from './backend/database/routing.mjs';
import {openStateDirectory} from './backend/state-file.mjs';
import {createDiagnosis} from './ui/diagnosis-core.mjs';

// Deterministic storage adapter exists ONLY in tests; production never imports it.
function fixtureAdapter(){
  const data=new Map(),backups=new Map(),failures=new Set();
  const rows=(n,s)=>{const k=n.group+':'+s;if(!data.has(k))data.set(k,new Map());return data.get(k);};
  const key=(ns,k)=>JSON.stringify([ns,k]);
  let block=null;
  return {data,backups,failures,hold(fn){block=fn;},capabilities:['transaction'],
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
function setup({adapter=fixtureAdapter(),initial,persist,audit,now=Date.now}={}){
  const system=createSystem({authorize:k=>k===token?{id:'test',role:'admin'}:null});
  installDatabase(system,{adapter,initial,persist,audit,now});
  const cli=createDiagnosis({source:system.source(token)}),call=(op,args={})=>system.invokeInternal('database.'+op,args),source=system.source(token);
  const manage=(op,args={})=>source.execute({path:'diagnosis database '+op.replaceAll('.',' '),args});
  const rev=async()=> (await manage('topology.get')).revision;
  const change=async(op,args)=>manage(op,{...args,revision:await rev(),confirm:true});
  const add=async(id,cluster,group=id)=>{await change('node.register',{id,cluster,group,endpoint:id+'.neon.tech',credential:'DATABASE_URL_'+id.toUpperCase(),role:'primary'});await change('node.validate',{id});};
  return {system,cli,call,manage,change,add,adapter,rev};
}
test('empty clusters, real registry/CLI, permission checks, no data or invented capacity',async()=>{
  const f=setup();const list=await f.cli.execute('database cluster list');assert.equal(list.total,3);assert.ok(list.items.every(n=>n.nodes===0));
  assert.equal((await f.cli.execute('system api list -Module database -Limit 100')).total,31);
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
  await f.call('execute',req);const loc=await f.call('shard.locate',req);assert.ok(loc.node);
  assert.deepEqual(await f.call('query',req),{found:true,value:{x:1}});
  const target=loc.node==='nodea'?'nodeb':'nodea';
  const ext={kind:'extension',id:'alpha',grants:['database.storage.write','database.storage.read']};
  await f.system.invokeExtension(ext,'database.storage.write',{key:'key',value:2});
  assert.equal((await f.system.invokeExtension(ext,'database.storage.read',{key:'key'})).value,2);
  assert.equal((await f.system.invokeExtension({...ext,id:'beta'},'database.storage.read',{key:'key'})).found,false);
  assert.throws(()=>f.system.invokeExtension(ext,'database.storage.read',{key:'key',namespace:'app'}),isCode('INVALID_REQUEST'));
  assert.throws(()=>f.system.invokeExtension(ext,'database.query',req),isCode('PERMISSION_DENIED'));
  const plan=await f.change('shard.migrate',{cluster:'DB02',shard:loc.shard,target});assert.equal(plan.sourceRetained,true);
  assert.equal((await f.call('shard.locate',req)).node,target);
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
  await f.add('restore','DB02');const loc=await f.call('shard.locate',req);
  const b=await f.change('backup.create',{all:true,target:'archive'});assert.equal((await f.manage('backup.verify',{id:b.id})).verified,true);
  assert.equal((await f.change('backup.restore',{id:b.id,target:'restore',shard:loc.shard})).routeChanged,false);
  assert.equal((await f.call('shard.locate',req)).node,'primary');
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
  const path=mkdtempSync(join(tmpdir(),'cluster-db-'));try{const state=openStateDirectory(path);const f=setup({...state.database});await f.add('primary','DB02');state.close();const next=openStateDirectory(path);assert.equal(next.database.initial.nodes.primary.status,'online');assert.equal(next.database.initial.revision,2);assert.throws(()=>next.database.persist(next.database.initial,0),isCode('REVISION_CONFLICT'));next.close();f.cli.dispose();}finally{rmSync(path,{recursive:true,force:true});}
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
