import {fail} from '../api-registry.mjs';
export function createAdapters(){
  const adapters=new Map();
  const methods=['validate','health','read','write','purge','snapshot','importShard','saveBackup','loadBackup','listBackups','deleteBackup','close'];
  return {
    register(id,adapter){if(!/^[a-z][a-z0-9-]{0,31}$/.test(id)||adapters.has(id)||!Array.isArray(adapter?.capabilities)||methods.some(m=>typeof adapter[m]!=='function'))fail('INVALID_ADAPTER','Invalid or duplicate provider.');adapters.set(id,adapter);},
    remove(id){if(!adapters.delete(id))fail('UNKNOWN_PROVIDER','Provider not registered.');},
    get(id){const a=adapters.get(id);if(!a)fail('UNKNOWN_PROVIDER','Provider not registered.');return a;},
    list(){return [...adapters].map(([id,a])=>({id,capabilities:[...a.capabilities]}));}
  };
}
