import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createIamRuntime} from './runtime/iam-runtime.mjs';
import {createNetwork} from './modules/net/transport.mjs';
import {createAdminVerifier,hashAdminPassword} from './modules/iam/admin-password.mjs';
import {serveAsset} from './providers/cloudflare/entry.mjs';
import {createSystem} from './runtime/system.mjs';
import {identityHandler} from './modules/database/identity-capability.mjs';
import {installIamManagement} from './modules/iam/management.mjs';
import {createDiagnosis} from './ui/diagnosis-core.mjs';

const origin='https://cluster.example',clientId='test-client',DAY=86400000;
function fixture(now){
  const visitors=new Map(),flows=new Map(),users=new Map(),sessions=new Map(),audit=[];
  let policy={revision:0,visitorDays:7,visitorTouchMin:10,sessionMinutes:1440,oauthSeconds:300,timeoutMs:15000};
  return {records:audit,flows,users,sessions,visitors,async policy(){return {...policy};},async configure(p){if(p.revision!==policy.revision)throw Object.assign(Error(),{code:'REVISION_CONFLICT'});policy={...policy,...p,revision:policy.revision+1};return {...policy};},
    async visitor({hash,id,days,touchMin,create,touch,traceId}){let row=visitors.get(hash);if(row&&Date.parse(row.expires_at)>now()){if(touch&&now()-row.last>=touchMin*60000){row.expires_at=new Date(now()+days*DAY).toISOString();row.last=now();}return row;}if(!create){if(row&&touch&&!row.blocked)visitors.delete(hash);return null;}row={id,kind:'visitor',expires_at:new Date(now()+days*DAY).toISOString(),last:now()};visitors.set(hash,row);audit.push({principalId:id,principalType:"visitor",event:"iam.visitor.created",outcome:"ok",traceId});return row;},
    async putFlow(p){flows.set(p.stateHash,{...p,expires:now()+p.seconds*1000});},
    async consumeFlow({stateHash,browserHash}){const f=flows.get(stateHash);if(!f||f.browserHash!==browserHash||f.expires<=now())return null;flows.delete(stateHash);return f;},
    async login(p){const key=p.issuer+'|'+p.subject;let user=users.get(key);if(!user){user={id:p.id,kind:'user',display_name:p.name};users.set(key,user);}if(p.oldHash)sessions.delete(p.oldHash);const row={...user,expires_at:new Date(now()+p.minutes*60000).toISOString()};sessions.set(p.hash,row);audit.push({principalId:user.id,principalType:"user",event:"iam.login",outcome:"ok",provider:p.provider,traceId:p.traceId});return row;},
    async session({hash}){const s=sessions.get(hash);return s&&Date.parse(s.expires_at)>now()?s:null;},
    async revoke({hash,traceId}){const s=sessions.get(hash);sessions.delete(hash);if(s)audit.push({principalId:s.id,event:"iam.logout",outcome:"ok",traceId});return s;},
    async audit(row){audit.push(row);},async logs(){return {items:audit,nextCursor:null};},async cleanup(){}
  };
}
const b64=x=>Buffer.from(JSON.stringify(x)).toString('base64url');
const cookie=res=>res.headers.getSetCookie().map(c=>c.split(';')[0]).filter(c=>!c.endsWith('=')).join('; ');
function request(runtime,path,{method='GET',jar='',foreign=false}={}){
 return runtime.handle(new Request(origin+path,{method,headers:{...(method==='POST'?{Origin:foreign?'https://evil.example':origin}:{}),...(jar?{Cookie:jar}:{})}}));
}
test('visitor identity is issued once, explicitly touched, expires after 7 days and is not recreated by read-only polling',async()=>{
 let time=Date.parse('2026-12-30T00:00:00Z');const store=fixture(()=>time),rt=createIamRuntime({store,origin,now:()=>time});
 assert.equal((await (await request(rt,'/api/auth/session')).json()).identity,null);
 const first=await request(rt,'/api/auth/visitor',{method:'POST'}),jar=cookie(first),a=(await first.json()).identity;
 assert.equal(a.type,'visitor');assert.match(jar,/__Host-cc_visitor=/);assert.match(first.headers.getSetCookie()[0],/Secure; HttpOnly; SameSite=Lax/);
 assert.equal(Date.parse(a.expiresAt)-time,7*DAY);
 time+=DAY;
 const read=(await (await request(rt,'/api/auth/session',{jar})).json()).identity;assert.equal(read.expiresAt,a.expiresAt);
 const next=(await (await request(rt,'/api/auth/visitor',{method:'POST',jar})).json()).identity;assert.equal(next.id,a.id);assert.equal(Date.parse(next.expiresAt)-time,7*DAY);
 time+=7*DAY+1;
 const expired=(await (await request(rt,'/api/auth/visitor',{method:'POST',jar})).json()).identity;assert.notEqual(expired.id,a.id);assert.equal(store.visitors.size,1);
 assert.equal((await request(rt,'/api/auth/visitor',{method:'POST',foreign:true})).status,403);
 assert.equal(store.records.filter(r=>r.event==='iam.visitor.created').length,2);
});
test('Google code flow validates RSA signature, nonce, audience and consumes state; logout restores valid visitor',async()=>{
 const time=Date.parse('2026-12-30T00:00:00Z'),store=fixture(()=>time);
 const {publicKey,privateKey}=await crypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
 const jwk={...await crypto.subtle.exportKey('jwk',publicKey),kid:'test-key',alg:'RS256',use:'sig'};
 let nonce='',badAudience=false,exchangeCount=0;
 const fetcher=async(url,options)=>{
   assert.equal(options.redirect,'error');
   if(url.includes('/certs'))return Response.json({keys:[jwk]});
   assert.equal(url,'https://oauth2.googleapis.com/token');exchangeCount++;
   assert.ok(new URLSearchParams(options.body).get('code_verifier'));
   const header=b64({alg:'RS256',kid:'test-key'}),payload=b64({iss:'https://accounts.google.com',aud:badAudience?'wrong':clientId,sub:'stable-google-id',nonce,iat:time/1000,exp:time/1000+600,name:'Test Account',email_verified:true,email:'test@example.invalid'});
   const signature=await crypto.subtle.sign('RSASSA-PKCS1-v1_5',privateKey,new TextEncoder().encode(header+'.'+payload));
   return Response.json({id_token:header+'.'+payload+'.'+Buffer.from(signature).toString('base64url')});
 };
 const rt=createIamRuntime({store,origin,google:{clientId,clientSecret:'test-only-secret'},fetcher,now:()=>time});
 const guest=await request(rt,'/api/auth/visitor',{method:'POST'}),visitorJar=cookie(guest),visitor=(await guest.json()).identity;
 async function begin(){const start=await request(rt,'/api/auth/google/start',{method:'POST',jar:visitorJar});assert.equal(start.status,200);const url=new URL((await start.json()).location);nonce=url.searchParams.get('nonce');assert.equal(url.searchParams.get('code_challenge_method'),'S256');return {jar:visitorJar+'; '+cookie(start),state:url.searchParams.get('state')};}
 const a=await begin();
 const path='/api/auth/google/callback?code=test-code&state='+a.state;
 assert.match((await request(rt,path,{jar:visitorJar})).headers.get('location'),/auth=failed/);
 assert.equal(exchangeCount,0);
 const done=await request(rt,path,{jar:a.jar});assert.equal(done.headers.get('location'),origin+'/');const userJar=cookie(done);
 const user=(await (await request(rt,'/api/auth/session',{jar:visitorJar+'; '+userJar})).json()).identity;assert.equal(user.type,'user');
 assert.equal((await request(rt,path,{jar:a.jar})).headers.get('location'),origin+'/?auth=failed');assert.equal(exchangeCount,1);
 const logout=await request(rt,'/api/auth/logout',{jar:visitorJar+'; '+userJar,method:'POST'});assert.equal((await logout.json()).identity.id,visitor.id);
 assert.equal((await (await request(rt,'/api/auth/session',{jar:userJar})).json()).identity,null);
 const b=await begin();const second=await request(rt,'/api/auth/google/callback?code=test-code&state='+b.state,{jar:b.jar});
 assert.equal((await (await request(rt,'/api/auth/session',{jar:cookie(second)})).json()).identity.id,user.id);
 badAudience=true;const c=await begin();assert.equal((await request(rt,'/api/auth/google/callback?code=wrong&state='+c.state,{jar:c.jar})).headers.get('location'),origin+'/?auth=failed');
 assert.ok(store.records.some(r=>r.principalId===user.id&&r.event==='iam.login'));assert.doesNotMatch(JSON.stringify(store.records),/test-only-secret|test-code|test@example/);
});
test('network allowlist, shared IAM policy CLI and asset injection',async()=>{
 const store=fixture(Date.now),token=Symbol(),system=createSystem({authorize:t=>t===token?{id:'admin',role:'admin'}:null});installIamManagement(system,store,undefined,id=>identityHandler(store,id));
 const cli=createDiagnosis({source:system.source(token)});
 try{const initial=await cli.execute('iam policy get');assert.equal(initial.visitorDays,7);const next=await cli.execute('iam policy configure -VisitorDays 8 -Revision 0 -Confirm');assert.equal(next.visitorDays,8);assert.equal((await cli.execute('system api list -Module iam')).items.some(x=>x.id==='iam.oauth.begin'),true);await assert.rejects(cli.execute('iam policy configure -VisitorDays 9 -Revision 0 -Confirm'),e=>e.code==='REVISION_CONFLICT');}finally{cli.dispose();}
 const network=createNetwork({fetcher:()=>{throw Error('must not call');}});await assert.rejects(network.request({id:'unregistered'}),e=>e.code==='UNKNOWN_PROVIDER');
 assert.throws(()=>network.register('a','http://evil.example','GET'),e=>e.code==='INVALID_PROVIDER');
 const asset=await serveAsset(new Request(origin+'/'),{fetch:async()=>new Response("<head><meta content=\"connect-src 'none'\"></head>",{headers:{'Content-Type':'text/html'}})});assert.match(await asset.text(),/cc-auth-enabled/);
});
test('administrator scrypt password verifier rejects empty/wrong password and accepts correct hash',async()=>{
 const hash=await hashAdminPassword('test-only-password');assert.doesNotMatch(hash,/test-only-password/);const verify=createAdminVerifier(hash);assert.equal(await verify(''),false);assert.equal(await verify('incorrect-password'),false);assert.equal(await verify('test-only-password'),true);assert.throws(()=>createAdminVerifier(''));
});

test('telemetry is bound to server-resolved visitor and rejects forged principal',async()=>{
 const store=fixture(Date.now),events=[],rt=createIamRuntime({store,origin,audit:e=>events.push(e)});
 const boot=await request(rt,'/api/auth/visitor',{method:'POST'}),jar=cookie(boot),identity=(await boot.json()).identity;
 const post=(body,cookies=jar)=>rt.handle(new Request(origin+'/api/auth/telemetry',{method:'POST',headers:{Origin:origin,Cookie:cookies},body:JSON.stringify(body)}));
 assert.equal((await post([{event:'ui.init'}],'')).status,401);
 assert.equal((await post([{event:'ui.init',principalId:'forged'}])).status,400);
 assert.equal((await post([{event:'ui.init'}])).status,200);
 const event=events.find(e=>e.event==='ui.telemetry');
 assert.equal(event.principalId,identity.id);assert.equal(event.clientReported,true);
 assert.doesNotMatch(JSON.stringify(events),/__Host-cc_visitor/);
});

test('Cloudflare worker import and static assets do not generate random values outside runtime handlers',async t=>{
 const original=crypto.randomUUID.bind(crypto);let inHandler=false,calls=0;
 t.mock.method(crypto,'randomUUID',()=>{
   assert.ok(inHandler,'Cloudflare prohibits crypto.randomUUID during module evaluation');
   calls++;return original();
 });
 const {default:worker}=await import('./backend/cloudflare-worker.mjs');
 assert.equal(calls,0);
 const staticRes=await worker.fetch(new Request(origin+'/'),{ASSETS:{fetch:async()=>new Response('<head></head>',{headers:{'Content-Type':'text/html'}})}});
 assert.equal(staticRes.status,200);assert.match(await staticRes.text(),/cc-auth-enabled/);assert.equal(calls,0);
 inHandler=true;
 // Missing configuration fails closed, without using real database or credentials.
 const res=await worker.fetch(new Request(origin+'/api/auth/session'),{CLUSTER_ORIGIN:origin});
 assert.equal(res.status,503);assert.equal((await res.json()).code,'SERVICE_UNAVAILABLE');
 assert.equal(calls,1,'Instance identifier is created lazily inside the handler');
 const again=await worker.fetch(new Request(origin+'/api/auth/session'),{CLUSTER_ORIGIN:origin});
 assert.equal(again.status,503);assert.equal(calls,1,'One identifier is retained for the isolate');
});

test('browser identity bootstrap bypasses a frozen tab for existing identities and shares one inflight request',async()=>{
 const {createAuthClient}=await import('./ui/auth-client.mjs');
 for(const type of ['visitor','user']){
  const identity={id:'confirmed',type},calls=[];
  const client=createAuthClient({enabled:true,locks:{request(){assert.fail('Existing identity must not acquire bootstrap lock');}},fetcher:async(path,init)=>{
   calls.push([path,init.method]);return Response.json({identity});
  }});
  const first=client.ensure(),second=client.ensure();
  assert.equal(first,second);await first;
  assert.deepEqual(client.snapshot(),{identity,error:false});
  assert.deepEqual(calls,type==='visitor'?[['/api/auth/session','GET'],['/api/auth/visitor','POST']]:[['/api/auth/session','GET']]);
 }
});

test('browser bootstrap recovers the identity of another tab after bounded lock failure without creating a second visitor',async()=>{
 const {createAuthClient}=await import('./ui/auth-client.mjs');
 const identity={id:'other-tab',type:'visitor'};let session=null,posts=0,locks=0;
 const client=createAuthClient({enabled:true,locks:{async request(_name,options){locks++;assert.ok(options.signal);session=identity;throw new DOMException('Timed out','TimeoutError');}},fetcher:async(path)=>{
  if(path.endsWith('/visitor'))posts++;
  return Response.json({identity:session});
 }});
 await client.ensure();assert.deepEqual(client.snapshot(),{identity,error:false});assert.equal(posts,0);assert.equal(locks,1);
});

test('browser bootstrap rechecks server session under shared lock; genuine outage stays retryable',async()=>{
 const {createAuthClient}=await import('./ui/auth-client.mjs');
 const identity={id:'same-cookie',type:'visitor'};let session=null,posts=0,creates=0,offline=false,tail=Promise.resolve();
 const lock={request(_name,_opts,fn){const run=tail.then(fn);tail=run.catch(()=>{});return run;}};
 const fetcher=async(path)=>{
  if(offline)return Response.json({code:'SERVICE_UNAVAILABLE'},{status:503});
  if(path.endsWith('/visitor')){posts++;if(!session){creates++;session=identity;}}
  return Response.json({identity:session});
 };
 const a=createAuthClient({enabled:true,fetcher,locks:lock}),b=createAuthClient({enabled:true,fetcher,locks:lock});
 await Promise.all([a.ensure(),b.ensure()]);assert.equal(creates,1);assert.equal(posts,2);
 assert.deepEqual(a.snapshot(),b.snapshot());
 offline=true;await a.ensure();assert.equal(a.snapshot().error,true);assert.equal(creates,1);
 offline=false;await a.ensure();assert.deepEqual(a.snapshot(),{identity,error:false});assert.equal(creates,1);
});

test('browser identity rejects malformed success and recovers if POST response was lost after cookie set',async()=>{
 const {createAuthClient}=await import('./ui/auth-client.mjs');let session=null,posts=0;
 const identity={id:'persisted',type:'visitor'};
 const client=createAuthClient({enabled:true,locks:null,fetcher:async(path)=>{
  if(path.endsWith('/visitor')){posts++;session=identity;throw Error('Network disconnected after response headers');}
  return Response.json({identity:session});
 }});
 await client.ensure();assert.deepEqual(client.snapshot(),{identity,error:false});assert.equal(posts,1);
 const malformed=createAuthClient({enabled:true,locks:null,fetcher:async()=>Response.json({})});
 await malformed.ensure();assert.deepEqual(malformed.snapshot(),{identity:null,error:true});
});

test('identity failure clears authority, preserves blacklist fence, and recovers by GET without replay',async()=>{
 const {createAuthClient}=await import('./ui/auth-client.mjs');
 const trace='12345678-1234-1234-1234-123456789abc',calls=[],changes=[];
 let time=1000,response=()=>Response.json({identity:{id:'a',type:'member',memberLevel:1}});
 const client=createAuthClient({enabled:true,locks:null,now:()=>time,onChange:(a,b)=>changes.push([a.type,b?.type??null,a.id,b?.id??null]),fetcher:async(path,options)=>{calls.push([path,options.method]);return response();}});
 await client.ensure();assert.equal(client.state().phase,'verified');
 response=()=>Response.json({code:'SERVICE_UNAVAILABLE'},{status:503,headers:{'X-CC-Trace-ID':trace}});
 await client.ensure({refreshOnly:true});assert.deepEqual(client.snapshot(),{identity:null,error:true});
 assert.equal(client.state().code,'SERVICE_UNAVAILABLE');assert.equal(client.state().trace,trace);
 assert.equal(calls.filter(([,m])=>m==='POST').length,0);
 response=()=>Response.json({identity:{id:'a',type:'blacklist'}});
 await client.ensure({refreshOnly:true});assert.equal(client.state().blocked,true);
 assert.deepEqual(changes,[['member','blacklist','a','a']]);
 response=()=>Response.json({code:'BACKPRESSURE'},{status:429});
 const before=calls.length;await client.ensure();assert.equal(calls.length,before+1);
 assert.equal(client.state().blocked,true);assert.equal(client.snapshot().identity,null);assert.equal(client.localReadIdentity(),null);
 await client.ensure({refreshOnly:true});assert.equal(calls.length,before+1,'Do not hammer an overloaded identity service');
 time+=5001;
 response=()=>Response.json({identity:null});
 await client.ensure({refreshOnly:true});assert.equal(client.state().phase,'unavailable');assert.equal(client.snapshot().identity,null);
 assert.equal(client.state().blocked,true);
 response=()=>Response.json({identity:{id:'b',type:'user'}});
 await client.ensure({refreshOnly:true});assert.equal(client.state().blocked,false);
 assert.deepEqual(changes.at(-1),['blacklist','user','a','b']);
});

test('one transient read retry recovers initial bootstrap; ambiguous POST is never replayed automatically',async()=>{
 const {createAuthClient}=await import('./ui/auth-client.mjs');
 let reads=0,writes=0,session=null;
 const client=createAuthClient({enabled:true,locks:null,fetcher:async(path)=>{
   if(path.endsWith('/session')){reads++;if(reads===1)return Response.json({code:'SERVICE_UNAVAILABLE'},{status:503});return Response.json({identity:session});}
   writes++;throw Error('lost response');
 }});
 await client.ensure();assert.equal(writes,1);assert.equal(reads,3);assert.equal(client.snapshot().error,true);
 session={id:'a',type:'visitor'};await client.ensure({refreshOnly:true});assert.equal(client.snapshot().identity.id,'a');assert.equal(writes,1);
});

test('registered identity lookup and cookie-free read do not depend on guest policy',async()=>{
 const store=fixture(Date.now);let policies=0;store.policy=async()=>{policies++;throw Error('guest policy offline');};
 const rt=createIamRuntime({store,origin});
 const token='a'.repeat(43),hash=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(token))).toString('base64url');
 store.sessions.set(hash,{id:'registered',kind:'user',expires_at:new Date(Date.now()+60000).toISOString()});
 const result=await request(rt,'/api/auth/session',{jar:'__Host-cc_user='+token});
 assert.equal(result.status,200);assert.equal((await result.json()).identity.id,'registered');
 assert.equal((await request(rt,'/api/auth/session')).status,200);assert.equal(policies,0);
 const denied=await request(rt,'/api/auth/visitor',{method:'POST',foreign:true});
 assert.equal(denied.status,403);assert.match(denied.headers.get('x-cc-trace-id'),/^[0-9a-f-]{36}$/i);
});

test('Workers policy refresh never lets a stalled invocation poison another request',async()=>{
 const {runtimePolicyDefaults}=await import('./contracts/public/iam-policy.mjs');
 let entered,release,calls=0;const started=new Promise(r=>entered=r),stalled=new Promise(r=>release=r);
 const store=fixture(Date.now);
 store.runtimeGet=async()=>{if(++calls===1){entered();await stalled;}return {revision:0,values:{...runtimePolicyDefaults}};};
 const rt=createIamRuntime({store,origin,edge:true});
 const first=request(rt,'/api/auth/session');
 await started;
 let timer;try{
   const second=await Promise.race([request(rt,'/api/auth/session'),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('second request blocked by unrelated first')),500);})]);
   assert.equal(second.status,200);assert.equal((await second.json()).identity,null);assert.equal(calls,2);
   const next=await request(rt,'/api/auth/session');assert.equal(next.status,200);assert.equal(calls,2,'completed policy data can be reused');
 }finally{clearTimeout(timer);release();await first;}
});

test('gateway logs safe stage and cross-request context cause without leaking error text',async()=>{
 const {createGateway}=await import('./modules/net/gateway.mjs');const audit=[];
 const gateway=createGateway({origin,prepare:async()=>{throw Error('Cannot perform I/O on behalf of a different request. private-cookie=must-not-log');},invoke(){assert.fail('must not dispatch');},audit:e=>audit.push(e)});
 const response=await gateway(new Request(origin+'/api/auth/session'));
 assert.equal(response.status,503);assert.equal(audit.at(-1).stage,'PREPARE');assert.equal(audit.at(-1).cause,'EDGE_REQUEST_CONTEXT');
 assert.equal(response.headers.get('X-CC-Trace-ID'),audit.at(-1).traceId);
 assert.doesNotMatch(JSON.stringify(audit),/private-cookie|must-not-log/);
 const {safeErrorEvent}=await import('./backend/edge-log.mjs');
 assert.equal(safeErrorEvent({outcome:'ok'}),null);
 const safe=safeErrorEvent({...audit.at(-1),principalId:'secret-id',cookie:'secret-cookie',message:'secret-message',body:'secret-body'});
 assert.deepEqual(safe,audit.at(-1));assert.doesNotMatch(JSON.stringify(safe),/secret/);
});

test('Worker log sink retains successful client reports with bounded fields only',async()=>{
 const {safeLogEvent}=await import('./backend/edge-log.mjs');
 const traceId=crypto.randomUUID(),value=safeLogEvent({event:'ui.telemetry',reportedEvent:'ui.init',clientReported:true,principalType:'visitor',principalId:'private',traceId,outcome:'ok',count:2,durationMs:12,body:'secret'});
 assert.deepEqual(value,{event:'ui.telemetry',reportedEvent:'ui.init',clientReported:true,outcome:'ok',principalType:'visitor',traceId,count:2,durationMs:12});
 assert.equal(safeLogEvent({event:'ui.telemetry',reportedEvent:'unknown',clientReported:true}),null);
 assert.equal(safeLogEvent({event:'ui.telemetry',reportedEvent:'ui.init',clientReported:false}),null);
 assert.equal(safeLogEvent({event:'ui.telemetry',reportedEvent:'ui.init',clientReported:true}).outcome,'reported');
});

test('device identity hint is never authority; confirmed expiry recovers as a fresh visitor',async()=>{
 const {createAuthClient,identityRecordKey}=await import('./ui/auth-client.mjs'),memory=new Map([[identityRecordKey,JSON.stringify({id:'forged',type:'user'})]]);
 const storage={getItem:k=>memory.get(k),setItem:(k,v)=>memory.set(k,v),removeItem:k=>memory.delete(k)};
 let server={id:'real',type:'user'},posts=0,offline=false,invalidations=[];
 const client=createAuthClient({enabled:true,locks:null,storage,onChange:(a,b)=>invalidations.push([a.id,b?.id]),fetcher:async(path)=>{
  if(offline)throw Error('offline');if(path.endsWith('/visitor')){posts++;server={id:'visitor-'+posts,type:'visitor'};}return Response.json({identity:server});
 }});
 assert.equal(client.snapshot().identity,null);await client.ensure();assert.equal(client.snapshot().identity.id,'real');assert.equal(JSON.parse(memory.get(identityRecordKey)).id,'real');
 offline=true;await client.ensure({refreshOnly:true});assert.equal(posts,0);assert.equal(JSON.parse(memory.get(identityRecordKey)).id,'real');
 offline=false;server=null;await client.ensure({refreshOnly:true});assert.equal(posts,1);assert.equal(client.snapshot().identity.id,'visitor-1');assert.deepEqual(invalidations,[['real',undefined]]);
 server=null;await client.ensure({refreshOnly:true});assert.equal(client.snapshot().identity.id,'visitor-2');assert.equal(JSON.parse(memory.get(identityRecordKey)).id,'visitor-2');
});

test('P0: transient backpressure preserves current document local-only read scope, never cloud identity or guest bootstrap',async()=>{
 const {createAuthClient}=await import('./ui/auth-client.mjs');
 let time=1000,calls=0,blocked=false;
 const client=createAuthClient({enabled:true,locks:null,now:()=>time,fetcher:async(_p,req)=>{
   calls++;assert.equal(req.method,'GET');
   return blocked?Response.json({code:'BACKPRESSURE'},{status:429,headers:{'Retry-After':'5'}}):Response.json({identity:{id:'a',type:'user'}});
 }});
 await client.ensure({refreshOnly:true});assert.equal(client.snapshot().identity.id,'a');
 blocked=true;await client.ensure({refreshOnly:true});
 assert.equal(client.snapshot().identity,null);assert.equal(client.localReadIdentity().id,'a');
 await client.ensure({refreshOnly:true});assert.equal(calls,2);
 time+=5001;blocked=false;await client.ensure({refreshOnly:true});assert.equal(client.snapshot().identity.id,'a');
 client.dispose();
});
