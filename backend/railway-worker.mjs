// Standalone Railway worker entry point for long-running durable storage jobs.
// Only runs when explicitly deployed; shares the same runtime/service composition.
import http from 'node:http';
import {createNeonStorageStore} from '../providers/neon/storage-store.mjs';
import {createR2BlockStore} from '../providers/cloudflare/storage.mjs';
import {createStorageService} from '../modules/storage/service.mjs';
import {createStorageJobRunner} from '../modules/task/storage-jobs.mjs';

const port=Number(process.env.PORT??8080);
const intervalMs=Math.max(1000,Number(process.env.STORAGE_JOB_INTERVAL_MS??15000));
const databaseUrl=process.env.DATABASE_URL_2;

function createWorker(){
  const metadata=databaseUrl?createNeonStorageStore({url:databaseUrl}):null;
  const objects=createR2BlockStore(null);
  const service=createStorageService({metadata,objects});
  const runJobs=createStorageJobRunner({
    call:(id,args,ctx)=>service.handlers[id](args,ctx),
    audit:event=>console.info(JSON.stringify({ts:new Date().toISOString(),worker:'railway',...event}))
  });
  let stopping=false,timer=null,active=null;
  const controller=new AbortController();

  async function tick(){
    if(stopping||!metadata)return;
    active=runJobs({maxJobs:4},{signal:controller.signal})
      .catch(err=>console.error(JSON.stringify({ts:new Date().toISOString(),worker:'railway',event:'tick.failed',code:err?.code??'ERROR'})))
      .finally(()=>{active=null;});
    await active;
  }

  const server=http.createServer((req,res)=>{
    if(req.url==='/health'){
      const ok=!stopping;
      res.writeHead(ok?200:503,{'Content-Type':'application/json','Cache-Control':'no-store'});
      res.end(JSON.stringify({ok,configured:Boolean(metadata),stopping}));
      return;
    }
    res.writeHead(404,{'Content-Type':'application/json'});
    res.end(JSON.stringify({code:'NOT_FOUND'}));
  });

  async function start(){
    await new Promise(resolve=>server.listen(port,resolve));
    timer=setInterval(()=>{void tick();},intervalMs);
    timer.unref?.();
    console.info(JSON.stringify({ts:new Date().toISOString(),worker:'railway',event:'started',port,configured:Boolean(metadata)}));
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
