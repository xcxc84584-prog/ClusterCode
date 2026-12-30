import {fail} from '../../contracts/primitives.mjs';

// DB02 identity is a transactional capability, not a KV shard. Only the
// authoritative storage group may serve it. Never retry uncertain mutations
// against an unrelated primary. Both runtime profiles bind this same adapter.
const methodNames={'put-flow':'putFlow','consume-flow':'consumeFlow'};
export function identityHandler(store,id){
  const op=id.split('.').at(-1),method=id.startsWith('database.control.')?'control'+op[0].toUpperCase()+op.slice(1):id.startsWith('database.identity.')?'identity'+op[0].toUpperCase()+op.slice(1):id.startsWith('database.diagnosis.')?'diagnosis'+op[0].toUpperCase()+op.slice(1):id.startsWith('database.runtime.')?'runtime'+op[0].toUpperCase()+op.slice(1):id.startsWith('database.task.')?'task'+op[0].toUpperCase()+op.slice(1):methodNames[op]??op;
  if(!store)return undefined;
  if(typeof store[method]!=='function')return undefined;
  return (args,context={})=>{
    if(context.signal?.aborted)fail('CANCELLED','Identity request cancelled.');
    return store[method](args,context);
  };
}
