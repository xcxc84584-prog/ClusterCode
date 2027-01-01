import {edgeAdmissionLeaseMs,createAdmission} from '../../contracts/admission.mjs';
const json=(status,body,extra={})=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer',...extra}});
const cookieName='__Host-cc_admin';
const cookie=(value,age)=>cookieName+'='+value+'; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age='+Math.max(0,Math.floor(age));
const credentials=req=>Object.fromEntries((req.headers.get('cookie')??'').split(';').map(s=>s.trim().split('=')).filter(([k,v])=>['__Host-cc_visitor','__Host-cc_user',cookieName].includes(k)&&/^[A-Za-z0-9_-]{43}$/.test(v??'')));
const bearer=req=>/^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.headers.get('authorization')??'')?.[1];
async function body(req,signal){
 if(!req.headers.get('content-type')?.toLowerCase().startsWith('application/json'))throw Object.assign(Error('JSON required'),{code:'INVALID_REQUEST'});
 const reader=req.body?.getReader(),chunks=[];let length=0;
 if(!reader)throw Object.assign(Error('JSON required'),{code:'INVALID_REQUEST'});
 const abort=()=>{void reader.cancel().catch(()=>{});};signal?.addEventListener('abort',abort,{once:true});
 try{while(true){if(signal?.aborted)throw Object.assign(Error('Request cancelled'),{code:'CANCELLED'});const {value,done}=await reader.read();if(signal?.aborted)throw Object.assign(Error('Request cancelled'),{code:'CANCELLED'});if(done)break;length+=value.byteLength;if(length>32768){await reader.cancel();throw Object.assign(Error('Request too large'),{code:'INVALID_REQUEST'});}chunks.push(value);}
  const bytes=new Uint8Array(length);let at=0;for(const c of chunks){bytes.set(c,at);at+=c.length;}
  const data=JSON.parse(new TextDecoder().decode(bytes));if(!data||typeof data!=='object'||Array.isArray(data))throw Error();return data;
 }catch(error){if(error.code==='CANCELLED')throw error;throw Object.assign(Error('Invalid request'),{code:'INVALID_REQUEST'});}finally{signal?.removeEventListener('abort',abort);reader.releaseLock();}
}
const status=code=>({INVALID_REQUEST:400,INVALID_SYNTAX:400,INVALID_PARAMETER:400,INVALID_FILTER:400,INVALID_VALUE:400,MISSING_VALUE:400,MISSING_PARAMETER:400,UNKNOWN_COMMAND:404,UNKNOWN_API:404,CONFIRM_REQUIRED:400,INVALID_IDENTITY:401,INVALID_CREDENTIALS:401,PERMISSION_DENIED:403,BACKPRESSURE:429,REVISION_CONFLICT:409,STALE_RESET_PLAN:409,UNKNOWN_RESET_JOB:404,UNKNOWN_RESET_TARGET:404,UNKNOWN_PROVIDER:404,UNKNOWN_MODULE:404,IDENTITY_LOCKED:403,CAPABILITY_UNAVAILABLE:503,ROUTE_UNAVAILABLE:503,OUTPUT_LIMIT:413,CANCELLED:408,OUTCOME_UNKNOWN:409,TIMEOUT:408}[code]??503);
const errorResponse=e=>{const code=typeof e?.code==='string'&&/^[A-Z_]+$/.test(e.code)?e.code:'SERVICE_UNAVAILABLE';return json(status(code),{code,message:code==='PASSWORD_VERIFIER_UNAVAILABLE'?'Administrator password verification unavailable.':status(code)===503?'Service unavailable.':code.replaceAll('_',' ').toLowerCase()});};
const versions=['2025-11-25','2025-06-18','2025-03-26'];
const tools=[
 {name:'diagnosis.execute',description:'Execute an authorized Diagnosis command (one line).',inputSchema:{type:'object',properties:{line:{type:'string',maxLength:8192}},required:['line'],additionalProperties:false}},
 {name:'diagnosis.help',description:'List commands or describe a command.',inputSchema:{type:'object',properties:{path:{type:'string'}},additionalProperties:false}},
 {name:'diagnosis.complete',description:'Complete authorized commands.',inputSchema:{type:'object',properties:{line:{type:'string'}},required:['line'],additionalProperties:false}},
 {name:'diagnosis.describe',description:'Read permitted API contracts.',inputSchema:{type:'object',properties:{id:{type:'string'}},required:['id'],additionalProperties:false}},
 {name:'diagnosis.status',description:'Get verified delegated identity.',inputSchema:{type:'object',properties:{},additionalProperties:false}},
 {name:'diagnosis.task',description:'Read an authorized durable task status.',inputSchema:{type:'object',properties:{id:{type:'string'}},required:['id'],additionalProperties:false}}
];
const rpc=(id,result,error=false)=>({status:200,body:{jsonrpc:'2.0',id:id??null,[error?'error':'result']:result}});
const simple=s=>typeof s==='string'&&/^[a-zA-Z0-9_.-]+$/.test(s);
export function createMcpDispatcher(invoke){return async({message:msg,version},ctx)=>{
 if(!ctx.actor||ctx.actor.actorType!=='agent')return {status:401,body:{code:'INVALID_IDENTITY'}};
 if(version&&!versions.includes(version))return {status:400,body:{code:'UNSUPPORTED_PROTOCOL'}};
 if(!msg||typeof msg!=='object'||Array.isArray(msg))return rpc(null,{code:-32600,message:'Invalid request'},true);
 const id=msg.id;
 if(msg.jsonrpc!=='2.0'||typeof msg.method!=='string'||id!==undefined&&typeof id!=='string'&&typeof id!=='number')return rpc(null,{code:-32600,message:'Invalid request'},true);
 if(id===undefined){if(msg.method.startsWith('notifications/'))return {status:202,body:null};return {status:400,body:null};}
 const p=msg.params??{};
 if(msg.method==='initialize')return rpc(id,{protocolVersion:versions.includes(p.protocolVersion)?p.protocolVersion:versions[0],capabilities:{tools:{listChanged:false}},serverInfo:{name:'diagnosis',version:'2.0.0'}});
 if(msg.method==='ping')return rpc(id,{});
 const visible=t=>t.name==='diagnosis.task'?ctx.actor.role==='admin'&&ctx.actor.scopes.includes('task.read'):t.name==='diagnosis.describe'||t.name==='diagnosis.status'?ctx.actor.scopes.includes('identity.read'):true;
 if(msg.method==='tools/list')return rpc(id,{tools:tools.filter(visible)});
 if(msg.method!=='tools/call')return rpc(id,{code:-32601,message:'Method not found'},true);
 if(!tools.some(t=>t.name===p.name&&visible(t)))return rpc(id,{code:-32602,message:'Unknown or unavailable tool'},true);
 const a=p.arguments??{};let line;
 if(p.name==='diagnosis.execute')line=a.line;
 else if(p.name==='diagnosis.help'){if(a.path!==undefined&&(typeof a.path!=='string'||!/^[a-zA-Z0-9 -]*$/.test(a.path)))return rpc(id,{code:-32602,message:'Invalid help path'},true);line='help '+(a.path??'diagnosis');}
 else if(p.name==='diagnosis.describe'&&simple(a.id))line='api describe -Id '+a.id;
 else if(p.name==='diagnosis.status')line='whoami';
 else if(p.name==='diagnosis.task'&&simple(a.id))line='task status -Id '+a.id;
 else if(p.name!=='diagnosis.complete')return rpc(id,{code:-32602,message:'Unknown tool or invalid arguments'},true);
 try{
  const result=p.name==='diagnosis.complete'?await invoke('diagnosis.complete',{line:a.line},ctx):await invoke('diagnosis.execute',{line},ctx);
  const text=JSON.stringify(result);if(text?.length>120000)throw Object.assign(Error(),{code:'OUTPUT_LIMIT'});
  return rpc(id,{content:[{type:'text',text:text??'null'}],isError:false});
 }catch(e){return rpc(id,{content:[{type:'text',text:e.code==='OUTCOME_UNKNOWN'?'OUTCOME_UNKNOWN · Trace '+ctx.traceId:e.code??'COMMAND_FAILED'}],isError:true});}
};}
export function createDiagnosisGateway({origin,invoke,policy,prepare=async()=>{},edge=false,now=Date.now}){
 const admission=createAdmission({now,leaseMs:edge?edgeAdmissionLeaseMs:0});
 return async (req,context={})=>{
  const traceId=context.traceId??crypto.randomUUID();
  const path=new URL(req.url).pathname,isMcp=path==='/mcp/diagnosis',auth=bearer(req),hasAuth=req.headers.has('authorization'),givenOrigin=req.headers.get('origin');
  if(new URL(req.url).origin!==origin||givenOrigin&&givenOrigin!==origin||!givenOrigin&&!hasAuth&&!isMcp||req.headers.get('sec-fetch-site')==='cross-site')return json(403,{code:'INVALID_ORIGIN'});
  if(!isMcp&&req.method!=='POST')return json(405,{code:'METHOD_NOT_ALLOWED'});
  if(isMcp&&!auth||hasAuth&&!auth)return json(401,{code:'INVALID_IDENTITY'},{'WWW-Authenticate':'Bearer'});
  const p=policy(),jar=credentials(req),adminLane=!hasAuth&&(path==='/api/diagnosis/admin'||path==='/api/diagnosis/logout'||req.headers.get('x-cc-diagnosis-mode')==='admin'&&!!jar[cookieName]);
  const deadlineAt=Math.min(context.deadlineAt??Infinity,Date.now()+p.diagnosisTimeoutMs);
  const permit=admission.acquire(adminLane?'admin':'ordinary',adminLane?(p.diagnosisAdminConcurrency??4):p.diagnosisConcurrency,{deadlineAt});
  if(!permit)return json(429,{code:'BACKPRESSURE'},{'X-CC-Trace-ID':traceId,'Retry-After':'5'});
  const timeout=AbortSignal.timeout(p.diagnosisTimeoutMs),signal=AbortSignal.any([context.signal??req.signal,timeout]);
  const ctx={...context,traceId,signal,deadlineAt,admissionLane:adminLane?'identity':'normal',transport:isMcp?'mcp':givenOrigin?'web':'internal'};
  const call=async(id,args,context=ctx)=>{if(context.signal?.aborted)throw Object.assign(Error('Request deadline exceeded'),{code:'CANCELLED'});const result=await invoke(id,args,context);if(context.signal?.aborted)throw Object.assign(Error('Request completed after deadline'),{code:['diagnosis.execute','iam.admin.authenticate','iam.admin.logout','mcp.dispatch'].includes(id)?'OUTCOME_UNKNOWN':'TIMEOUT'});return result;};
  try{
   // Ingress validation and admission precede configuration I/O; the overall
   // request deadline includes the refresh. No late response can start a mutation.
   let abort;
   try{await Promise.race([prepare(ctx),new Promise((_,reject)=>{abort=()=>reject(Object.assign(Error('Deadline'),{code:'TIMEOUT'}));if(signal.aborted)abort();else signal.addEventListener('abort',abort,{once:true});})]);}finally{if(abort)signal.removeEventListener('abort',abort);}
   if(signal.aborted)return json(408,{code:'TIMEOUT'});
   if(path==='/api/diagnosis/admin'){
    if(hasAuth||givenOrigin!==origin)return json(403,{code:'PERMISSION_DENIED'});
    const args=await body(req,signal),result=await call('iam.admin.authenticate',{password:args.password,replaceToken:jar[cookieName]},ctx);
    return json(200,{status:'authenticated',mode:'admin',expiresAt:result.expiresAt},{'Set-Cookie':cookie(result.token,(Date.parse(result.expiresAt)-Date.now())/1000)});
   }
   if(path==='/api/diagnosis/logout'){
    if(hasAuth||givenOrigin!==origin)return json(403,{code:'PERMISSION_DENIED'});
    await call('iam.admin.logout',{token:jar[cookieName]},ctx);return json(200,{mode:'user'},{'Set-Cookie':cookie('',0)});
   }
   const admin=req.headers.get('x-cc-diagnosis-mode')==='admin';
   const mode=auth?'agent':admin?'admin':'user';
   const actor=await call('iam.diagnosis.resolve',{mode,token:auth??jar[cookieName],visitorToken:jar['__Host-cc_visitor'],userToken:jar['__Host-cc_user']},ctx);
   const actorContext={...ctx,actor};
   if(isMcp){if(req.method!=='POST')return new Response(null,{status:405,headers:{Allow:'POST','Cache-Control':'no-store'}});let message;try{message=await body(req,signal);}catch(error){if(error.code==='CANCELLED')throw error;return json(400,{jsonrpc:'2.0',id:null,error:{code:-32700,message:'Invalid JSON'}});}const reply=await call('mcp.dispatch',{message,version:req.headers.get('mcp-protocol-version')},actorContext);return reply.body===null?new Response(null,{status:reply.status,headers:{'Cache-Control':'no-store'}}):json(reply.status,reply.body);}
   if(path==='/api/diagnosis/catalog')return json(200,await call('diagnosis.catalog',{},actorContext));
   if(path==='/api/diagnosis/execute')return json(200,{result:await call('diagnosis.execute',await body(req,signal),actorContext)});
   if(path==='/api/diagnosis/session'){const [result,catalog]=await Promise.all([call('diagnosis.identity.get',{},actorContext),call('diagnosis.catalog',{},actorContext)]);return json(200,{result,...catalog});}
   if(path==='/api/diagnosis/complete')return json(200,await call('diagnosis.complete',await body(req,signal),actorContext));
   return json(404,{code:'NOT_FOUND'});
  }catch(e){const response=errorResponse(e);response.headers.set('X-CC-Trace-ID',ctx.traceId);if(response.status===429)response.headers.set('Retry-After','5');return response;}finally{permit.release();}
 };
}
