// Work visibility belongs to the conversation, not the running job. A finished
// conversation remains discoverable until reviewed and left. General-mode
// jobs still run independently.
export function setWorkMode(agent, enabled, agents = [agent]) {
  if (!agent) return;
  const children = new Map();
  for (const a of agents) {
    if (!children.has(a.parent)) children.set(a.parent, []);
    children.get(a.parent).push(a);
  }
  const seen = new Set(), stack = [agent];
  while (stack.length) {
    const a = stack.pop();
    if (seen.has(a.id)) continue;
    seen.add(a.id);
    a.workMode = Boolean(enabled);
    a.reviewedCompletion = false;
    if (!enabled) stack.push(...(children.get(a.id) || []));
  }
}
export function enterConversation(agent) {
  if(agent?.workMode && agent.completed) agent.reviewedCompletion=true;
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
