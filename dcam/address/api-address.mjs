import {fail} from '../../contracts/primitives.mjs';

// Logical addresses never contain credentials, transport endpoints or a raw handler.
export function createAddressResolver(tree){
  return Object.freeze({
    resolve(id){
      if(typeof id!=='string'||!/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/.test(id))fail('INVALID_ADDRESS','Use a registered API ID.');
      const owner=tree.owner(id.split('.')[0]);
      return {id,address:'api://'+id.replaceAll('.','/'),owner,path:tree.path(owner)};
    }
  });
}
