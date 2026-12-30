export const holdMs = 520;
export const pressSlop = 9;

export function trackPress(selector, {start = () => true, release, onDown = () => {}}) {
  let press = null;
  const cancel = () => { press = null; };
  document.addEventListener('pointerdown', e => {
    onDown();
    cancel();
    const node = e.target.closest(selector);
    if (!node || !e.isPrimary || e.button !== 0 || !start(node,e)) return;
    press = {id:e.pointerId, x:e.clientX, y:e.clientY, at:performance.now(), type:e.pointerType, node};
  }, true);
  document.addEventListener('pointermove', e => {
    if (press?.id === e.pointerId && Math.hypot(e.clientX - press.x, e.clientY - press.y) > pressSlop) cancel();
  }, true);
  document.addEventListener('pointerup', e => {
    if (!press || press.id !== e.pointerId) return;
    const current = press;
    cancel();
    if (current.node.isConnected && current.node.contains(e.target)) release(current, e);
  }, true);
  document.addEventListener('pointercancel', cancel, true);
  document.addEventListener('visibilitychange', () => { if (document.hidden) cancel(); });
  window.addEventListener('blur', cancel);
  return {cancel, type:() => press?.type};
}

export const normalizeRename = value => Array.from(value.trim()).slice(0,120).join('');

export function cancelRenameAfterClick(session, current, cancel) {
  setTimeout(() => {
    if (session === current()) cancel();
  }, 0);
}
