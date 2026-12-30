import {localApi} from './api-contract.mjs';
const agentShape={id:'string',parent:'string|null',name:'string',status:'idle|waiting|running|error',workMode:'boolean',busy:'boolean?',completed:'boolean?'};
const demoAgent={id:'room-example',parent:null,name:'Example',status:'idle',workMode:false};
export const apiContracts=[
  localApi('agent.get','get','Read an immutable agent record.',{id:'string'},{agent:agentShape},{id:'room-example'},demoAgent),
  localApi('agent.list','list','Page agent records by insertion order.',{limit:'integer 1–100',cursor:'integer >=0'},{items:agentShape,nextCursor:'integer|null'},{limit:10,cursor:0},{items:[demoAgent],nextCursor:null}),
  localApi('agent.children','children','Read child records (null denotes roots).',{id:'string|null'},{items:agentShape},{id:null},[demoAgent]),
  localApi('agent.create','addRoot','Create a root agent; parent is owned by the index.',{agent:agentShape},'boolean',demoAgent,true),
  localApi('agent.remove','remove','Remove IDs and reconnect surviving descendants.',{ids:'Set<string>'},'void',{ids:['room-example']},null),
  localApi('agent.state.update','update','Update agent state without changing ID or parent.',{id:'string',changes:{name:'string?',status:'string?',workMode:'boolean?',busy:'boolean?',completed:'boolean?'}},'boolean',{id:'room-example',changes:{status:'running'}},true)
];
