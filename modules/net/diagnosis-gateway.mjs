const json=(status,body,extra={})=>new Response(JSON.stringify(body),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer',...extra}});
const cookieName='__Host-cc_admin';
const cookie=(value,age)=>cookieName+'='+value+'; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age='+Math.max(0,Math.floor(age));
const credentials=req=>Object.fromEntries((req.headers.get('cookie')??'').split(';').map(s=>s.trim().split('=')).filter(([k,v])=>['__Host-cc_visitor','__Host-cc_user',cookieName].includes(k)&&/^[A-Za-z0-9_-]{43}$/.test(v??'')));
const bearer=req=>/^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.headers.get('authorization')??'')?.[1];
async function body(req){
 if(!req.headers.get('content-type')?.toLowerCase().startsWith('application/json'))throw Object.assign(Error('JSON required'),{code:'INVALID_REQUEST'});
 const reader=req.body?.getReader(),chunks=[];let length=0;
 if(!reader)throw Object.assign(Error('JSON required'),{code:'INVALID_REQUEST'});
 try{while(true){const {value,done}=await reader.read();if(done)break;length+=value.byteLength;if(length>32768){await reader.cancel();throw Object.assign(Error('Request too large'),{code:'INVALID_REQUEST'});}chunks.push(value);}
  const bytes=new Uint8Array(length);let at=0;for(const c of chunks){bytes.set(c,at);at+=c.length;}
  const data=JSON.parse(new TextDecoder().decode(bytes));if(!data||typeof data!=='object'||Array.isArray(data))throw Error();return data;
 }catch{throw Object.assign(Error('Invalid request'),{code:'INVALID_REQUEST'});}
}
const status=code=>({INVALID_REQUEST:400,INVALID_SYNTAX:400,INVALID_PARAMETER:400,INVALID_VALUE:400,MISSING_VALUE:400,MISSING_PARAMETER:400,UNKNOWN_COMMAND:404,UNKNOWN_API:404,CONFIRM_REQUIRED:400,INVALID_IDENTITY:401,INVALID_CREDENTIALS:401,PERMISSION_DENIED:403,BACKPRESSURE:429,REVISION_CONFLICT:409,CANCELLED:408}[code]??503);
const errorResponse=e=>{const code=e?.code??'SERVICE_UNAVAILABLE';return json(status(code),{code,message:status(code)===503?'Service unavailable.':code.replaceAll('_',' ').toLowerCase()});};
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
 if(msg.method==='tools/list')return rpc(id,{tools:tools.filter(t=>t.name!=='diagnosis.task'||ctx.actor.role==='admin'&&ctx.actor.scopes.includes('task.read'))});
 if(msg.method!=='tools/call')return rpc(id,{code:-32601,message:'Method not found'},true);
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
 }catch(e){return rpc(id,{content:[{type:'text',text:e.code??'COMMAND_FAILED'}],isError:true});}
};}
export function createDiagnosisGateway({origin,invoke,policy}){
 let active=0;
 return async req=>{
  const path=new URL(req.url).pathname,isMcp=path==='/mcp/diagnosis',auth=bearer(req),hasAuth=req.headers.has('authorization'),givenOrigin=req.headers.get('origin');
  if(new URL(req.url).origin!==origin||givenOrigin&&givenOrigin!==origin||!givenOrigin&&!hasAuth&&!isMcp||req.headers.get('sec-fetch-site')==='cross-site')return json(403,{code:'INVALID_ORIGIN'});
  if(!isMcp&&req.method!=='POST')return json(405,{code:'METHOD_NOT_ALLOWED'});
  if(isMcp&&!auth||hasAuth&&!auth)return json(401,{code:'INVALID_IDENTITY'},{'WWW-Authenticate':'Bearer'});
  const p=policy();if(active>=p.diagnosisConcurrency)return json(429,{code:'BACKPRESSURE'});
  active++;const timeout=AbortSignal.timeout(p.diagnosisTimeoutMs),signal=AbortSignal.any([req.signal,timeout]);
  const ctx={traceId:crypto.randomUUID(),signal,transport:isMcp?'mcp':givenOrigin?'web':'internal'};
  const jar=credentials(req);
  try{
   if(path==='/api/diagnosis/admin'){
    if(hasAuth||givenOrigin!==origin)return json(403,{code:'PERMISSION_DENIED'});
    const args=await body(req),result=await invoke('iam.admin.authenticate',{password:args.password},ctx);
    if(jar[cookieName])await invoke('iam.admin.logout',{token:jar[cookieName]},ctx);
    return json(200,{status:'authenticated',mode:'admin',expiresAt:result.expiresAt},{'Set-Cookie':cookie(result.token,(Date.parse(result.expiresAt)-Date.now())/1000)});
   }
   if(path==='/api/diagnosis/logout'){
    if(hasAuth||givenOrigin!==origin)return json(403,{code:'PERMISSION_DENIED'});
    await invoke('iam.admin.logout',{token:jar[cookieName]},ctx);return json(200,{mode:'user'},{'Set-Cookie':cookie('',0)});
   }
   const admin=req.headers.get('x-cc-diagnosis-mode')==='admin';
   const mode=auth?'agent':admin?'admin':'user';
   const actor=await invoke('iam.diagnosis.resolve',{mode,token:auth??jar[cookieName],visitorToken:jar['__Host-cc_visitor'],userToken:jar['__Host-cc_user']},ctx);
   const context={...ctx,actor};
   if(isMcp){if(req.method!=='POST')return new Response(null,{status:405,headers:{Allow:'POST','Cache-Control':'no-store'}});let message;try{message=await body(req);}catch{return json(400,{jsonrpc:'2.0',id:null,error:{code:-32700,message:'Invalid JSON'}});}const reply=await invoke('net.mcp.dispatch',{message,version:req.headers.get('mcp-protocol-version')},context);return reply.body===null?new Response(null,{status:reply.status,headers:{'Cache-Control':'no-store'}}):json(reply.status,reply.body);}
   if(path==='/api/diagnosis/catalog')return json(200,await invoke('diagnosis.catalog',{},context));
   if(path==='/api/diagnosis/execute')return json(200,{result:await invoke('diagnosis.execute',await body(req),context)});
   if(path==='/api/diagnosis/session')return json(200,{result:await invoke('diagnosis.identity.get',{},context)});
   if(path==='/api/diagnosis/complete')return json(200,await invoke('diagnosis.complete',await body(req),context));
   return json(404,{code:'NOT_FOUND'});
  }catch(e){return errorResponse(e);}finally{active--;}
 };
}
