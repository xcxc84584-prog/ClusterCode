import {createCommandRegistry} from '../contracts/public/command-parser.mjs';
import {createAuthClient} from './auth-client.mjs';
// Browser credentials remain HttpOnly; delegated credentials are confined to memory.
// No localStorage, raw request logging, or token-bearing URLs.
export function createDiagnosisClient({fetcher=globalThis.fetch}={}){
 const browser=createAuthClient({enabled:true,fetcher});
 let mode='user',token=null,catalog=createCommandRegistry(),initial;
 async function request(path,body={},signal,override={}){
  const m=override.mode??mode,t=override.token??token;
  const res=await fetcher('/api/diagnosis/'+path,{method:'POST',credentials:'same-origin',cache:'no-store',signal,headers:{'Content-Type':'application/json',...(m==='admin'?{'X-CC-Diagnosis-Mode':'admin'}:{}),...(m==='agent'&&t?{Authorization:'Bearer '+t}:{})},body:JSON.stringify(body)});
  const data=await res.json();if(!res.ok){const trace=res.headers.get('x-cc-trace-id'),message=data.message??'Diagnosis unavailable.';throw Object.assign(Error(data.code==='OUTCOME_UNKNOWN'&&trace?message+' · Trace '+trace:message),{code:data.code??'SERVICE_UNAVAILABLE'});}return data;
 }
 function install(data){const next=createCommandRegistry();for(const d of data.commands??[])next.register({...d,run:()=>{}});catalog=next;}
 const ready=()=>initial??=(async()=>{await browser.ensure();install(await request('catalog'));})().catch(e=>{initial=null;throw e;});
 async function switchMode(next,nextToken,signal){
  const overrides={mode:next,token:nextToken};
  const session=await request('session',{},signal,overrides),commands=Array.isArray(session.commands)?session:await request('catalog',{},signal,overrides);
  mode=next;token=nextToken;install(commands);initial=Promise.resolve();return {mode,identity:session.result};
 }
 return {
  remote:true,ready,mode:()=>mode,
  complete(line){return catalog.complete(line);},
  login:async(password,{signal}={})=>{
   await request('admin',{password},signal,{mode:'user'});return switchMode('admin',null,signal);
  },
  agent:async(value,{signal}={})=>switchMode('agent',value,signal),
  logout:async({signal}={})=>{await request('logout',{},signal,{mode:'user'});token=null;mode='user';await browser.ensure();return switchMode('user',null,signal);},
  async executeLine(line,{signal}={}){await ready();return (await request('execute',{line},signal)).result;},
  async execute({path,args},{signal}={}){const quote=s=>'"'+String(s).replaceAll('`','``').replaceAll('"','`"')+'"';const line=path+Object.entries(args??{}).map(([k,v])=>' -'+k+(v===true?'':' '+quote(Array.isArray(v)?v.join(','):v))).join('');return this.executeLine(line,{signal});}
 };
}
