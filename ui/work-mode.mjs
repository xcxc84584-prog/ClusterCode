// Work visibility belongs to the conversation, not the running job. A finished
// conversation remains discoverable until reviewed and left. General-mode
// jobs still run independently.
const patch=(agent,changes,index)=>index?.update?index.update(agent.id,changes):Object.assign(agent,changes);
export function setWorkMode(agent, enabled, agents = [agent]) {
  if (!agent) return;
  const children = new Map();
  for (const a of typeof agents.children === 'function' ? [] : agents) {
    if (!children.has(a.parent)) children.set(a.parent, []);
    children.get(a.parent).push(a);
  }
  const seen = new Set(), stack = [agent];
  while (stack.length) {
    const a = stack.pop();
    if (seen.has(a.id)) continue;
    seen.add(a.id);
    patch(a,{workMode:Boolean(enabled),reviewedCompletion:false},agents);
    if (!enabled) {
      for (const child of agents.children?.(a.id) ?? children.get(a.id) ?? []) stack.push(child);
    }
  }
}
export function enterConversation(agent,agents) {
  if(agent?.workMode && agent.completed) patch(agent,{reviewedCompletion:true},agents);
}
export function leaveConversation(agent, agents) {
  if(agent?.workMode && agent.completed && agent.reviewedCompletion) setWorkMode(agent,false,agents);
}
export function beginTask(agent) {
  agent.completed=false;agent.reviewedCompletion=false;agent.status='running';
}
export function finishTask(agent, stopped) {
  agent.completed=!stopped;agent.reviewedCompletion=false;agent.status='idle';
}
export const isWorking = a => a.workMode && a.status === 'running';
export const isWaiting = a => a.workMode && a.status !== 'running';
export function visibleParent(agent, agents) {
  let id=agent.parent;
  const seen = new Set([agent.id]);
  while(id && !seen.has(id)){
    seen.add(id);
    const parent=agents.find(a=>a.id===id);
    if(!parent)return null;
    if(isWorking(parent))return parent.id;
    id=parent.parent;
  }
  return null;
}


// Index visible parents once per projection. Insertion order determines the
// order of siblings, even when non-working ancestors are skipped.
export function projectWork(index) {
  const waiting = [], working = [], visibleParents = new Map();
  const queue = [...index.children(null)];
  for (let position = 0; position < queue.length; position++) {
    const agent = queue[position];
    const parent = index.get(agent.parent);
    visibleParents.set(agent.id, parent && isWorking(parent) ? parent.id : visibleParents.get(parent?.id) ?? null);
    for (const child of index.children(agent.id)) queue.push(child);
  }
  const branches = new Map();
  for (const agent of index.values()) {
    if (isWaiting(agent)) waiting.push(agent);
    if (!isWorking(agent)) continue;
    working.push(agent);
    const parent = visibleParents.get(agent.id);
    if (!branches.has(parent)) branches.set(parent, []);
    branches.get(parent).push(agent);
  }
  return {waiting, working, branches};
}

export function flattenWork(branches, expanded) {
  const rows = [], stack = (branches.get(null) ?? []).map(agent => ({agent, depth:0})).reverse();
  while (stack.length) {
    const {agent, depth} = stack.pop();
    const children = branches.get(agent.id);
    const open = expanded.has(agent.id);
    rows.push({agent, depth, hasChildren:!!children?.length, open});
    if (!open || !children) continue;
    for (let i = children.length - 1; i >= 0; i--) stack.push({agent:children[i], depth:depth + 1});
  }
  return rows;
}
