// Agent identities and parent links are owned by this collection.
export function createAgentIndex(initial = [], {onChange=()=>{}}={}) {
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
      byId.set(id,Object.freeze({...agent,...patch}));onChange(id,byId.get(id));return true;
    },
    addRoot(agent) {
      if (byId.has(agent.id)) return false;
      const record=Object.freeze({...agent,parent:null});
      byId.set(record.id,record);
      addChild(record);onChange(record.id,record);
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
      for (const id of ids) if(byId.delete(id))onChange(id,null);
      for (const agent of byId.values()) {
        if (survivingParent.has(agent.parent)){byId.set(agent.id,Object.freeze({...agent,parent:survivingParent.get(agent.parent)}));onChange(agent.id,byId.get(agent.id));}
      }
      rebuildChildren();
    }
  };
}

export {apiContracts} from '../contracts/public/agent-index-apis.mjs';
