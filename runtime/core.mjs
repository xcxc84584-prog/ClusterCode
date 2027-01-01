import manifest from '../config/module-tree.json' with {type:'json'};
import {createModuleTree} from '../dcam/module/dependency-tree.mjs';
import {createAddressResolver} from '../dcam/address/api-address.mjs';
import {createApiRegistry} from '../dcam/module/api-registry.mjs';
import {createFabric} from '../fabric/dispatch.mjs';

// The edge and administrator profiles share the exact same composition core.
// An instance owns only local admission counters; persistence is injected.
export function createRuntimeCore({initial,persist,limits={},audit,now=Date.now,edge=false}={}){
  const tree=createModuleTree(manifest);
  const fabric=createFabric({tree,resolver:createAddressResolver(tree),limits,audit,now,edge});
  const api=createApiRegistry({initial,persist,dispatch:fabric.dispatch});
  return {tree,fabric,api};
}
