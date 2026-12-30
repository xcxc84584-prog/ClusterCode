// Production smoke: never reads an administrator secret; one synthetic wrong
// candidate only, after the deployment's public assets match the expected build.
import {readFile} from 'node:fs/promises';
import {createHash,randomBytes} from 'node:crypto';
import {fileURLToPath} from 'node:url';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const safeCode=value=>typeof value==='string'&&/^[A-Z][A-Z0-9_]{0,63}$/.test(value)?value:'UNAVAILABLE';
const assets=['ui/diagnosis.css','ui/workspace.css'];
export async function verifyLiveEdge({origin,fetcher=fetch,readAsset=path=>readFile(new URL('../dist/'+path,import.meta.url)),sleep=ms=>new Promise(r=>setTimeout(r,ms)),log=console.log}={}){
 let target;
 try{target=new URL(origin);}catch{throw Error('Invalid canonical Worker origin');}
 if(target.protocol!=='https:'||target.origin!==origin||!/^clustercode\.[a-z0-9-]+\.workers\.dev$/.test(target.hostname))throw Error('Use the dedicated clustercode Worker origin');
 const request=(path,init={})=>fetcher(origin+path,{redirect:'error',cache:'no-store',signal:AbortSignal.timeout(10000),...init});
 const expected=await Promise.all(assets.map(async path=>[path,sha(await readAsset(path))]));
 const check=async()=>{
  const home=await request('/');if(!home.ok||!(await home.text()).includes('cc-auth-enabled'))throw Error('Worker UI not activated');
  const providers=await request('/api/auth/provider');if(!providers.ok||!JSON.stringify(await providers.json()).includes('google'))throw Error('Google provider not configured');
  const session=await request('/api/auth/session');if(!session.ok||!Object.hasOwn(await session.json(),'identity'))throw Error('DB02 identity lookup unavailable');
  const diagnosis=await request('/diagnosis/');if(!diagnosis.ok||!(await diagnosis.text()).includes('cc-auth-enabled'))throw Error('Diagnosis Worker UI not activated');
  for(const [path,digest] of expected){
   const res=await request('/'+path);if(!res.ok||sha(Buffer.from(await res.arrayBuffer()))!==digest)throw Error('Expected deployed asset does not match: '+path);
  }
  const denied=await request('/api/diagnosis/execute',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json','X-CC-Diagnosis-Mode':'admin'},body:JSON.stringify({line:'whoami'})});
  if(denied.status!==401)throw Error('Diagnosis admin authentication gate failed');
 };
 for(let i=0;i<6;i++){try{await check();break;}catch(error){if(i===5)throw error;await sleep(5000);}}
 log('Live edge, Google provider, read-only IAM, admin gate and expected UI assets passed.');
 // Allow the matched release to settle before the one costly crypto attempt.
 await sleep(3000);
 const synthetic=randomBytes(32).toString('hex'),started=Date.now();
 const login=await request('/api/diagnosis/admin',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({password:synthetic}),signal:AbortSignal.timeout(30000)});
 let code='NON_JSON';
 if((login.headers.get('content-type')??'').includes('application/json')){
  try{code=safeCode((await login.json()).code);}catch{code='INVALID_JSON';}
 }
 const trace=login.headers.get('x-cc-trace-id')??'';
 const ray=login.headers.get('cf-ray')??'';
 // Do not emit response body, synthetic password, cookies or unvalidated headers.
 const cookie=login.headers.has('set-cookie');
 log(JSON.stringify({check:'admin-negative',status:login.status,code,elapsedMs:Date.now()-started,trace:/^[0-9a-f-]{36}$/i.test(trace)?trace:null,ray:/^[0-9a-f]{8,32}-[A-Z]{3}$/i.test(ray)?ray:null,setCookie:cookie}));
 if(login.status!==401||code!=='INVALID_CREDENTIALS'||cookie)throw Error('Live hosted administrator cryptographic verification failed');
 log('Live hosted administrator verifier rejected a synthetic password. Real password requires owner acceptance.');
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1])await verifyLiveEdge({origin:process.env.CLUSTER_ORIGIN});
