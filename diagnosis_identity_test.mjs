import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createIamRuntime} from './runtime/iam-runtime.mjs';
import {hashEdgePassword} from './modules/iam/edge-password.mjs';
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
 const returns=/\bRETURNING\b|^\s*SELECT\b/i.test(q);
 // Nested WITH + data modifying CTE cannot be wrapped. Use psql CSV instead.
 const r=await new Promise((resolve,reject)=>{const child=spawn('docker',['exec','-i',container,'psql','-U','postgres','-v','ON_ERROR_STOP=1','--csv','-q','-P','null=__NULL__']);let stdout='',stderr='';child.stdout.setEncoding('utf8').on('data',v=>stdout+=v);child.stderr.setEncoding('utf8').on('data',v=>stderr+=v);child.on('error',reject);child.on('close',status=>resolve({status,stdout,stderr}));child.stdin.end(q+';\n');});
 if(r.status!==0)throw Error(r.stderr);
 if(!returns||!r.stdout.trim())return [];
 const rows=[];let row=[],val='',quote=false;
 for(let i=0;i<r.stdout.length;i++){const ch=r.stdout[i];if(ch==='"'){if(quote&&r.stdout[i+1]==='"'){val+='"';i++;}else quote=!quote;}else if(!quote&&(ch===','||ch==='\n')){row.push(val);val='';if(ch==='\n'){rows.push(row);row=[];}}else val+=ch;}
 const keys=rows.shift()??[];return rows.map(r=>Object.fromEntries(keys.map((k,i)=>[k,r[i]==='__NULL__'?null:k==='scopes'?JSON.parse(r[i]):r[i]])));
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
