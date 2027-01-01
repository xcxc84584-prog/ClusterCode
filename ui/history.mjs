import { $, esc, icon, UI } from './components.mjs';
import { createVirtualList } from './virtual-list.mjs';

// A standalone history panel: normal tap, hold to manage, select, confirm.
export function createHistoryUI({ interactions, rooms, L, t, dot, remove, rename }) {
  let ref = false, query = '', managing = false, target = null, press = null, suppress = false, editing = null;
  const selected = new Set();
  const text = key => t(key).replace('{n}', String(selected.size));
  const normalize = value => value.normalize('NFKC').trim().toLowerCase();
  let sorted = [], filtered = [], filteredIds = new Set(), virtual, savedTop = 0, deleting=false;
  const matches = () => filtered;
  function filter() {
    const term = normalize(query);
    filtered = sorted.filter(item => item.name.includes(term)).map(item => item.room);
    filteredIds = new Set(filtered.map(room => room.id));
  }
  function readRooms() {
    sorted = rooms(ref).map(room => ({room, name:normalize(room.name)}));
    filter();
  }
  const cancelPress = () => { clearTimeout(press?.timer); press = null; };

  // Keep a hold attached to its original pointer even when the dialog is
  // replaced. Never let the release activate a control in the new dialog.
  document.addEventListener('pointerdown', e => {
    if (press && !e.isPrimary) { clearTimeout(press.timer); press.invalid = true; return; }
    cancelPress();
    suppress = false;
    const row = e.target.closest('[data-history-room]');
    if (!row || ref || managing || e.button !== 0 || !e.isPrimary) return;
    const state = press = { id:e.pointerId, x:e.clientX, y:e.clientY, row, fired:false, invalid:false };
    state.timer = setTimeout(() => {
      if (press !== state || state.invalid || !row.isConnected || !$('#overlay').classList.contains('show')) return;
      state.fired = true;
      manage(row.dataset.historyRoom);
    }, interactions.holdMs);
  }, true);
  document.addEventListener('pointermove', e => {
    if (press?.id === e.pointerId && Math.hypot(e.clientX - press.x, e.clientY - press.y) > interactions.pressSlop) {
      clearTimeout(press.timer);
      press.invalid = true;
    }
  }, true);
  for (const event of ['pointerup','pointercancel']) document.addEventListener(event, e => {
    if (press?.id !== e.pointerId) return;
    suppress = press.fired || press.invalid || event === 'pointercancel';
    cancelPress();
  }, true);
  document.addEventListener('click', e => {
    if (e.detail !== 0 && (press?.fired || suppress)) {
      suppress = false;
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);
  document.addEventListener('click', e => {
    if(!editing||e.target.closest('#historyRenameForm input,#historyRenameForm button'))return;
    const id=editing, form=$('#historyRenameForm');
    interactions.cancelRenameAfterClick(form,
      () => editing === id ? $('#historyRenameForm') : null,
      () => {
        editing = null;
        if ($('#overlay').classList.contains('show') && form?.isConnected) update();
      });

  });
  document.addEventListener('contextmenu', e => {
    if (press?.fired) { e.preventDefault(); return; }
    const row = e.target.closest('[data-history-room]');
    if (!row || ref || managing) return;
    e.preventDefault();
    if (press?.invalid || press?.fired) return;
    if (press) { clearTimeout(press.timer); press.fired = true; }
    manage(row.dataset.historyRoom);
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) cancelPress(); });
  window.addEventListener('blur', cancelPress);
  document.addEventListener('keydown', e => {
    const row = e.target.closest('[data-history-room]');
    if (!row || ref || managing) return;
    if (e.key === 'ContextMenu' || e.key === 'Delete' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault();
      manage(row.dataset.historyRoom);
    }
  });

  function update() {
    const arr = matches();
    virtual.set(arr.length ? arr : [null], a => a?.id, a => {
      if (!a) return '<p class="small">' + esc(t('empty')) + '</p>';
      const active = selected.has(a.id);
      if(editing===a.id)return '<form id="historyRenameForm" class="item history-rename-row agent-inline-form">'+icon('◫')+'<input type="text" id="historyRenameInput" aria-label="'+esc(t('agentName'))+
        '" required maxlength="120" autocomplete="off" value="'+esc(a.name)+'"><button type="submit" class="iconbtn" aria-label="'+esc(t('save'))+'">'+icon('check')+
        '</button><button type="button" class="iconbtn" data-act="historyRenameCancel" aria-label="'+esc(t('cancel'))+'">'+icon('close')+'</button>'+dot(a)+'</form>';
      return '<button type="button" class="item history-row' + (managing && active ? ' selected' : '') +
        '" data-act="' + (ref ? 'ref:' : managing ? 'historySelect:' : 'go:') + esc(a.id) + '"' +
        (!ref && !managing ? ' data-history-room="' + esc(a.id) + '" aria-keyshortcuts="Shift+F10 Delete"' : '') +
        (managing ? ' aria-pressed="' + active + '"' : '') + ' title="' + esc(a.name) + '">' +
        (managing ? '<span class="history-circle" aria-hidden="true">' + (active ? '✓' : '') + '</span>' : icon('◫')) +
        '<span class="grow ellipsis">' + esc(a.name) + '</span>' + dot(a) + '</button>';
    });
    if (editing && filteredIds.has(editing)) {
      virtual.reveal(editing);
      const input=$('#historyRenameInput'),id=editing;
      $('#historyRenameForm').onsubmit=e=>{
        e.preventDefault();const name=interactions.normalizeRename(input.value);
        if(!name||editing!==id||!filteredIds.has(id))return;
        editing=null;rename(id,name);target=null;readRooms();update();
      };
      input.onkeydown=e=>{if(e.key==='Escape'){e.preventDefault();e.stopPropagation();editing=null;update();}};
      input.focus({preventScroll:true});input.select?.();
    }
    if (managing) {
      $('#historyCount').textContent = text('historyCount');
      $('#historyAll').textContent = t(arr.length && arr.every(a => selected.has(a.id)) ? 'historyDeselectAll' : 'historySelectAll');
      $('#historyAll').disabled = !arr.length;
      $('#historyCommit').disabled = !selected.size;
    }
  }
  function list() {
    UI.modal(UI.title(L(ref ? 2 : 0)) +
      '<input type="search" id="filter" aria-label="' + esc(L(19)) + '" placeholder="' + esc(L(19)) + '">' +
      '<div id="results" tabindex="0"><div id="historyRows"></div></div>' + (managing ?
        '<div class="history-batch"><div class="row"><span id="historyCount" class="grow small" aria-live="polite"></span>' +
        '<button id="historyAll" data-act="historyAll" class="history-control"></button></div>' +
        '<div class="history-actions">' + UI.choice(t('historyCancelSelection'), 'historyCancel') +
        '<button class="choice history-danger" id="historyCommit" data-act="historyConfirm">' + esc(t('historyDelete')) + '</button></div></div>' :
        ref ? '' : '<p class="history-hint">' + esc(t('historyHint')) + '</p>'),false,'modal-stage-history-list');
    virtual?.dispose();
    virtual = createVirtualList($('#historyRows'), $('#results'), 50);
    $('#filter').value = query;
    $('#filter').oninput = e => {
      editing = null;
      query = e.target.value;
      savedTop = 0;
      filter();
      update();
      $('#results').scrollTop = 0;
      virtual.render();
    };
    update();
    if (!editing) {
      $('#results').scrollTop = savedTop;
      virtual.render();
    }
  }
  function open(reference = false) {
    ref = reference; query = ''; managing = false; target = null; editing=null; selected.clear();
    savedTop = 0;
    readRooms();
    list();
  }
  function manage(id) {
    if (!filteredIds.has(id)) return;
    savedTop = $('#results').scrollTop;
    editing=null;target = id;
    UI.modal(UI.title(t('historyManage'), '', 'historyBack') +
      UI.item('rename', t('renameAgent'), 'historyRename') +
      UI.item('trash', t('historyDelete'), 'historyBegin') +
      UI.choice(t('cancel'), 'historyBack'),false,'modal-stage-history-manage');
  }
  function begin() {
    if (!target) return;
    managing = true; selected.clear(); selected.add(target);
    list();
  }
  function confirm() {
    if (!managing || !selected.size) return;
    savedTop = $('#results').scrollTop;
    UI.modal(UI.title(t('historyConfirm'), '', 'historyBack') +
      '<p class="history-confirm-text">' + esc(text('historyDeleteText')) + '</p><div class="history-actions">' +
      UI.choice(t('cancel'), 'historyBack') + '<button class="choice history-danger" data-act="historyDelete">' +
      esc(t('historyConfirm')) + '</button></div>',false,'modal-stage-history-confirm');
    $('[data-act=historyBack]')?.focus({preventScroll:true});
  }
  const actions = {
    historyBegin: begin,
    historyRename() {
      if(!filteredIds.has(target))return;
      editing=target;list();
    },
    historyRenameCancel(){editing=null;update();},
    historyBack: list,
    historySelect(id) {
      if (!managing || !filteredIds.has(id)) return;
      selected.has(id) ? selected.delete(id) : selected.add(id);
      update();
      $('[data-act="historySelect:' + id + '"]')?.focus({preventScroll:true});
    },
    historyAll() {
      if (!managing) return;
      const arr = matches(), all = arr.every(a => selected.has(a.id));
      arr.forEach(a => all ? selected.delete(a.id) : selected.add(a.id));
      update();
    },
    historyCancel() { managing = false; selected.clear(); list(); },
    historyConfirm: confirm,
    async historyDelete() {
      if (deleting || !managing || !selected.size) return;
      const button=$('[data-act=historyDelete]');
      let live=true;
      UI.onModalDispose(()=>{live=false;});
      deleting=true;
      if(button)button.disabled=true;
      try {
        if(!await remove([...selected])||!live)return;
        savedTop = 0;
        readRooms();
        managing = false; selected.clear(); target = null;
        list();
      } finally {
        deleting=false;
        if(live&&button)button.disabled=false;
      }
    }
  };
  return { open, actions };
}
