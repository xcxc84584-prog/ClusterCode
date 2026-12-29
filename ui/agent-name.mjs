import { $, esc, icon, UI } from './components.mjs';

const suffix = ' : New Agent';
const maxName = 120;
export function defaultAgentName(message) {
  const first = String(message ?? '').trim().replace(/\s+/gu, ' ');
  return first ? Array.from(first).slice(0,maxName-suffix.length).join('') + suffix : 'New Agent';
}
export function agentNameButton(agent,t) {
  return '<button type="button" class="agent-name" data-agent-name="' + esc(agent.id) +
    '" aria-label="' + esc(t('renameAgent') + ': ' + agent.name) + '" title="' + esc(agent.name) +
    '" aria-keyshortcuts="Enter Space Shift+F10" aria-haspopup="dialog">' + esc(agent.name) + '</button>';
}

// Long-press is measured on the original pointer and only opens on release;
// movement, multi-touch, cancellation, blur and navigation discard the press.
export function createAgentNameUI({t, interactions, getAgent, rename}) {
  let releaseClickUntil = 0;
  function open(id) {
    const agent = getAgent(id);if (!agent) return;
    UI.modal(UI.title(esc(t('renameAgent'))) +
      '<form id="agentRenameForm" class="agent-rename-form"><label for="agentRenameInput">' +
      esc(t('agentName')) + '</label><input id="agentRenameInput" type="text" required maxlength="' +
      maxName + '" autocomplete="off"><div class="history-actions"><button type="button" class="choice" data-act="close">' +
      esc(t('cancel')) + '</button><button type="submit" class="choice">' + esc(t('save')) +
      '</button></div></form>');
    const form = $('#agentRenameForm'), input = $('#agentRenameInput');
    input.value = agent.name;
    form.onsubmit = e => {
      e.preventDefault();
      const name = interactions.normalizeRename(input.value);
      if (!name || !getAgent(id)) return;
      UI.close();
      rename(id, name);
    };
    input.focus({preventScroll:true});input.select?.();
  }
  const press = interactions.trackPress('[data-agent-name]', {
    onDown() { releaseClickUntil = 0; },
    release(state,e) {
      if (performance.now() - state.at < interactions.holdMs) return;
      e.preventDefault();
      releaseClickUntil = performance.now() + 800;
      setTimeout(() => { if (state.node.isConnected) open(state.node.dataset.agentName); }, 0);
    }
  });
  document.addEventListener('click',e=>{
    if(releaseClickUntil>performance.now() && e.detail!==0){
      releaseClickUntil=0;e.preventDefault();e.stopImmediatePropagation();
    }
  },true);
  document.addEventListener('contextmenu',e=>{
    const button=e.target.closest('[data-agent-name]');if(!button)return;
    e.preventDefault();
    if(press.type()==='touch'||e.pointerType==='touch')return;
    if(e.button===2||e.pointerType==='mouse'){press.cancel();open(button.dataset.agentName)}
  });
  document.addEventListener('keydown',e=>{
    const button=e.target.closest('[data-agent-name]');if(!button?.dataset.agentName)return;
    if(['Enter',' ','ContextMenu'].includes(e.key)||e.shiftKey&&e.key==='F10'){
      e.preventDefault();press.cancel();open(button.dataset.agentName);
    }
  });
  return {open};
}
