// Local/system agents can use the same Cloudflare CLI Engine without a browser.
// Usage: node scripts/diagnosis-cli.mjs https://clustercode.<account>.workers.dev
// Use agent "token" interactively (history disabled), or inject CC_AGENT_TOKEN
// directly into the process environment via a secret manager.
import {createInterface} from 'node:readline/promises';
import {validSecret} from '../modules/iam/edge-password.mjs';
const origin=process.argv[2];
if(!origin||process.argv.length!==3||new URL(origin).origin!==origin||!origin.startsWith('https://'))throw Error('Specify canonical HTTPS origin only.');
let token=process.env.CC_AGENT_TOKEN??null;
if(token&&!validSecret(token))throw Error('Invalid delegated credential.');
const reader=createInterface({input:process.stdin,output:process.stdout,terminal:process.stdin.isTTY,historySize:0});
async function remote(line,credential=token,endpoint="execute"){
 if(!credential)throw Error('Use agent "token" first.');
 const res=await fetch(origin+'/api/diagnosis/'+endpoint,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+credential},body:JSON.stringify(endpoint==="session"?{}:{line}),signal:AbortSignal.timeout(60000)});
 const data=await res.json();if(!res.ok)throw Error(data.code??'SERVICE_UNAVAILABLE');return data.result;
}
try{for await(const line of reader){
 const value=line.trim();if(!value)continue;if(value==='exit')break;
 if(/^agent\s+["']/i.test(value)){const match=/^agent\s+(?:"([A-Za-z0-9_-]{43})"|'([A-Za-z0-9_-]{43})')$/i.exec(value);if(!match){console.error('INVALID_CREDENTIAL');continue;}try{const next=match[1]??match[2],actor=await remote('',next,'session');token=next;console.log(JSON.stringify(actor));}catch(e){console.error(e.message);}continue;}
 if(value==='user'||value==='logout'){token=null;console.log('Signed out.');continue;}
 try{console.log(JSON.stringify(await remote(value),null,2));}catch(e){console.error(e.message);}
}}finally{token=null;reader.close();}
