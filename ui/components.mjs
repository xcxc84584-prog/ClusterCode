const $ = s => document.querySelector(s),
  esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[c]);
const paths = {
  '⚙': '<circle cx="12" cy="12" r="3"/><path d="m10 2-1 3-3 1-3-1-2 4 3 2v2l-3 2 2 4 3-1 3 1 1 3h4l1-3 3-1 3 1 2-4-3-2v-2l3-2-2-4-3 1-3-1-1-3z"/>',
  // Main Agent retains Cluster Chat's sparkle; CPU identifies subagents.
  agent: '<path d="M11 2l2.8 7.2L21 12l-7.2 2.8L11 22l-2.8-7.2L1 12l7.2-2.8z M19 2v4m-2-2h4"/>',
  subagent: '<rect x="5" y="5" width="14" height="14" rx="2"/><rect x="9" y="9" width="6" height="6" rx="1"/><path d="M9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3"/>',
  '◫': '<path d="M3 4h18v13H9l-6 4z M7 8h10M7 12h6"/>',
  '‹›': '<path d="m8 6-6 6 6 6m8-12 6 6-6 6M14 4l-4 16"/>',
  '▦': '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  '▱': '<path d="M3 5h7l2 3h9v12H3z"/>',
  '▥': '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
  '+': '<path d="M12 5v14M5 12h14"/>',
  'link': '<path d="M10 13.5 14 9.5M8.8 15.2l-1.4 1.4a3.5 3.5 0 0 1-5-5l4.3-4.3a3.5 3.5 0 0 1 5 0M15.2 8.8l1.4-1.4a3.5 3.5 0 0 1 5 5l-4.3 4.3a3.5 3.5 0 0 1-5 0"/>',
  'key': '<circle cx="8" cy="8" r="5"/><path d="m12 12 9 9m-4-4 3-3"/>',
  'terminal': '<rect x="2" y="4" width="20" height="16" rx="3"/><path d="m6 8 4 4-4 4m7 0h5"/>',
  'palette': '<path d="M12 3a9 9 0 1 0 0 18h2a2 2 0 0 0 1-4c-1-1 0-3 2-3h2a3 3 0 0 0 3-3c0-5-5-8-10-8zM7 9h.01M12 7h.01M17 9h.01"/>',
  'language': '<path d="M3 5h12M9 2v3M5 5c0 6 4 9 10 12M13 5c0 6-4 9-10 12m12 4 4-10 4 10m-7-3h6"/>'
};
const icon = s => '<span class="icon" aria-hidden="true">' + (paths[s] ? '<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' + paths[s] + '</svg>' : s) + '</span>';
Object.entries({
  past: 'M3 4v6h6 M3 10a9 9 0 1 1 1 7 M12 7v5l4 2',
  fresh: 'M3 4h18v14H9l-5 4v-4H3z M12 7v8m-4-4h8',
  send: 'm4 4 17 8-17 8 4-8z M8 12h13',
  'arrow-right': 'M3 12h17m-6-6 6 6-6 6',
  stop: 'M6 6h12v12H6z',
  close: 'M6 6l12 12M18 6 6 18',
  clear: 'M3 13l9-9 8 8-8 8H9z M7 9l9 9M12 20h9',
  clip: 'm8 13 7-7a3 3 0 0 1 4 4L9 20a5 5 0 0 1-7-7L13 2M6 15l9-9',
  enter: 'M20 4v10H4m5-5-5 5 5 5',
  shield: 'M12 2 3 6q0 12 9 16 9-4 9-16z M8 12l3 3 5-6',
  exit: 'M10 3H3v18h7m-2-9h13m-5-5 5 5-5 5',
  login: 'M14 3h7v18h-7M3 12h13m-5-5 5 5-5 5',
  visitor: 'M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21v-2a8 8 0 0 1 16 0v2',
  trash: 'M3 6h18M9 6V3h6v3M5 6l1 14h12l1-14M10 10v6m4-6v6',
  reset: 'M3 3v7h7 M3 10a9 9 0 1 1 1 7',
  general: 'M3 4h13v11H8l-5 4z M16 8h5v11h-4l-3 3v-3H9v-4',
  work: 'M3 7h18v14H3z M8 7V3h8v4M3 12h18M10 11v3h4v-3',
  image: 'M3 3h18v18H3z M3 16l6-6 5 5 3-3 4 4 M16 7h.1',
  document: 'M5 3h9l5 5v13H5z M14 3v6h5 M8 13h8m-8 4h8',
  'document-plus': 'M5 3h9l5 5v13H5z M14 3v6h5 M9 14h6m-3-3v6',
  bookmark: 'M6 3h12v18l-6-4-6 4z',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5',
  check: 'M4 12l5 5L20 6',
  rename: 'M4 5h16M12 5v14m-4 0h8M4 5v3m16-3v3',
  edit: 'M4 16 16 4l4 4L8 20H4z M14 6l4 4',
  copy: 'M8 8h12v12H8z M4 16V4h12',
  stack: 'M7 3h12v13M5 6h12v13M3 9h12v12H3z M6 13h6M6 17h4',
  chevron: 'm9 6 6 6-6 6',
  toc: 'M4 5h2m4 0h10M4 12h2m4 0h10M4 19h2m4 0h10',
  source: 'm8 6-6 6 6 6m8-12 6 6-6 6M14 4l-4 16',
  save: 'M4 3h13l3 3v15H4zM8 3v7h8V3M8 21v-7h8v7',
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  fit: 'M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5',
  'download-check': 'M12 3v9m-4-4 4 4 4-4M4 15v6h16v-6M9 16l2 2 4-4',
  'trash-check': 'M3 6h18M9 6V3h6v3M5 6l1 14h12l1-14M9 13l2 2 4-4',
  up: 'm6 15 6-6 6 6',
  down: 'm6 9 6 6 6-6',
  back: 'M20 12H4m6-6-6 6 6 6',
  lock: 'M7 10V7a5 5 0 0 1 10 0v3M5 10h14v11H5zM12 14v3',
  folder: 'M3 5h7l2 3h9v12H3z',
  'folder-plus': 'M3 5h7l2 3h9v12H3zM12 11v6m-3-3h6',
  'folder-open': 'M3 19V5h7l3 3h8v3M3 19h16l3-8H6z',
  'folder-transfer': 'M3 5h7l3 3h8v12H3zM7 14h10m-4-4 4 4-4 4',
  'folder-sync': 'M20 8a8 8 0 0 0-14-3L3 8m0-5v5h5M4 16a8 8 0 0 0 14 3l3-3m0 5v-5h-5',
  'more': 'M12 5h.01M12 12h.01M12 19h.01',
  'folder-minus': 'M3 5h7l2 3h9v12H3zM9 14h6',
  'folder-swap': 'M3 5h7l2 3h9v12H3zM8 12h8l-2-2M16 16H8l2 2',
  storage: 'M5 5h14l3 10v4H2v-4zM2 15h20M6 17h1m3 0h1',
  usage: 'M3 20V4m0 16h18M7 16v-4m5 4V8m5 8V5m4 11V3',
  receipt: 'M5 3h14v18l-3.5-2-3.5 2-3.5-2L5 21zM8 8h8m-8 4h8'
}).forEach(([k, v]) => paths[k] = '<path d="' + v + '"/>');
let modalOrigin = null, modalStage = null, modalCloseLabel = 'Close', modalDispose = null;
function disposeModal(){const dispose=modalDispose;modalDispose=null;dispose?.();}
const UI = {
  onModalDispose: dispose => {modalDispose=dispose;},
  localize: t => {modalCloseLabel=t('close');},
  iconButton: (i,label,{id,action,cls='iconbtn',extra=''}={}) => '<button type="button" class="'+esc(cls+(i==='close'?' close-control':''))+'"'+(id?' id="'+esc(id)+'"':'')+(action?' data-act="'+esc(action)+'"':'')+' aria-label="'+esc(label)+'" title="'+esc(label)+'" '+extra+'>'+icon(i)+'</button>',
  btn: (i,label,action,cls='iconbtn') => UI.iconButton(i,label,{action,cls}),
  choice: (v, k, on = false) => '<button class="choice" data-act="' + k + '" aria-pressed="' + on + '">' + esc(v) + '</button>',
  title: (v, more = '', closeAction = 'close') => '<div class="row"><strong class="grow">' + v + '</strong>' + more + UI.btn('close', modalCloseLabel, closeAction) + '</div>',
  modal(html, menu = false, variant = '') {
    const overlay = $('#overlay'), dialog = $('#settingsDialog'), active = document.activeElement;
    disposeModal();
    const replacing = overlay.classList.contains('show');
    if (!replacing) modalOrigin = active;
    const identity = replacing && dialog.contains?.(active) ? active?.dataset?.act : null;
    // Slide in on opening or a distinct stage, not on a same-stage refresh.
    const stage = variant.split(' ').find(v=>v.startsWith('settings-stage-')||v.startsWith('modal-stage-')||v==='auth-screen') || (menu?'menu':'dialog');
    const entering = !replacing || modalStage!==stage;
    modalStage=stage;
    // Preview styles belong to the tuning stage only; opening any other
    // stage must restore the committed global palette without flashing.
    if (dialog.dataset?.themePreview) {
      dialog.removeAttribute('style');
      delete dialog.dataset.themePreview;
    }
    dialog.className = 'dialog' + (menu ? ' menu' : '') + (variant ? ' '+variant : '');
    dialog.innerHTML = html;
    overlay.inert = false;
    overlay.setAttribute('aria-hidden', 'false');
    overlay.classList.add('show');
    if (entering) {
      void dialog.offsetWidth;
      dialog.classList.add('modal-enter');
    }
    // On a submenu refresh keep the activated control focused when it still exists.
    const next = identity && [...dialog.querySelectorAll('[data-act]')].find(b => b.dataset.act === identity);
    if (next) next.focus({preventScroll:true});
    else dialog.focus({preventScroll:true});
  },
  close() {
    const overlay = $('#overlay');
    if (!overlay.classList.contains('show')) return;
    disposeModal();
    overlay.classList.remove('show');
    overlay.inert = true;
    overlay.setAttribute('aria-hidden', 'true');
    if (modalOrigin?.isConnected && !modalOrigin.closest('[inert]')) modalOrigin.focus({preventScroll:true});
    modalOrigin = null;
    // Keep content until the next opening so CSS can animate the exit.
  },
  item: (i, v, k, extra = '') => '<button class="item" data-act="' + k + '">' + icon(i) + '<span class="grow ellipsis">' + esc(v) + '</span>' + extra + '</button>'
};
export { $, esc, icon, UI };
