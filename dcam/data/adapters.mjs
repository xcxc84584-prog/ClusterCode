import {fail} from '../../contracts/primitives.mjs';

// Providers advertise only implemented capabilities. An unavailable capability
// cannot be called through a fallback or accidentally admitted into a cluster.
export const capabilityMethods=Object.freeze({
  'health':['validate','health'],
  'managed-storage':['read','write'],
  'transaction':['write'],
  'ttl':['purge'],
  'snapshot':['snapshot','importShard'],
  'logical-backup':['saveBackup','loadBackup','listBackups','deleteBackup'],
  'read-replica':['read'],
  'topology-discovery':['discoverTopology'],
  'provider-metrics':['metrics'],
  'incremental-backup':['createIncremental','restoreIncremental']
});
const baseline=['validate','health','close'];
export function createAdapters(){
  const adapters=new Map();
  function get(id){const a=adapters.get(id);if(!a)fail('UNKNOWN_PROVIDER','Provider not registered.');return a;}
  function requireCapabilities(id,...caps){const a=get(id);if(caps.some(cap=>!a.capabilities.includes(cap)))fail('CAPABILITY_UNAVAILABLE','Provider does not support the requested capability.');return a;}
  return {
    register(id,adapter){
      const caps=adapter?.capabilities;
      if(typeof id!=='string'||!/^[a-z][a-z0-9-]{0,31}$/.test(id)||adapters.has(id)||!Array.isArray(caps)||!caps.length||caps.length>Object.keys(capabilityMethods).length||new Set(caps).size!==caps.length||caps.some(c=>!Object.hasOwn(capabilityMethods,c))||!caps.includes('health'))fail('INVALID_ADAPTER','Invalid or duplicate provider.');
      const methods=new Set([...baseline,...caps.flatMap(c=>capabilityMethods[c])]);
      if([...methods].some(m=>typeof adapter[m]!=='function'))fail('INVALID_ADAPTER','Advertised capability has no implementation.');
      if(caps.some(c=>['transaction','ttl','snapshot','read-replica'].includes(c))&&!caps.includes('managed-storage'))fail('INVALID_ADAPTER','Storage capabilities require managed-storage.');
      const entry={capabilities:Object.freeze([...caps])};
      for(const m of methods)entry[m]=adapter[m].bind(adapter);
      adapters.set(id,Object.freeze(entry));
    },
    remove(id){if(!adapters.delete(id))fail('UNKNOWN_PROVIDER','Provider not registered.');},
    get,requireCapabilities,
    describe(id){const a=get(id);return {id,capabilities:Object.keys(capabilityMethods).map(capability=>({id:capability,status:a.capabilities.includes(capability)?'supported':'unavailable'}))};},
    list(){return [...adapters].map(([id,a])=>({id,capabilities:[...a.capabilities]}));}
  };
}
