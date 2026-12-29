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

  const children = new Map();
  function rebuildChildren() {
    children.clear();
    for (const agent of byId.values()) addChild(agent);
  }
  function addChild(agent) {
    if (!children.has(agent.parent)) children.set(agent.parent, []);
    children.get(agent.parent).push(agent);
  }
  rebuildChildren();

  return {
    get: id => byId.get(id),
    values: () => byId.values(),
    children: id => children.get(id) ?? [],
    addRoot(agent) {
      if (byId.has(agent.id)) return false;
      agent.parent = null;
      byId.set(agent.id, agent);
      addChild(agent);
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
        if (survivingParent.has(agent.parent)) agent.parent = survivingParent.get(agent.parent);
      }
      rebuildChildren();
    }
  };
}
