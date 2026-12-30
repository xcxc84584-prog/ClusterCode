import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createIamRuntime} from './runtime/iam-runtime.mjs';
import {hashEdgePassword,createEdgeVerifier} from './modules/iam/edge-password.mjs';
import {pbkdf2Sync} from 'node:crypto';
import {runtimePolicyDefaults as defaults} from './contracts/public/iam-policy.mjs';
import {createDiagnosis} from './ui/diagnosis-core.mjs';
import {createNeonIdentityStore} from './providers/neon/identity-store.mjs';
import {createDiagnosisClient} from './ui/diagnosis-client.mjs';
import {spawn} from 'node:child_process';

const origin='https://test.clustercode.invalid',visitor=crypto.randomUUID(),other=crypto.randomUUID(),cookie='A'.repeat(43);
const password='independent-test-password-only';
let encoded;
const hash=async()=>encoded??=await hashEdgePassword(password);
function memory(now){
 const tokens=new Map(),audit=[],values={...defaults};let revision=0;
 return {tokens,audit,
  async policy(){return {revision:0,visitorDays:7,visitorTouchMin:10};},
  async runtimeGet(){return {revision,values};},
  async runtimeConfigure({revision:r,patch}){assert.equal(r,revision);Object.assign(values,patch);return {revision:++revision,values};},
  async visitor({hash}){return {id:hash==='other'?other:visitor,kind:'visitor',expires_at:new Date(now()+7*86400000).toISOString()};},
  async session(){return null;},
  async diagnosisIssue(args){const row={...args,createdAt:new Date(now()).toISOString(),expiresAt:new Date(now()+args.seconds*1000).toISOString(),revokedAt:null};tokens.set(args.hash,row);const {hash:_,generation,owner,role,kind,...meta}=row;return meta;},
  async diagnosisResolve({hash,kind}){const row=tokens.get(hash);return row?.kind===kind&&!row.revokedAt&&Date.parse(row.expiresAt)>now()?row:null;},
  async diagnosisList({owner,role}){return {items:[...tokens.values()].filter(r=>r.owner===owner&&r.role===role&&r.kind==='agent').map(({hash,generation,...row})=>row),nextCursor:null};},
  async diagnosisDescribe({owner,role,id}){return [...tokens.values()].find(r=>r.owner===owner&&r.role===role&&r.kind==='agent'&&r.id===id)??null;},
  async diagnosisRevoke({owner,role,id,all,hash,kind}){let count=0;for(const [key,r] of tokens)if(r.kind===kind&&!r.revokedAt&&(hash===key||owner===r.owner&&role===r.role&&(all||id===r.id))){r.revokedAt=new Date(now()).toISOString();count++;}return {revoked:count};},
  async diagnosisAudit(a){audit.push(a);},
  async diagnosisLogs(args){return {items:audit.filter(a=>!args.user||a.principalId===args.user).filter(a=>!args.tokenId||a.tokenId===args.tokenId||a.targetId===args.tokenId),nextCursor:null};}
 };
}
const call=async(rt,path,body={},headers={})=>{
 const res=await rt.handle(new Request(origin+path,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json',Cookie:'__Host-cc_visitor='+cookie,...headers},body:JSON.stringify(body)}));
 return {status:res.status,data:await res.json(),cookie:res.headers.get('set-cookie')};
};
const cmd=(rt,line,headers)=>call(rt,'/api/diagnosis/execute',{line},headers);
test('real edge user, admin password, delegated token, MCP, revoke, actor audit and expiry',async()=>{
 let time=Date.now();const clock=()=>time,store=memory(clock),rt=createIamRuntime({store,origin,passwordHash:await hash(),now:clock});
 const user=await cmd(rt,'whoami');assert.equal(user.data.result.role,'visitor');
 const help=await cmd(rt,'help diagnosis');assert.doesNotMatch(help.data.result,/parameter|system health/);
 const denied=await cmd(rt,'parameter get -Id runtime.edge.netConcurrency');assert.notEqual(denied.status,200);
 const visible=await cmd(rt,'api list');assert.ok(visible.data.result.items.length);assert.ok(visible.data.result.items.every(r=>!r.id.startsWith('database.')));
 const bad=await call(rt,'/api/diagnosis/admin',{password:'wrong password value'});assert.equal(bad.status,401);
 const login=await call(rt,'/api/diagnosis/admin',{password});assert.equal(login.status,200,JSON.stringify(login.data));assert.ok(login.cookie.includes('HttpOnly'));assert.ok(!JSON.stringify(login.data).includes('token'));
 const admin={Cookie:login.cookie.split(';')[0]+'; __Host-cc_visitor='+cookie,'X-CC-Diagnosis-Mode':'admin'};
 assert.equal((await cmd(rt,'whoami',admin)).data.result.role,'admin');
 assert.equal((await cmd(rt,'whoami',{Cookie:admin.Cookie})).data.result.role,'visitor');
 assert.equal((await cmd(rt,'parameter get -Id runtime.edge.netConcurrency',admin)).data.result.value,32);
 assert.equal((await cmd(rt,'parameter set -Id runtime.edge.netConcurrency -Value 12 -Revision 0 -Confirm',admin)).data.result.value,12);
 assert.equal((await cmd(rt,'agent token create -TTL 25h')).status,400);
 assert.equal((await cmd(rt,'agent token create -Scope parameter.write')).status,403);
 const created=await cmd(rt,'agent token create -Name Monitor -TTL 24h -Scope identity.read,log.read');
 assert.equal(created.status,200,JSON.stringify(created.data));
 const credential=created.data.result;assert.equal(credential.token.length,43);
 const agent={Authorization:'Bearer '+credential.token};
 assert.equal((await cmd(rt,'whoami',agent)).data.result.actorType,'agent');
 assert.equal((await cmd(rt,'agent token create',agent)).status,404);
 assert.equal((await cmd(rt,'parameter get -Id runtime.edge.netConcurrency',agent)).status,404);
 const rpc=await call(rt,'/mcp/diagnosis',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'diagnosis.status',arguments:{}}},agent);
 assert.equal(JSON.parse(rpc.data.result.content[0].text).id,visitor);
 assert.ok(store.audit.some(e=>e.operation==='iam.agent.token.create'&&e.targetId===credential.id));
 const list=await cmd(rt,'agent token list');assert.equal(list.data.result.items[0].id,credential.id);
 assert.ok(!JSON.stringify(list.data).includes(credential.token));assert.ok(!JSON.stringify(store.audit).includes(credential.token));assert.ok(!JSON.stringify(store.audit).includes(password));
 const audit=await cmd(rt,'log event list -Self -ActorType agent -Window 12h');assert.ok(audit.data.result.items.some(x=>x.tokenId===credential.id));
 assert.equal((await cmd(rt,'agent token revoke -Id '+credential.id)).data.result.revoked,1);
 assert.equal((await cmd(rt,'whoami',agent)).status,401);
 const adminToken=(await cmd(rt,'agent token create -TTL 1h -Scope identity.read,parameter.read',admin)).data.result.token;
 const adminAgent={Authorization:'Bearer '+adminToken};
 assert.equal((await cmd(rt,'whoami',adminAgent)).data.result.role,'admin');
 assert.equal((await cmd(rt,'parameter set -Id runtime.edge.netConcurrency -Value 3 -Revision 1 -Confirm',adminAgent)).status,404);
 const rotated=createIamRuntime({store,origin,passwordHash:await hashEdgePassword('different-test-password-only'),now:clock});
 assert.equal((await cmd(rotated,'whoami',adminAgent)).status,401);
 time+=3600001;assert.equal((await cmd(rt,'whoami',adminAgent)).status,401);
});
test('native hosted-compatible 90k profile, old-format rejection and sanitized WebCrypto errors',async()=>{
 const original=crypto.subtle.deriveBits,iterations=[],store=memory(Date.now),events=[];
 let fault=false;
 crypto.subtle.deriveBits=function(algorithm,...args){
  iterations.push(algorithm.iterations);
  if(fault||algorithm.iterations>100000)throw new DOMException('secret provider internals','NotSupportedError');
  return original.call(this,algorithm,...args);
 };
 try{
  await assert.rejects(hashEdgePassword('short-password-only'),/20/);
  const passwordHash=await hashEdgePassword(password),[,count,salt,expected]=passwordHash.split('$');
  assert.equal(count,'90000');
  assert.equal(expected,pbkdf2Sync(password,Buffer.from(salt,'base64url'),90000,32,'sha256').toString('base64url'));
  assert.equal(createEdgeVerifier(passwordHash.replace('$90000$','$600000$')).configured,false);
  const rt=createIamRuntime({store,origin,passwordHash,edge:true,audit:e=>events.push(e)});
  const wrong=await call(rt,'/api/diagnosis/admin',{password:'wrong password value'});
  assert.equal(wrong.status,401);assert.equal(wrong.data.code,'INVALID_CREDENTIALS');assert.equal(wrong.cookie,null);
  const ok=await call(rt,'/api/diagnosis/admin',{password});assert.equal(ok.status,200);assert.match(ok.cookie,/HttpOnly/);
  assert.equal(store.tokens.size,1);assert.ok(iterations.every(n=>n===90000));assert.equal(iterations.length,3);
  fault=true;
  const unavailable=await call(rt,'/api/diagnosis/admin',{password});
  assert.equal(unavailable.status,503);assert.equal(unavailable.data.code,'PASSWORD_VERIFIER_UNAVAILABLE');assert.equal(unavailable.cookie,null);
  assert.doesNotMatch(JSON.stringify(unavailable),/secret provider internals/);
  assert.equal(store.tokens.size,1);assert.equal(iterations.length,4);
  assert.ok(!JSON.stringify(events).includes(password)&&!JSON.stringify(events).includes(passwordHash));
 }finally{crypto.subtle.deriveBits=original;}
});
test('unconfigured admin fails closed; MCP cannot use cookie or forged actor; origin guard',async()=>{
 const rt=createIamRuntime({store:memory(Date.now),origin});
 assert.equal((await call(rt,'/api/diagnosis/admin',{password})).status,503);
 assert.equal((await call(rt,'/mcp/diagnosis',{jsonrpc:'2.0',id:1,method:'initialize'})).status,401);
 assert.equal((await cmd(rt,'whoami',{Origin:'https://evil.invalid'})).status,403);
 assert.equal((await call(rt,'/api/diagnosis/execute',{line:'whoami',actor:{role:'admin'}})).data.result.role,'visitor');
 assert.equal((await cmd(rt,'whoami',{'X-CC-Diagnosis-Mode':'admin'})).status,401);
});
test('UI credential command dispatch is shared and supports user, admin, agent without sending raw login as execute',async()=>{
 const collected=[],cli=createDiagnosis({source:{remote:true,login:async p=>{collected.push(['admin',p]);return{}},agent:async p=>{collected.push(['agent',p]);return{}},logout:async()=>{collected.push(['user']);return{}},executeLine:async l=>{collected.push(['execute',l]);return{}},complete:()=>[]}});
 await cli.execute('admin',{readPassword:async()=>password});await cli.execute('agent "'+cookie+'"');await cli.execute('user');await cli.execute('whoami');
 assert.deepEqual(collected,[['admin',password],['agent',cookie],['user'],['execute','whoami']]);cli.dispose();
});
test('browser client keeps bearer in memory and uses explicit admin mode',async()=>{
 const calls=[],fake=async(path,options)=>{calls.push({path,headers:options.headers});return new Response(JSON.stringify(path.endsWith('catalog')?{commands:[]}:path.endsWith('visitor')?{identity:{id:visitor}}:{result:{id:visitor,role:'visitor'}}));};
 const client=createDiagnosisClient({fetcher:fake});await client.ready();await client.agent(cookie);await client.executeLine('whoami');assert.equal(calls.at(-1).headers.Authorization,'Bearer '+cookie);await client.logout();await client.executeLine('whoami');assert.equal(calls.at(-1).headers.Authorization,undefined);
});
const container=process.env.CC_POSTGRES_CONTAINER;
const literal=v=>v==null?'NULL':typeof v==='number'?String(v):typeof v==='boolean'?String(v):"'"+String(v).replaceAll("'","''")+"'";
const sql=async(strings,...args)=>{
 const q=strings.reduce((s,p,i)=>s+p+(i<args.length?literal(args[i]):''),'');
 // Wrap statements returning rows as JSON with a CTE, PostgreSQL parses real SQL.
 const returns=/\bRETURNING\b|^\s*(SELECT|WITH)\b/i.test(q);
 // Nested WITH + data modifying CTE cannot be wrapped. Use psql CSV instead.
 const r=await new Promise((resolve,reject)=>{const child=spawn('docker',['exec','-i',container,'psql','-U','postgres','-v','ON_ERROR_STOP=1','--csv','-q','-P','null=__NULL__']);let stdout='',stderr='';child.stdout.setEncoding('utf8').on('data',v=>stdout+=v);child.stderr.setEncoding('utf8').on('data',v=>stderr+=v);child.on('error',reject);child.on('close',status=>resolve({status,stdout,stderr}));child.stdin.end(q+';\n');});
 if(r.status!==0)throw Error(r.stderr);
 if(!returns||!r.stdout.trim())return [];
 const rows=[];let row=[],val='',quote=false;
 for(let i=0;i<r.stdout.length;i++){const ch=r.stdout[i];if(ch==='"'){if(quote&&r.stdout[i+1]==='"'){val+='"';i++;}else quote=!quote;}else if(!quote&&(ch===','||ch==='\n')){row.push(val);val='';if(ch==='\n'){rows.push(row);row=[];}}else val+=ch;}
 const keys=rows.shift()??[];return rows.map(r=>Object.fromEntries(keys.map((k,i)=>[k,r[i]==='__NULL__'?null:['scopes','snapshot','result','plan','values'].includes(k)?JSON.parse(r[i]):['revision','member_level'].includes(k)?Number(r[i]):k==='blocked'?r[i]==='t':r[i]])));
};
test('actual PostgreSQL token SQL, owner isolation, slot cap, revocation and audit', {skip:!container},async()=>{
 const store=createNeonIdentityStore({sql}),owner=crypto.randomUUID(),id=crypto.randomUUID();
 await store.visitor({id:owner,hash:'diagnosis-'+owner,days:7,touchMin:10,create:true,traceId:crypto.randomUUID()});
 const args={id,hash:'hash-'+id,owner,role:'visitor',kind:'agent',name:'test',scopes:['identity.read'],seconds:60,maxActive:1,generation:null};
 const row=await store.diagnosisIssue(args);assert.equal(row.id,id);
 assert.equal((await store.diagnosisResolve({hash:args.hash,kind:'agent'})).owner,owner);
 assert.equal((await store.diagnosisDescribe({owner:other,role:'visitor',id})),null);
 await assert.rejects(store.diagnosisIssue({...args,id:crypto.randomUUID(),hash:'another-'+id}),e=>e.code==='BACKPRESSURE');
 await store.diagnosisAudit({principalId:owner,principalType:'visitor',actorType:'agent',tokenId:id,transport:'mcp',operation:'diagnosis.identity.get',traceId:crypto.randomUUID(),outcome:'ok'});
 assert.equal((await store.diagnosisLogs({user:owner,tokenId:id})).items[0].tokenId,id);
 assert.equal((await store.diagnosisRevoke({owner,role:'visitor',kind:'agent',id})).revoked,1);
 assert.equal(await store.diagnosisResolve({hash:args.hash,kind:'agent'}),null);
 const next=await store.diagnosisIssue({...args,id:crypto.randomUUID(),hash:'next-'+id});assert.notEqual(next.id,id);
});

test('MCP NET operation does not occupy NET provider port; scope and log target',async()=>{
 const store=memory(Date.now),values=(await store.runtimeGet()).values;values.netConcurrency=1;
 const rt=createIamRuntime({store,origin,passwordHash:await hash()});
 const login=await call(rt,'/api/diagnosis/admin',{password});
 const admin={Cookie:login.cookie.split(';')[0],'X-CC-Diagnosis-Mode':'admin'};
 const created=await cmd(rt,'agent token create -Scope net.read',admin);
 const headers={Authorization:'Bearer '+created.data.result.token};
 assert.equal((await cmd(rt,'net provider list',headers)).status,200);
 const rpc=await call(rt,'/mcp/diagnosis',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'diagnosis.execute',arguments:{line:'net provider list'}}},headers);
 assert.equal(rpc.data.result.isError,false,JSON.stringify(rpc.data));
});
test('actual PostgreSQL: concurrent quota, lowered capacity, generation rotation and re-login', {skip:!container},async()=>{
 const store=createNeonIdentityStore({sql}),owner=crypto.randomUUID();
 await store.visitor({id:owner,hash:'quota-'+owner,days:7,touchMin:10,create:true,traceId:crypto.randomUUID()});
 const issue=(maxActive,kind='agent',role='visitor',generation=null,replaceHash=null)=>{const id=crypto.randomUUID();return store.diagnosisIssue({id,hash:id,owner,role,kind,name:'quota',scopes:['identity.read'],seconds:600,generation,maxActive,replaceHash});};
 const results=await Promise.allSettled(Array.from({length:8},()=>issue(3)));
 const accepted=results.filter(r=>r.status==='fulfilled');assert.equal(accepted.length,3,JSON.stringify(results));
 for(const r of results.filter(r=>r.status==='rejected'))assert.equal(r.reason.code,'BACKPRESSURE');
 await store.diagnosisRevoke({owner,role:'visitor',kind:'agent',id:accepted[0].value.id});
 await assert.rejects(issue(1),e=>e.code==='BACKPRESSURE');
 const old=await issue(1,'admin','admin','generation-a');
 const fresh=await issue(1,'admin','admin','generation-b');
 const renewed=await issue(1,'admin','admin','generation-b',fresh.id);
 assert.notEqual(old.id,fresh.id);assert.notEqual(fresh.id,renewed.id);
 assert.equal(await store.diagnosisResolve({hash:fresh.id,kind:'admin'}),null);
});

test('shared PostgreSQL control: global reset across runtimes, identity switch, provider policy, stale plans and fenced quota', {skip:!container},async()=>{
 const store=createNeonIdentityStore({sql}),a=createIamRuntime({store,origin,passwordHash:await hash(),google:{clientId:'test',clientSecret:'test'}}),b=createIamRuntime({store,origin,passwordHash:await hash(),google:{clientId:'test',clientSecret:'test'}});
 const login=await call(a,'/api/diagnosis/admin',{password});assert.equal(login.status,200,JSON.stringify(login.data));
 const headers={Cookie:login.cookie.split(';')[0],'X-CC-Diagnosis-Mode':'admin'};
 const run=async(rt,line)=>{const r=await cmd(rt,line,headers);assert.equal(r.status,200,line+JSON.stringify(r.data));return r.data.result;};
 const first=await run(a,'system config status');
 const current=await run(a,'api list -Type mapi');
 assert.ok(current.items.some(r=>r.id==='iam.provider.list'));
 const sw=await run(a,'api identity set -Id iam.provider.list -Type sapi -Revision '+first.desired.revision+' -Confirm');
 assert.equal((await run(b,'api identity get -Id iam.provider.list')).items[0].identity,'sapi');
 await assert.rejects(b.invokeExtension({kind:'extension',id:'test',grants:['iam.provider.list']},'iam.provider.list',{}),e=>e.code==='PERMISSION_DENIED');
 const providers=await run(a,'supplier provider list');assert.ok(providers.items.some(p=>p.id==='cloudflare'&&p.capability==='password.verify'));
 assert.equal((await cmd(b,'supplier capability disable -Capability password.verify -Provider cloudflare -Revision '+sw.revision+' -Confirm',headers)).status,503);
 const disabled=await run(a,'supplier capability disable -Capability google.oauth -Provider google -Revision '+sw.revision+' -Confirm');
 const providersAfter=await b.handle(new Request(origin+'/api/auth/provider'));assert.deepEqual((await providersAfter.json()).providers,[]);
 const prev=await run(a,'system reset precise -Target parameter.runtime.edge.agentTokenMaxActive -DryRun');
 const rp=await store.runtimeGet();await store.runtimeConfigure({revision:rp.revision,patch:{agentTokenMaxActive:1}});
 const rejected=await cmd(b,'system reset precise -Target parameter.runtime.edge.agentTokenMaxActive -Plan '+prev.id+' -Revision '+prev.revision+' -Confirm',headers);assert.equal(rejected.data.code,'STALE_RESET_PLAN');
 const owner=crypto.randomUUID();await store.visitor({id:owner,hash:'fence-'+owner,days:7,touchMin:10,create:true,traceId:crypto.randomUUID()});
 const issue=()=>{const id=crypto.randomUUID();return store.diagnosisIssue({id,hash:id,owner,role:'visitor',kind:'agent',name:'fenced',scopes:['identity.read'],seconds:60,maxActive:32,generation:null});};
 await issue();await assert.rejects(issue(),e=>e.code==='BACKPRESSURE');
 const plan=await run(a,'system reset global -DryRun');
 const commit='system reset global -Plan '+plan.id+' -Revision '+plan.revision+' -Confirm -ConfirmGlobal';
 const job=await run(b,commit);assert.equal(job.status,'committed');assert.equal(job.desired.revision,disabled.revision+1);
 assert.equal((await run(a,'system reset status -Id '+plan.id)).status,'committed');assert.deepEqual(await run(a,commit),job);
 assert.equal((await store.runtimeGet()).values.agentTokenMaxActive,32);
 assert.equal((await run(a,'api identity get -Id iam.provider.list')).items[0].identity,'mapi');
 assert.deepEqual(await b.invokeExtension({kind:'extension',id:'test',grants:['iam.provider.list']},'iam.provider.list',{}),['google']);
 assert.ok((await run(a,'system module list')).items.some(x=>x.id==='diagnosis'&&x.commands.length));
 const counts=await run(a,'supplier metrics query -Minutes 60');assert.ok(counts.items.some(p=>p.id==='cloudflare'&&p.count>0));
 const controlLogs=await store.diagnosisLogs({event:'control.configuration'});assert.ok(controlLogs.items.some(r=>r.operation==='database.control.configure'));
});
test('catalog bootstrap cannot overwrite later administrator catalog',async()=>{
 let release;const hold=new Promise(r=>release=r);let entered;const waiting=new Promise(r=>entered=r);
 const reply=body=>new Response(JSON.stringify(body));
 const client=createDiagnosisClient({fetcher:async(path,opts)=>{
  if(path.endsWith('visitor'))return reply({identity:{id:visitor}});
  if(path.endsWith('catalog')){entered();await hold;return reply({commands:[{path:'diagnosis whoami',params:[]}]});}
  if(path.endsWith('admin'))return reply({mode:'admin'});
  return reply({result:{role:'admin',id:visitor},commands:[{path:'diagnosis parameter list',params:[]}]});
 }});
 const pending=client.ready();await waiting;await client.login(password);release();await pending;
 assert.equal(client.mode(),'admin');assert.deepEqual(client.complete('par'),['parameter']);
});
test('global control command wiring, protected password provider and shared API identity (injected control adapter)',async()=>{
 const store=memory(Date.now),state={revision:0,identities:{},disabled:{},runtimeRevision:0,iamRevision:0},plans=new Map();
 Object.assign(store,{
  controlGet:async()=>structuredClone(state),
  controlConfigure:async a=>{assert.equal(a.revision,state.revision);for(const key of ['identities','disabled'])if(a[key])state[key]=structuredClone(a[key]);state.revision++;return structuredClone(state);},
  controlPlan:async a=>{plans.set(a.id,a.plan);return {id:a.id,...a.plan,expiresAt:new Date(Date.now()+300000).toISOString()};},
  controlReset:async a=>({id:a.id,status:'committed',scope:plans.get(a.id).scope}),
  controlStatus:async a=>({id:a.id,status:'planned'}),controlHistory:async()=>({items:[]})
 });
 const options={store,origin,passwordHash:await hash(),google:{clientId:'test',clientSecret:'test'}},a=createIamRuntime(options),b=createIamRuntime(options);
 const login=await call(a,'/api/diagnosis/admin',{password});assert.equal(login.status,200);
 const headers={Cookie:login.cookie.split(';')[0],'X-CC-Diagnosis-Mode':'admin'};
 const run=async(rt,line)=>{const r=await cmd(rt,line,headers);assert.equal(r.status,200,line+JSON.stringify(r.data));return r.data.result;};
 assert.ok((await run(a,'api list -Type mapi')).items.some(r=>r.id==='iam.provider.list'));
 const change=await run(a,'api identity set -Id iam.provider.list -Type sapi -Revision 0 -Confirm');
 assert.equal((await run(b,'api identity get -Id iam.provider.list')).items[0].identity,'sapi');
 assert.equal((await cmd(b,'supplier capability disable -Capability password.verify -Provider cloudflare -Revision '+change.revision+' -Confirm',headers)).status,503);
 await run(a,'supplier capability disable -Capability google.oauth -Provider google -Revision '+change.revision+' -Confirm');
 assert.deepEqual((await (await b.handle(new Request(origin+'/api/auth/provider'))).json()).providers,[]);
 const partial=await run(a,'system reset partial -Module net -DryRun');
 assert.ok(partial.targets.includes('parameter.runtime.edge.netconcurrency'));assert.ok(partial.targets.includes('net.provider.google.oauth'));assert.ok(!partial.targets.includes('parameter.runtime.edge.agenttokenmaxactive'));
 const plan=await run(a,'system reset global -DryRun');
 assert.ok(plan.targets.includes('parameter.runtime.edge.agenttokenmaxactive'));
 assert.equal((await run(b,'system reset status -Id '+plan.id)).status,'planned');
 assert.ok((await run(b,'system module list')).items.some(x=>x.id==='mcp'));
});
test('actual PostgreSQL: fenced OAuth directory mismatch cannot rotate or revoke an existing session', {skip:!container},async()=>{
 const store=createNeonIdentityStore({sql}),id=crypto.randomUUID(),oldHash='old-'+id;
 const args={id,issuer:'test-issuer',subject:'subject-'+id,name:'Test',email:null,hash:oldHash,minutes:60,provider:'google',traceId:crypto.randomUUID()};
 assert.equal((await store.login({...args,expectedPrincipalId:id})).id,id);
 const wrong=crypto.randomUUID();
 assert.equal(await store.login({...args,id:wrong,expectedPrincipalId:wrong,hash:'wrong-'+id,oldHash}),null);
 assert.equal((await store.session({hash:oldHash})).id,id);
 assert.equal(await store.session({hash:'wrong-'+id}),null);
 const rotated=await store.login({...args,expectedPrincipalId:id,hash:'new-'+id,oldHash});
 assert.equal(rotated.id,id);assert.equal(await store.session({hash:oldHash}),null);
});

test('release smoke checks current assets then safely classifies one real-path negative login',async()=>{
 const {verifyLiveEdge}=await import('./scripts/verify-live-edge.mjs');
 const origin='https://clustercode.example.workers.dev';
 const calls=[],logs=[];
 const run=async(failure=false)=>{
  calls.length=0;logs.length=0;
  await verifyLiveEdge({origin,readAsset:async()=>Buffer.from('expected'),sleep:async()=>{},log:x=>logs.push(x),fetcher:async(url,init)=>{
   const path=new URL(url).pathname;calls.push(path);
   if(path==='/api/auth/provider')return Response.json({providers:['google']});
   if(path==='/api/auth/session')return Response.json({identity:null});
   if(path==='/api/diagnosis/execute')return Response.json({code:'INVALID_IDENTITY'},{status:401});
   if(path==='/api/diagnosis/admin'){
    assert.match(JSON.parse(init.body).password,/^[0-9a-f]{64}$/);
    return Response.json({code:failure?'PASSWORD_VERIFIER_UNAVAILABLE':'INVALID_CREDENTIALS',message:'private body should not be logged'},{status:failure?503:401});
   }
   if(path.startsWith('/ui/'))return new Response('expected');
   return new Response('cc-auth-enabled');
  }});
 };
 await run();
 assert.equal(calls.filter(p=>p==='/api/diagnosis/admin').length,1);
 assert.ok(calls.indexOf('/ui/diagnosis.css')<calls.indexOf('/api/diagnosis/admin'));
 assert.ok(logs.some(x=>x.includes('"status":401')));
 await assert.rejects(run(true),/cryptographic verification failed/);
 assert.ok(logs.some(x=>x.includes('"status":503')&&x.includes('PASSWORD_VERIFIER_UNAVAILABLE')));
 assert.ok(!logs.join(' ').includes('private body'));
});

test('opt-in production identity bootstrap smoke checks guest cookie continuity without disclosing IDs or credentials',async()=>{
 const {verifyLiveEdge}=await import('./scripts/verify-live-edge.mjs');
 const origin='https://clustercode.example.workers.dev';
 const token='x'.repeat(43),id='synthetic-private-id',logs=[];
 let creates=0,oauth=0;
 await verifyLiveEdge({origin,identityBootstrap:true,readAsset:async()=>Buffer.from('expected'),sleep:async()=>{},log:x=>logs.push(x),fetcher:async(url,init)=>{
  const path=new URL(url).pathname;
  if(path==='/api/auth/provider')return Response.json({providers:['google']});
  if(path==='/api/auth/session')return Response.json({identity:init.headers?.Cookie?{id,type:'visitor'}:null});
  if(path==='/api/auth/config')return Response.json({revision:0,uiProgressDelayMs:500});
  if(path==='/api/diagnosis/execute')return Response.json({code:'INVALID_IDENTITY'},{status:401});
  if(path==='/api/diagnosis/admin')return Response.json({code:'INVALID_CREDENTIALS'},{status:401});
  if(path==='/api/auth/visitor'){
   if(!init.headers.Cookie)creates++;else assert.equal(init.headers.Cookie,'__Host-cc_visitor='+token);
   return Response.json({identity:{id,type:'visitor'}},{headers:{'Set-Cookie':'__Host-cc_visitor='+token+'; Path=/; Secure; HttpOnly'}});
  }
  if(path==='/api/auth/google/start'){oauth++;return Response.json({location:'https://accounts.google.com/o/oauth2/v2/auth?state=private-state'},{headers:{'Set-Cookie':'__Host-cc_oauth='+token+'; Path=/; Secure; HttpOnly'}});}
  if(path.startsWith('/ui/'))return new Response('expected');
  return new Response('cc-auth-enabled');
 }});
 assert.equal(creates,1);assert.equal(oauth,1);
 const captured=logs.join(' ');assert.ok(!captured.includes(token)&&!captured.includes(id)&&!captured.includes('private-state'));
 assert.ok(captured.includes('Live visitor creation'));
 assert.ok(captured.includes('Concurrent config/session checks passed'));
});

test('actual PostgreSQL: extensible member levels, blacklist CAS and delegation revocation', {skip:!container},async()=>{
 const store=createNeonIdentityStore({sql}),id=crypto.randomUUID(),hash='membership-'+id,traceId=crypto.randomUUID();
 const login={id,issuer:'membership-test',subject:id,name:'Test',email:null,hash,minutes:60,provider:'google',traceId};
 await store.login(login);
 const levels=await store.controlMemberlevels({});assert.ok(levels.items.some(r=>Number(r.id)===1&&r.name==='plus'));
 const level=12345;await store.controlMemberregister({id:level,name:'enterprise-test'});
 const before=await store.controlPrincipal({id});assert.equal(before.type,'user');
 const member=await store.controlPrincipalset({id,type:'member',level,revision:before.revision});assert.equal(member.type,'member');assert.equal(member.memberLevel,level);
 assert.equal((await store.session({hash})).level_name,'enterprise-test');
 const token=crypto.randomUUID();await store.diagnosisIssue({id:token,hash:token,owner:id,role:'user',kind:'agent',name:'test',scopes:['identity.read'],seconds:600,maxActive:2,generation:null});
 assert.equal((await store.diagnosisResolve({hash:token,kind:'agent'})).role,'member');
 await assert.rejects(store.controlPrincipalset({id,type:'user',revision:before.revision}),{code:'REVISION_CONFLICT'});
 const blocked=await store.controlPrincipalset({id,type:'blacklist',revision:member.revision});assert.equal(blocked.type,'blacklist');
 assert.equal((await store.session({hash})).blocked,true);assert.equal(await store.diagnosisResolve({hash:token,kind:'agent'}),null);
 const normal=await store.controlPrincipalset({id,type:'user',revision:blocked.revision});assert.equal(normal.type,'user');
 assert.equal(await store.diagnosisResolve({hash:token,kind:'agent'}),null);
});

test('request-local provider batches are deferred and contain no credentials or response payload',async()=>{
 const store=memory(Date.now),batches=[],pending=[];
 (await store.runtimeGet()).values.observationSamplePermille=1000;
 store.controlObservationappend=async b=>{batches.push(b);return {inserted:b.rows.length};};
 const rt=createIamRuntime({store,origin,edge:true,policy:{observationSamplePermille:1000}});
 for(let i=0;i<3;i++)assert.equal((await rt.handle(new Request(origin+'/api/auth/provider'),{waitUntil:p=>pending.push(p)})).status,200);
 await Promise.all(pending);assert.equal(batches.length,3);assert.equal(new Set(batches.map(b=>b.traceId)).size,3);
 assert.ok(batches.every(b=>b.rows.some(r=>r.capability==='edge.runtime'&&r.outcome==='ok')));
 assert.ok(!JSON.stringify(batches).includes('passwordHash'));
});
test('password selection is authoritative, old credentials never resurrect on switch-back',async()=>{
 const store=memory(Date.now),state={revision:0,identities:{},disabled:{},selected:{},passwordEpoch:0,runtimeRevision:0,iamRevision:0};
 store.controlGet=async()=>structuredClone(state);
 store.controlConfigure=async a=>{assert.equal(a.revision,state.revision);if(a.selected&&JSON.stringify(a.selected)!==JSON.stringify(state.selected))state.passwordEpoch++;for(const k of ['identities','disabled','selected'])if(a[k])state[k]=a[k];state.revision++;return structuredClone(state);};
 const second='secondary-test-password-only',rt=createIamRuntime({store,origin,passwordHash:await hash(),passwordProviders:[{id:'alternate',hash:await hashEdgePassword(second)}]});
 const login=async value=>{const r=await call(rt,'/api/diagnosis/admin',{password:value});assert.equal(r.status,200,JSON.stringify(r.data));return {Cookie:r.cookie.split(';')[0],'X-CC-Diagnosis-Mode':'admin'};};
 const a=await login(password);
 assert.equal((await cmd(rt,'supplier capability disable -Capability password.verify -Provider cloudflare -Revision 0 -Confirm',a)).status,503);
 assert.equal((await cmd(rt,'supplier capability switch -Capability password.verify -Provider alternate -Revision 0 -Confirm',a)).status,200);
 assert.equal((await cmd(rt,'whoami',a)).status,401);
 assert.equal((await call(rt,'/api/diagnosis/admin',{password})).status,401);
 const b=await login(second);
 assert.equal((await cmd(rt,'supplier capability switch -Capability password.verify -Provider cloudflare -Revision 1 -Confirm',b)).status,200);
 assert.equal((await cmd(rt,'whoami',a)).status,401);assert.equal((await cmd(rt,'whoami',b)).status,401);
 assert.equal((await cmd(rt,'whoami',await login(password))).status,200);
});
test('actual PostgreSQL operational event idempotency, owner filtering, metrics and retention', {skip:!container},async()=>{
 const store=createNeonIdentityStore({sql}),user=crypto.randomUUID(),traceId=crypto.randomUUID();
 const row={event:'ui.init',provider:null,capability:null,outcome:'reported',durationMs:null,count:2,principalId:user,principalType:'visitor',samplePermille:1000};
 const batch={traceId,kind:'ui',rows:[row,{...row,event:'ui.runtime.error',outcome:'failed',count:1}]};
 assert.equal((await store.controlObservationappend(batch)).inserted,3);assert.equal((await store.controlObservationappend(batch)).inserted,0);
 const page=await store.controlObservationquery({user,limit:1});assert.ok(page.nextCursor);assert.equal(page.items[0].count,1);
 const next=await store.controlObservationquery({user,limit:1,at:page.at,cursor:page.nextCursor});assert.equal(next.items[0].count,2);
 assert.equal((await store.controlObservationquery({user:crypto.randomUUID()})).items.length,0);
 const provider={...row,event:'provider.operation',provider:'test-observations',capability:'test.oauth',outcome:'failed',durationMs:23,count:1,principalId:null,principalType:null};
 await store.controlObservationappend({traceId,kind:'provider',rows:[provider]});
 const metrics=await store.controlObservationmetrics({minutes:60});assert.equal(metrics.items.find(r=>r.id===provider.provider).failed,1);
 await sql`UPDATE cc_operational_event SET ts=now()-interval '60 days' WHERE trace_id=${traceId}::uuid`;
 assert.ok((await store.controlObservationcleanup({batch:1000})).deleted>=3);
});
