// Trusted, single-writer deployment entry point. No browser or public credentials.
import {randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {createSystem} from '../runtime/system.mjs';
import {installDatabaseProfile as installDatabase} from '../runtime/database-profile.mjs';
import {openStateDirectory} from '../infrastructure/persistence/state-file.mjs';

export function neonNodes(env=process.env){
  const configs=['DATABASE_URL','DATABASE_URL_2','DATABASE_URL_3'].map((credential,i)=>{
    let url;
    try{url=new URL(env[credential]);}catch{throw Error('Missing or invalid '+credential);}
    if(!['postgres:','postgresql:'].includes(url.protocol)||!url.hostname.endsWith('.neon.tech')||!url.username||!url.password||url.searchParams.get('sslmode')==='disable')throw Error('Invalid Neon TLS credential reference: '+credential);
    const endpoint=url.hostname.replace(/-pooler(?=\.)/,'');
    const expected=env['CLUSTER_EXPECTED_DB0'+(i+1)+'_ENDPOINT'];
    if(expected&&endpoint!==expected)throw Error('Unexpected Neon endpoint for '+credential);
    const cluster='DB0'+(i+1),id='clustercode-db-0'+(i+1);
    return {id,cluster,group:id,endpoint,credential,role:'primary',provider:'neon'};
  });
  if(new Set(configs.map(c=>c.endpoint)).size!==3)throw Error('Three distinct primary Neon endpoints are required.');
  return configs;
}
export async function bindNeon({state,nodes,adapter,verify=false,log=()=>{}}){
  const token=Symbol('deployment'),system=createSystem({...state,authorize:k=>k===token?{id:'neon-deployment',role:'admin'}:null});
  const service=installDatabase(system,{...state.database,audit:state.audit,...(adapter?{adapter}:{})});
  const call=(op,args={})=>system.invokeInternal('database.'+op,args);
  const topology=()=>call('topology.get');
  const change=async(op,args)=>call(op,{...args,revision:(await topology()).revision,confirm:true});
  try{
    // Verify all local existing bindings before making any update. Never silently reassign or undrain.
    const existing=state.database.initial?.nodes??{};
    for(const n of nodes){
      const old=Object.hasOwn(existing,n.id)?existing[n.id]:null;
      if(old&&(old.status==='draining'||Object.keys(n).some(k=>old[k]!==n[k])))throw Error('Existing node binding differs: '+n.id);
      if(Object.values(existing).some(o=>o.id!==n.id&&(o.endpoint===n.endpoint||o.group===n.group)))throw Error('Endpoint or storage group already registered.');
    }
    for(const n of nodes){
      let current=existing[n.id];
      if(!current)current=(await change('node.register',n)).node;
      const result=current.status==='online'?await call('node.health',{id:n.id}):(await change('node.validate',{id:n.id})).node;
      if(result.observation.health!=='healthy')throw Error('Node validation did not report healthy: '+n.id);
      log(n.cluster+' registered and healthy');
    }
    if(verify){
      // Only on fresh, dedicated provisioning databases. A new random namespace
      // prevents overwriting existing records; use one shard, not a full backup.
      const namespace='deployment-smoke:'+randomUUID(),value={ok:true},key='probe';
      if(Object.keys((await topology()).shards).length)throw Error('Smoke requires a fresh topology; use normal binding for an existing deployment.');
      const records=['DB01','DB02'].map(cluster=>({cluster,namespace,key}));
      let backup;
      try{
        for(const r of records){
          await call('execute',{...r,type:'put',value,...(r.cluster==='DB01'?{ttlMs:60000}:{})});
          const result=await call('query',r);
          if(!result.found||result.value?.ok!==true)throw Error(r.cluster+' readback failed.');
          log(r.cluster+' real write and read passed');
        }
        const {shard}=await call('shard.locate',records[1]);
        backup=await change('backup.create',{shard,target:nodes[2].id});
        if(backup.count!==1||!(await call('backup.verify',{id:backup.id})).verified)throw Error('DB03 backup verification failed.');
        log('DB03 real checksum backup passed');
      }finally{
        if(backup)await change('backup.delete',{id:backup.id});
        for(const r of records){
          await call('execute',{...r,type:'delete'});
          if((await call('query',r)).found)throw Error('Smoke cleanup failed: '+r.cluster);
        }
      }
      log('Smoke records and backup removed');
    }
    return await call('cluster.list');
  }finally{await service.close();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  let state;
  try{
    if(process.argv.slice(2).some(a=>a!=='--verify'))throw Error('Usage: node scripts/register-neon.mjs [--verify]');
    const nodes=neonNodes(),verify=process.argv.includes('--verify');
    if(verify&&process.env.CLUSTER_NEON_FRESH_DEPLOYMENT!=='1')throw Error('Explicit fresh deployment opt-in required for smoke.');
    state=openStateDirectory(process.env.CLUSTER_ADMIN_STATE_DIR??'.cluster-code-admin');
    await bindNeon({state,nodes,verify,log:message=>console.log(message)});
  }catch(error){console.error('Neon binding failed:',error.code??'DEPLOYMENT_ERROR');process.exitCode=1;}
  finally{await state?.close();}
}
