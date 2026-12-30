import {fail} from '../../contracts/primitives.mjs';

// Immutable validated tree. Paths contain direct edges, not arbitrary ancestors.
export function createModuleTree(manifest){
  const {root,nodes,apiOwners,trustedRegistrationOwner}=structuredClone(manifest);
  if(!nodes||!Object.hasOwn(nodes,root)||!apiOwners||!Object.hasOwn(nodes,trustedRegistrationOwner))fail('INVALID_MODULE_TREE','Missing root, owners or trusted registration branch.');
  const parents=new Map(),paths=new Map(),visiting=new Set();
  for(const [id,children] of Object.entries(nodes)){
    if(!/^[a-z][a-z0-9-]*$/.test(id)||!Array.isArray(children)||children.length>2||new Set(children).size!==children.length)fail('INVALID_MODULE_TREE','Invalid binary node: '+id);
    for(const child of children){if(!Object.hasOwn(nodes,child)||parents.has(child)||child===root)fail('INVALID_MODULE_TREE','Missing or multiply owned child: '+child);parents.set(child,id);}
  }
  function visit(id,path){
    if(visiting.has(id)||paths.has(id))fail('INVALID_MODULE_TREE','Cycle or duplicate path.');
    visiting.add(id);paths.set(id,Object.freeze([...path,id]));
    const heights=nodes[id].map(child=>visit(child,[...path,id]));
    if(Math.abs((heights[0]??0)-(heights[1]??0))>1)fail('INVALID_MODULE_TREE','Unbalanced node: '+id);
    visiting.delete(id);return 1+Math.max(0,...heights);
  }
  visit(root,[]);
  if(paths.size!==Object.keys(nodes).length||Object.values(apiOwners).some(id=>!paths.has(id)))fail('INVALID_MODULE_TREE','Unreachable node or API owner.');
  const own=id=>{if(!paths.has(id))fail('UNKNOWN_MODULE',id);return paths.get(id);};
  return Object.freeze({
    root,path:own,children:id=>{own(id);return [...nodes[id]];},
    direct:(parent,child)=>parents.get(child)===parent,
    owner:id=>Object.hasOwn(apiOwners,id)?apiOwners[id]:trustedRegistrationOwner,
    describe:()=>({root,nodes:structuredClone(nodes),apiOwners:structuredClone(apiOwners),trustedRegistrationOwner})
  });
}
