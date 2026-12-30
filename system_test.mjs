import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {once} from 'node:events';
import {createSystem} from './backend/system.mjs';
import {createAdminWeb} from './backend/admin-web.mjs';
import {openStateDirectory} from './backend/state-file.mjs';
import {apiContract} from './ui/api-contract.mjs';
import {createDiagnosis} from './ui/diagnosis-core.mjs';
import {createCommandRegistry} from './ui/diagnosis-command.mjs';
import {createDataRegistry} from './ui/diagnosis-data.mjs';
import {createAgentIndex} from './ui/agent-index.mjs';
import {createRoomStore} from './ui/room-store.mjs';
import {createLogger} from './ui/logger.mjs';

const admin=Symbol(),make=opts=>createSystem({...opts,authorize:auth=>auth===admin?{id:'operator',role:'admin'}:null});
const code=name=>e=>e.code===name;
function fixture(){const system=make();return {system,cli:createDiagnosis({source:system.source(admin)})};}

test('multi-level commands, mixed filters, pagination, examples, unavailable declarations, and offline authorization',async()=>{
  const {system,cli}=fixture();
  assert.match(await cli.execute('help system api identity'),/set/);
  assert.deepEqual(cli.complete('system api identity s'),['set']);
  const list=await cli.execute('system api list -Id agent.*,logger.* -Limit 2');
  assert.equal(list.items.length,2);assert.ok(list.nextCursor);
  assert.equal(list.items[0].status,'declared');
  const next=await cli.execute('system api list -Id agent.*,logger.* -Limit 2 -Cursor '+list.nextCursor);
  assert.notEqual(next.items[0].id,list.items[0].id);
  const detailed=await cli.execute('system api describe -Id logger.stats,agent.get -Full');
  assert.equal(detailed.total,2);assert.ok(detailed.items.every(c=>c.examples[0].response!==undefined&&c.request));
  assert.equal((await cli.execute('system api example -Id logger.stats')).items.length,1);
  assert.equal((await cli.execute('system api list -Module database')).total,0);
  await assert.rejects(createDiagnosis().execute('system api list'),code('SOURCE_UNAVAILABLE'));
  await assert.rejects(system.source(null).execute({path:'diagnosis system api list',args:{}}),code('PERMISSION_DENIED'));
  await assert.rejects(system.source(admin).execute({path:'diagnosis system api list',args:{role:'admin'}}),code('INVALID_REQUEST'));
  await assert.rejects(cli.execute('system api identity get -Id logger.stats,does.not.exist'),code('UNKNOWN_API'));
  cli.dispose();
});
test('identity updates are revision checked, exact, atomic, persisted and rechecked on every extension call',async()=>{
  let written;const system=make({persist:(next,expected)=>{assert.equal(expected,written?.revision??0);written=next;}});
  const cli=createDiagnosis({source:system.source(admin)});
  const principal={kind:'extension',id:'ext',grants:['system.api.available']};
  assert.throws(()=>system.invokeExtension(principal,'system.api.available',{}),code('PERMISSION_DENIED'));
  await assert.rejects(cli.execute('system api identity set -Id system.api.available,logger.emit -Type mapi -Revision 0 -Confirm'),code('IDENTITY_LOCKED'));
  assert.equal(written,undefined);
  await assert.rejects(cli.execute('system api identity set -Id system.api.* -Type mapi -Revision 0 -Confirm'),code('INVALID_TARGET'));
  await assert.rejects(cli.execute('system api identity set -Id system.api.available -Type mapi -Revision 0'),code('CONFIRM_REQUIRED'));
  const changed=await cli.execute('system api identity set -Id system.api.available -Type mapi -Revision 0 -Confirm');
  assert.equal(changed.revision,1);
  assert.equal(system.invokeExtension(principal,'system.api.available',{}).items[0].id,'system.api.available');
  assert.throws(()=>system.invokeExtension({...principal,grants:[]},'system.api.available',{}),code('PERMISSION_DENIED'));
  await assert.rejects(cli.execute('system api identity reset -Id system.api.available -Revision 0 -Confirm'),code('REVISION_CONFLICT'));
  const reopened=make({initial:written});
  assert.equal(reopened.invokeExtension(principal,'system.api.available',{}).total,1);
  await cli.execute('system api identity reset -Id system.api.available -Revision 1 -Confirm');
  assert.throws(()=>system.invokeExtension(principal,'system.api.available',{}),code('PERMISSION_DENIED'));
  cli.dispose();
});
test('trusted registration binds only real services; metadata dependency and old lease tests',async()=>{
  const {system,cli}=fixture();
  const c=apiContract('example.read','Read',{},'number',{request:{},response:1},{allowedIdentities:['sapi','mapi'],dependencies:['example.missing']});
  const drop=system.registerApi(c);
  assert.equal((await cli.execute('system api validate -Id example.read')).items[0].valid,false);
  const handler=()=>{return 1;};
  const unbind=system.bindApi(c.id,handler);
  assert.equal((await cli.execute('system api status -Id example.read')).items[0].status,'active');
  unbind();const current=system.bindApi(c.id,handler);unbind();
  assert.equal((await cli.execute('system api status -Id example.read')).items[0].status,'active');
  current();drop();
  assert.equal((await cli.execute('system api list -Id example.read')).total,0);
  const registry=createCommandRegistry(),command={path:'diagnosis example nested test run',params:[],run:()=>1};
  const first=registry.register(command);first();registry.register(command);first();
  assert.equal(await registry.execute(command.path),1);
  const data=createDataRegistry([]),def={id:'example.x',label:'Example',kind:'number',dataset:'example',grain:['time']};
  const old=data.register(def);old();data.register(def);old();assert.ok(data.get(def.id));cli.dispose();
});
test('precise, partial and global reset previews, dependencies, one-use and authorization',async()=>{
  const {system,cli}=fixture();
  const order=[];system.registerReset({id:'sample.first',module:'sample',description:'A',scopes:['precise','partial','global']},()=>order.push('first'));
  system.registerReset({id:'sample.second',module:'sample',description:'B',scopes:['precise','partial','global'],dependencies:['sample.first']},()=>order.push('second'));
  await assert.rejects(cli.execute('system reset precise -Target logger.buffer -DryRun'),code('SERVICE_UNAVAILABLE'));
  const partial=await cli.execute('system reset partial -Module sample -DryRun');
  assert.deepEqual(order,[]);assert.deepEqual(partial.targets,['sample.first','sample.second']);
  await assert.rejects(cli.execute('system reset precise -Target sample.first -Plan '+partial.id+' -Revision 0 -Confirm'),code('INVALID_RESET_PLAN'));
  const job=await cli.execute('system reset partial -Module sample -Plan '+partial.id+' -Revision 0 -Confirm');
  assert.equal(job.status,'completed');assert.deepEqual(order,['first','second']);
  await assert.rejects(cli.execute('system reset partial -Module sample -Plan '+partial.id+' -Revision 0 -Confirm'),code('STALE_RESET_PLAN'));
  await cli.execute('system api identity set -Id system.api.available -Type mapi -Revision 0 -Confirm');
  const preview=await cli.execute('system reset precise -Target system.api.identity -DryRun');
  assert.equal((await cli.execute('system reset precise -Target system.api.identity -Plan '+preview.id+' -Revision 1 -Confirm')).status,'completed');
  const global=await cli.execute('system reset global -DryRun');
  assert.ok(global.skipped.some(r=>r.id==='logger.buffer'));
  await assert.rejects(cli.execute('system reset global -Plan '+global.id+' -Revision 2 -Confirm'),code('CONFIRM_REQUIRED'));
  assert.equal((await cli.execute('system reset global -Plan '+global.id+' -Revision 2 -Confirm -ConfirmGlobal')).status,'completed');
  assert.equal((await cli.execute('system reset status -Id '+global.id)).status,'completed');cli.dispose();
});
test('failed reset dependency skips dependents and blocks concurrent identity changes',async()=>{
  const {system,cli}=fixture();let release,start;
  const entered=new Promise(resolve=>start=resolve);
  system.registerReset({id:'sample.fail',module:'sample',description:'Fail',scopes:['partial']},async()=>{start();await new Promise(r=>release=r);throw Error('private details');});
  system.registerReset({id:'sample.after',module:'sample',description:'After',scopes:['partial'],dependencies:['sample.fail']},()=>assert.fail('should skip'));
  const p=await cli.execute('system reset partial -Module sample -DryRun');
  const pending=cli.execute('system reset partial -Module sample -Plan '+p.id+' -Revision 0 -Confirm');
  await entered;await assert.rejects(cli.execute('system api identity set -Id system.api.available -Type mapi -Revision 0 -Confirm'),code('RESET_BUSY'));
  release();const result=await pending;
  assert.equal(result.status,'partial-failure');assert.deepEqual(result.results.map(r=>r.status),['failed','skipped']);assert.doesNotMatch(JSON.stringify(result),/private details/);cli.dispose();
});
test('owner APIs prevent mutation and handle indexed updates',()=>{
  const index=createAgentIndex([{id:'a',parent:null,status:'idle'}]);
  assert.throws(()=>{index.get('a').status='running';},TypeError);
  index.update('a',{status:'running',id:'bad',parent:'bad'});assert.equal(index.get('a').status,'running');assert.equal(index.get('a').parent,null);
  const rooms=createRoomStore();rooms.append('r',{id:'1',role:'user',text:'old'});
  const messages=rooms.messages('r');assert.throws(()=>messages.push({id:'2'}),TypeError);assert.throws(()=>{messages[0].text='bad';},TypeError);
  assert.equal(rooms.updateMessages('r',['1'],{text:'new',id:'bad'}),1);assert.equal(rooms.message('r','1').text,'new');
  rooms.updateState('r',{draft:'hello'});assert.throws(()=>{rooms.state('r').draft='bad';},TypeError);assert.equal(rooms.read('r').draft,'hello');
  rooms.addAttachments('r',[{id:'att',name:'file'}]);assert.throws(()=>rooms.state('r').attachments.pop(),TypeError);assert.equal(rooms.removeAttachment('r',0),true);
  for(let i=2;i<=10000;i++)rooms.append('r',{id:String(i),text:'x'});
  assert.equal(rooms.listMessages('r',{cursor:9990,limit:10}).items.length,10);
});
test('event schema registration filters unexpected fields, old lease and reset preserve counters',async()=>{
  const logger=createLogger();const output=[];logger.setSink({write:batch=>output.push(...batch)});
  const schema={id:'database.query',module:'database',fields:{count:'count'}};
  const old=logger.registerEvent(schema);old();logger.registerEvent(schema);old();
  logger.emit('database.query',{count:2,secret:'do not log'});await logger.flush();
  assert.deepEqual(output[0].data,{count:2});
  logger.emit('database.query',{count:1});logger.resetBuffer();assert.equal(logger.stats().queued,0);assert.equal(logger.stats().dropped,1);logger.dispose();
});
test('local state persists via CAS and prevents concurrent admin processes',()=>{
  const dir=mkdtempSync(join(tmpdir(),'cluster-api-'));
  try{const a=openStateDirectory(dir);assert.throws(()=>openStateDirectory(dir),code('STATE_LOCKED'));a.persist({revision:1,identities:{'system.api.available':'mapi'}},0);assert.throws(()=>a.persist({revision:2,identities:{}},0),code('REVISION_CONFLICT'));a.close();const b=openStateDirectory(dir);assert.equal(b.initial.identities['system.api.available'],'mapi');b.close();}
  finally{rmSync(dir,{recursive:true,force:true});}
});
test('loopback web admin requires authentication, same origin, and keeps public CSP unchanged',async()=>{
  const password='local-test-password-1234',system=make(),server=createAdminWeb({password,source:system.source(admin)});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const origin='http://127.0.0.1:'+server.address().port,headers={Authorization:'Basic '+Buffer.from('admin:'+password).toString('base64')};
  try{
    assert.equal((await fetch(origin+'/ClusterCode/diagnosis/')).status,401);
    const html=await (await fetch(origin+'/ClusterCode/diagnosis/',{headers})).text();assert.match(html,/connect-src 'self'/);assert.match(html,/admin\/source.mjs/);
    assert.match(readFileSync(new URL('./diagnosis/index.html',import.meta.url),'utf8'),/connect-src 'none'/);
    const body=JSON.stringify({path:'diagnosis system api list',args:{limit:1}});
    const post=origin+'/admin/execute';
    assert.equal((await fetch(post,{method:'POST',headers:{...headers,'Content-Type':'application/json',Origin:'https://other.invalid'},body})).status,403);
    const response=await fetch(post,{method:'POST',headers:{...headers,'Content-Type':'application/json',Origin:origin},body});
    assert.equal(response.status,200);assert.equal((await response.json()).items.length,1);
    const forbidden=await fetch(post,{method:'POST',headers:{...headers,'Content-Type':'application/json',Origin:origin},body:JSON.stringify({path:'diagnosis database cluster list',args:{}})});
    assert.equal(forbidden.status,400);assert.equal((await forbidden.json()).code,'SOURCE_UNAVAILABLE');
  }finally{server.closeAllConnections();await new Promise(r=>server.close(r));}
});
