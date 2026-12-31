// Standalone Railway worker entry point for long-running durable storage jobs.
// Only runs when explicitly deployed; shares the same runtime/service composition.
import http from 'node:http';
import {createNeonStorageStore} from '../providers/neon/storage-store.mjs';
import {createR2S3Store} from '../providers/cloudflare/storage.mjs';
import {createIamRuntime} from '../runtime/iam-runtime.mjs';
import {createIdentityProfile} from '../runtime/identity-profile.mjs';

const port=Number(process.env.PORT??8080);
const intervalMs=Math.max(1000,Number(process.env.STORAGE_JOB_INTERVAL_MS??15000));
const databaseUrl=process.env.DATABASE_URL_2;

function createWorker({metadata=databaseUrl?createNeonStorageStore({url:databaseUrl}):null,
  objects=createR2S3Store({endpoint:process.env.R2_ENDPOINT,bucket:process.env.R2_BUCKET,accessKeyId:process.env.R2_ACCESS_KEY_ID,secretAccessKey:process.env.R2_SECRET_ACCESS_KEY}),
  runtime=null}={}){
  const configured=Boolean(metadata&&objects);
  const audit=event=>console.info(JSON.stringify({ts:new Date().toISOString(),worker:'railway',...event}));
  // Shared runtime constructs browser gateways, but this standalone host exposes
  // only /health. Use a reserved HTTPS origin; no external route is registered.
  const service=runtime??(configured?createIamRuntime({origin:'https://storage-worker.invalid',store:createIdentityProfile({url:databaseUrl}),storageMetadata:metadata,storageObjects:objects,audit}):null);
  let stopping=false,timer=null,active=null,ready=false;
  const controller=new AbortController();

  async function tick(){
    if(stopping||!service||active)return;
    active=(async()=>{await Promise.all([metadata.probe(),objects.probe()]);ready=true;await service.runScheduled({signal:controller.signal});})()
      .catch(err=>{ready=false;console.error(JSON.stringify({ts:new Date().toISOString(),worker:'railway',event:'tick.failed',code:err?.code??'ERROR'}));})
      .finally(()=>{active=null;});
    await active;
  }

  const server=http.createServer((req,res)=>{
    if(req.url==='/health'){
      const ok=!stopping&&configured&&ready;
      res.writeHead(ok?200:503,{'Content-Type':'application/json','Cache-Control':'no-store'});
      res.end(JSON.stringify({ok,configured,stopping}));
      return;
    }
    res.writeHead(404,{'Content-Type':'application/json'});
    res.end(JSON.stringify({code:'NOT_FOUND'}));
  });

  async function start(){
    await new Promise(resolve=>server.listen(port,resolve));
    timer=setInterval(()=>{void tick();},intervalMs);
    timer.unref?.();
    void tick();
    console.info(JSON.stringify({ts:new Date().toISOString(),worker:'railway',event:'started',port,configured}));
  }

  async function stop(){
    if(stopping)return;
    stopping=true;
    if(timer)clearInterval(timer);
    controller.abort();
    if(active)await active;
    await new Promise(resolve=>server.close(resolve));
    console.info(JSON.stringify({ts:new Date().toISOString(),worker:'railway',event:'stopped'}));
  }

  return {start,stop,tick};
}

if(process.argv[1]&&new URL(import.meta.url).pathname===process.argv[1]){
  const worker=createWorker();
  process.on('SIGTERM',()=>{void worker.stop().finally(()=>process.exit(0));});
  process.on('SIGINT',()=>{void worker.stop().finally(()=>process.exit(0));});
  void worker.start();
}

export {createWorker};
