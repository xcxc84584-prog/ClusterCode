import {localApi} from './api-contract.mjs';
const bindingShape={id:'integer',name:'string',type:'API Key|MCP|CLI'};
export const apiContracts=[
  localApi('binding.list','list','Read local binding names and types, not credentials.',{}, {items:bindingShape},{},[]),
  localApi('binding.create','create','Create a local configuration label only.',{name:'string <=80',type:'API Key|MCP|CLI'},bindingShape,{name:'Example',type:'CLI'},{id:1,name:'Example',type:'CLI'}),
  localApi('binding.remove','remove','Remove one local configuration label.',{id:'integer'},'boolean',{id:1},true)
];
