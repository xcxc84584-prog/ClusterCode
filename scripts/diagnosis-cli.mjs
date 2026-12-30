// Remote Diagnosis client. No local management state or credential persistence.
// Usage: node scripts/diagnosis-cli.mjs https://clustercode.<account>.workers.dev
import {createInterface} from 'node:readline/promises';
import {Writable} from 'node:stream';
import {validSecret} from '../modules/iam/edge-password.mjs';
const origin=process.argv[2];
if(!origin||process.argv.length!==3||new URL(origin).origin!==origin||!origin.startsWith('https://'))throw Error('Specify canonical HTTPS origin only.');
let token=process.env.CC_AGENT_TOKEN??null,mode=token?'agent':'user';
if(token&&!validSecret(token))throw Error('Invalid delegated credential.');
const cookies=new Map(),tty=!!process.stdin.isTTY;
const names=new Set(['__Host-cc_visitor','__Host-cc_user','__Host-cc_admin']);
let muted=false;
const output=new Writable({write(chunk,_encoding,callback){if(!muted)process.stdout.write(chunk);callback();}});
output.isTTY=tty;output.columns=process.stdout.columns;
const reader=createInterface({input:process.stdin,output,terminal:tty,historySize:0});
async function request(path,body={},opts={}){
 const m=opts.mode??mode,credential=opts.token??token;
 const headers={'Content-Type':'application/json',...(m==='agent'?{Authorization:'Bearer '+credential}:{Origin:origin,Cookie:[...cookies].map(([k,v])=>k+'='+v).join('; '),...(m==='admin'?{'X-CC-Diagnosis-Mode':'admin'}:{})})};
 const res=await fetch(origin+path,{method:'POST',headers,body:JSON.stringify(body),signal:AbortSignal.timeout(60000),redirect:'error'});
 // Only the exact expected cookie names and opaque local values are accepted.
 for(const cookie of res.headers.getSetCookie()){
  const [key,value]=cookie.split(';',1)[0].split('=');if(!names.has(key))continue;
  if(!value)cookies.delete(key);else if(validSecret(value))cookies.set(key,value);
 }
 const data=await res.json();if(!res.ok)throw Error(data.code??'SERVICE_UNAVAILABLE');return data;
}
const remote=(line,opts={})=>request('/api/diagnosis/execute',{line},opts).then(x=>x.result);
async function visitor(){if(!cookies.has('__Host-cc_visitor'))await request('/api/auth/visitor',{}, {mode:'user'});}
async function session(opts){return (await request('/api/diagnosis/session',{},opts)).result;}
async function line(raw){
 const value=raw.trim();if(!value)return true;if(value==='exit')return false;
 try{
  if(/^agent\s+["']/i.test(value)){
   const m=/^agent\s+(?:"([A-Za-z0-9_-]{43})"|'([A-Za-z0-9_-]{43})')$/i.exec(value);if(!m)throw Error('INVALID_CREDENTIAL');
   const next=m[1]??m[2],actor=await session({mode:'agent',token:next});token=next;mode='agent';console.log(JSON.stringify(actor));return true;
  }
  if(/^\/?admin(?:\s|$)/i.test(value)){
   if(!tty||!/^\/?admin$/i.test(value))throw Error('Use admin in an interactive terminal with hidden password prompt.');
   let password;process.stdout.write('Password: ');muted=true;try{password=await reader.question('');}finally{muted=false;process.stdout.write('\n');}
   try{await request('/api/diagnosis/admin',{password},{mode:'user'});}finally{password=null;}
   const actor=await session({mode:'admin'});mode='admin';token=null;console.log(JSON.stringify(actor));return true;
  }
  if(/^(?:user|\/?logout)$/i.test(value)){
   if(cookies.has('__Host-cc_admin'))await request('/api/diagnosis/logout',{}, {mode:'user'});
   token=null;mode='user';await visitor();console.log(JSON.stringify(await session({mode:'user'})));return true;
  }
  if(mode==='user')await visitor();
  console.log(JSON.stringify(await remote(value),null,2));
 }catch(e){console.error(e.message);}
 return true;
}
try{
 if(tty){while(await line(await reader.question('CC:\\> '))){}}
 else {for await(const value of reader)if(!await line(value))break;}
}finally{token=null;cookies.clear();reader.close();}
