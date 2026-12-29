import { $, esc, icon, UI } from './components.mjs';

const guardMs = 150, holdMs = 520;
export function createAgentCardUI({t,getAgent,refresh,rename,makeGeneral}) {
  let menuId = null, editing = null, press = null, unlockAt = 0, swallowUntil = 0;
  const cancelPress = () => { press = null; };
  const close = () => {
    if (!menuId && !editing) return;
    menuId = null; editing = null; refresh();
  };
  function open(id) {
    if (!getAgent(id)?.workMode) return;
    editing = null; menuId = id; unlockAt = performance.now() + guardMs; refresh();
  }
  function visible(id) { return menuId === id || editing?.id === id; }
  function markup(a, active, avatar, dot) {
    if (editing?.id !== a.id) return '';
    return '<form class="node agent-inline-form agent-card-rename'+(active?' active':'')+'" data-agent-rename="'+esc(a.id)+'">'+
      avatar+'<input type="text" name="name" aria-label="'+esc(t('renameAgent'))+'" maxlength="120" required autocomplete="off" value="'+esc(editing.name)+
      '"><button type="submit" class="iconbtn" title="'+esc(t('save'))+'" aria-label="'+esc(t('save'))+'">'+icon('check')+
      '</button><button type="button" class="iconbtn" data-card-action="cancel" aria-label="'+esc(t('cancel'))+'">'+icon('close')+'</button>'+dot+'</form>';
  }
  function hidePopup() {
    const host=$('#agentCardPopup');
    host.hidden=true;host.inert=true;host.innerHTML='';
  }
  function placePopup() {
    if(!menuId)return;
    const row=[...$('#sideBody').querySelectorAll('[data-agent]')].find(el=>el.dataset.agent===menuId);
    const host=$('#agentCardPopup'), menu=host.querySelector('.agent-card-menu');
    if(!row||!menu||row.closest('[inert]')||!row.getClientRects().length){close();return}
    const r=row.getBoundingClientRect(),clip=row.closest('.pending,.tree')?.getBoundingClientRect();
    const viewport=document.documentElement;
    const w=viewport.clientWidth,h=viewport.clientHeight;
    if(r.bottom<=Math.max(0,clip?.top??0)||r.top>=Math.min(h,clip?.bottom??h)||r.right<=0||r.left>=w){close();return}
    const gap=5, edge=6;
    host.style.left=Math.max(edge,Math.min(r.left,w-menu.offsetWidth-edge))+'px';
    const below=h-r.bottom-gap-edge,above=r.top-gap-edge;
    const y=below>=menu.offsetHeight||below>=above?r.bottom+gap:r.top-menu.offsetHeight-gap;
    host.style.top=Math.max(edge,Math.min(y,h-menu.offsetHeight-edge))+'px';
  }
  function beforeRender() {
    if(editing&&!getAgent(editing.id)?.workMode)editing=null;
    if(menuId&&!getAgent(menuId)?.workMode)menuId=null;
  }
  function afterRender() {
    if(!menuId){hidePopup();return}
    const host=$('#agentCardPopup');
    const html='<div class="agent-card-menu" data-card-menu="'+esc(menuId)+'" role="group" aria-label="'+esc(t('historyManage'))+'">'+
      UI.item('trash',t('historyDelete'),'agentCard:delete')+
      UI.item('rename',t('renameAgent'),'agentCard:rename')+
      UI.item('general',t('toGeneral'),'agentCard:general')+'</div>';
    if(host.innerHTML!==html)host.innerHTML=html;
    host.hidden=false;host.inert=false;placePopup();
  }
  document.addEventListener('scroll',e=>{
    if(!e.target.closest?.('#agentCardPopup'))placePopup();
  },true);
  window.addEventListener('resize',placePopup);
  function action(key) {
    if (!menuId || performance.now() < unlockAt) return;
    const id=menuId, a=getAgent(id);
    if (!a?.workMode) return close();
    menuId=null;
    if(key==='rename'){
      editing={id,name:a.name};refresh();
      const input=$('[data-agent-rename] input');input?.focus({preventScroll:true});input?.select?.();
    } else if(key==='general'){makeGeneral(id)}
    else if(key==='delete'){
      refresh();
      UI.modal(UI.title(esc(t('historyConfirm')))+'<p class="history-confirm-text">'+esc(t('deleteAgentConfirm'))+
        '</p><p class="ellipsis" title="'+esc(a.name)+'">'+esc(a.name)+'</p><div class="history-actions">'+
        UI.choice(t('cancel'),'close')+UI.choice(t('historyDelete'),'agentDelete:'+esc(id))+'</div>');
    }
  }
  document.addEventListener('pointerdown',e=>{
    swallowUntil=0;
    if(e.target.closest('[data-card-menu]')&&performance.now()<unlockAt){swallowUntil=performance.now()+800;e.preventDefault();return}
    if(press && !e.isPrimary){cancelPress();return}
    cancelPress();
    const row=e.target.closest('[data-agent]');
    if (!row?.dataset.agent || e.button!==0 || !e.isPrimary || !getAgent(row.dataset.agent)?.workMode) return;
    press={id:e.pointerId,x:e.clientX,y:e.clientY,at:performance.now(),row,type:e.pointerType};
  },true);
  document.addEventListener('pointermove',e=>{
    if(press?.id===e.pointerId&&Math.hypot(e.clientX-press.x,e.clientY-press.y)>9)cancelPress();
  },true);
  document.addEventListener('pointerup',e=>{
    if(press?.id!==e.pointerId)return;
    const state=press;cancelPress();
    if(performance.now()-state.at<holdMs||!state.row.isConnected||!state.row.contains(e.target))return;
    e.preventDefault();swallowUntil=performance.now()+800;
    open(state.row.dataset.agent);
  },true);
  document.addEventListener('pointercancel',cancelPress,true);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)cancelPress()});
  window.addEventListener('blur',cancelPress);
  document.addEventListener('contextmenu',e=>{
    const row=e.target.closest('[data-agent]');
    if(!row?.dataset.agent)return;
    e.preventDefault();
    if(press?.type==='touch'||e.pointerType==='touch')return;
    if(e.button===2||e.pointerType==='mouse'){cancelPress();swallowUntil=performance.now()+800;open(row.dataset.agent)}
  });
  document.addEventListener('click',e=>{
    if(e.detail!==0&&performance.now()<swallowUntil){
      swallowUntil=0;e.preventDefault();e.stopImmediatePropagation();return;
    }
    if(e.target.closest('[data-card-menu]')&&performance.now()<unlockAt){e.preventDefault();e.stopImmediatePropagation()}
  },true);
  document.addEventListener('click',e=>{
    if(e.target.closest('[data-card-action="cancel"]'))close();
    else if(menuId&&!e.target.closest('[data-card-menu]')&&!e.target.closest('[data-agent]'))close();
    else if(editing&&!e.target.closest('[data-agent-rename] input,[data-agent-rename] button')){
      // Let the original click finish (navigation, toolbar or another card)
      // before replacing its DOM. Never cancel a newly opened edit session.
      const session=editing;
      setTimeout(()=>{if(editing===session)close()},0);
    }
  });
  document.addEventListener('input',e=>{
    if(editing&&e.target.closest('[data-agent-rename]'))editing.name=e.target.value;
  });
  document.addEventListener('submit',e=>{
    const id=e.target.dataset.agentRename;
    if(!id||editing?.id!==id)return;
    e.preventDefault();
    const name=e.target.elements.name.value.trim();
    if(!name)return;
    editing=null;rename(id,Array.from(name).slice(0,120).join(''));
  });
  document.addEventListener('keydown',e=>{
    if(e.key==='Escape'&&(menuId||editing)){e.preventDefault();e.stopImmediatePropagation();close();return}
    const row=e.target.closest('[data-agent]');
    if(!row?.dataset.agent)return;
    if(e.key==='ContextMenu'||e.shiftKey&&e.key==='F10'){e.preventDefault();cancelPress();open(row.dataset.agent)}
  },true);
  return { markup, action, visible, beforeRender, afterRender, close };
}
