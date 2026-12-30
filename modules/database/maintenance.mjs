import {fail} from '../../contracts/primitives.mjs';

// A single topology editor, with explicit data-domain exclusions. Data leases
// are acquired synchronously before invoking a provider; no lock spans an
// unrelated shard. Global maintenance is still required for reload and reset.
export function createMaintenance(){
  let held=null,active=0,probes=0;
  const shards=new Map(),probeClusters=new Map();
  const match=(scope,key)=>scope==='*'||scope===key||key.startsWith(scope+':');
  const affects=(scopes,key)=>scopes.some(s=>match(s,key));
  const clusterAffected=(scopes,cluster)=>scopes.some(s=>s==='*'||s===cluster||s.startsWith(cluster+':'));
  function assertData(key){if(held&&affects(held,key))fail('DATABASE_BUSY','Maintenance is running for this data scope.');}
  function acquireData(key){
    assertData(key);active++;shards.set(key,(shards.get(key)??0)+1);
    return ()=>{active--;const count=shards.get(key)-1;if(count)shards.set(key,count);else shards.delete(key);};
  }
  function acquireProbe(cluster){
    if(held&&clusterAffected(held,cluster))return null;
    probes++;probeClusters.set(cluster,(probeClusters.get(cluster)??0)+1);
    return ()=>{probes--;const count=probeClusters.get(cluster)-1;if(count)probeClusters.set(cluster,count);else probeClusters.delete(cluster);};
  }
  async function edit(scopes,work){
    if(held||[...shards.keys()].some(key=>affects(scopes,key))||[...probeClusters.keys()].some(c=>clusterAffected(scopes,c)))fail('DATABASE_BUSY','Retry after conflicting operations finish.');
    held=[...scopes];try{return await work();}finally{held=null;}
  }
  return {assertData,acquireData,acquireProbe,edit,probeAllowed:c=>!held||!clusterAffected(held,c),status:()=>({active,probes,maintenance:held!==null,maintenanceScopes:held?[...held]:[]})};
}
