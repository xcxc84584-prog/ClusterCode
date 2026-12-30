// Agent identities and parent links are owned by this collection.
export function createAgentIndex(initial = []) {
  const byId = new Map();
  for (const agent of initial) {
    if (typeof agent.id === 'string' && agent.id && !byId.has(agent.id)) {
      byId.set(agent.id, {...agent});
    }
  }

  // Detach one link per cycle and treat missing parents as roots.
  const checked = new Set();
  for (const agent of byId.values()) {
    const path = new Set();
    let current = agent;
    while (current && !checked.has(current.id)) {
      path.add(current.id);
      const parent = byId.get(current.parent);
      if (!parent || path.has(parent.id)) {
        current.parent = null;
        break;
      }
      current = parent;
    }
    for (const id of path) checked.add(id);
  }

  for (const [id,agent] of byId) byId.set(id,Object.freeze(agent));
  const children = new Map();
  function rebuildChildren() {
    children.clear();
    for (const agent of byId.values()) addChild(agent);
  }
  function addChild(agent) {
    if (!children.has(agent.parent)) children.set(agent.parent, []);
    children.get(agent.parent).push(agent.id);
  }
  rebuildChildren();

  return {
    get: id => byId.get(id),
    values: () => byId.values(),
    list({limit=100,cursor=0}={}){
      if(!Number.isSafeInteger(limit)||limit<1||limit>100||!Number.isSafeInteger(cursor)||cursor<0)throw new RangeError('Invalid page');
      const items=[];let i=0;
      for(const item of byId.values()){if(i++<cursor)continue;if(items.length===limit)break;items.push(item);}
      return {items,nextCursor:cursor+items.length<byId.size?cursor+items.length:null};
    },
    children: id => (children.get(id) ?? []).map(key=>byId.get(key)),
    update(id,changes) {
      const agent=byId.get(id);if(!agent)return false;
      const {id:_,parent:__,...patch}=changes;
      byId.set(id,Object.freeze({...agent,...patch}));return true;
    },
    addRoot(agent) {
      if (byId.has(agent.id)) return false;
      const record=Object.freeze({...agent,parent:null});
      byId.set(record.id,record);
      addChild(record);
      return true;
    },
    remove(ids) {
      const survivingParent = new Map();
      for (const id of ids) {
        if (survivingParent.has(id) || !byId.has(id)) continue;
        const path = [];
        let parent = id;
        while (ids.has(parent) && !survivingParent.has(parent)) {
          path.push(parent);
          parent = byId.get(parent)?.parent ?? null;
        }
        const replacement = survivingParent.get(parent) ?? parent;
        for (const removed of path) survivingParent.set(removed, replacement);
      }
      for (const id of ids) byId.delete(id);
      for (const agent of byId.values()) {
        if (survivingParent.has(agent.parent)) byId.set(agent.id,Object.freeze({...agent,parent:survivingParent.get(agent.parent)}));
      }
      rebuildChildren();
    }
  };
}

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
