import {fail} from '../../contracts/primitives.mjs';

// The storage backend owns the single-writer lock for its entire lifetime.
// CAS alone is NOT a distributed execution/fencing authority.
export function createTopologyStore({initial,load,compareAndSwap,mode='single-writer',durable=false}){
  if(mode!=='single-writer'||typeof compareAndSwap!=='function'||(load!==undefined&&typeof load!=='function'))fail('INVALID_TOPOLOGY_STORE','Only a single-writer synchronous CAS store is currently supported.');
  const sync=value=>{if(value?.then)fail('INVALID_TOPOLOGY_STORE','Store methods must be synchronous.');return value;};
  const loaded=load?sync(load()):undefined;
  if(loaded&&loaded.revision<initial.revision)fail('INVALID_STATE','Authoritative topology revision regressed.');
  let current=structuredClone(loaded??initial),faulted=false;
  return {
    status:()=>({mode,durable:durable===true,reloadable:typeof load==='function',faulted}),
    snapshot:()=>structuredClone(current),
    assertWritable(){if(faulted)fail('TOPOLOGY_FAULTED','Persisted topology is uncertain; refresh from the authoritative store or restart.');},
    commit(next,expected){
      this.assertWritable();
      if(current.revision!==expected||next.revision!==expected+1)fail('REVISION_CONFLICT','Topology revision changed.');
      try{if(sync(compareAndSwap(structuredClone(next),expected))===false)fail('REVISION_CONFLICT','Topology CAS rejected.');current=structuredClone(next);}catch(e){faulted=true;throw e;}
    },
    reload(validate){
      if(!load)fail('SERVICE_UNAVAILABLE','No authoritative reload adapter configured.');
      const next=sync(load())??(current.revision===0?current:null);
      if(!next||next.revision<current.revision)fail('INVALID_STATE','Authoritative topology is missing or regressed.');
      validate(next);current=structuredClone(next);faulted=false;return structuredClone(current);
    }
  };
}
