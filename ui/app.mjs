import {createPreferenceStore} from './preference-store.mjs';
import { $, esc, icon, UI } from './components.mjs';
import { translations, locales } from './locale.mjs';
import { createLayout } from './layout.mjs';
import { createAppearance } from './theme.mjs';
import { createBindings } from './bindings.mjs';
import { createHistoryUI } from './history.mjs';
import { composerMarkup, fitInput, observeInput, updateComposer } from './composer.mjs';
import {setWorkMode,enterConversation,leaveConversation,projectWork,flattenWork} from './work-mode.mjs';
import {createMessageUI,messageMarkup,messageText} from './message-ui.mjs';
import { createAgentCardUI } from './agent-card.mjs';
import * as interactions from './interactions.mjs';
import { createLogger } from './logger.mjs';
import { createVirtualList } from './virtual-list.mjs';
import { createRoomStore } from './room-store.mjs';
import { createAgentIndex } from './agent-index.mjs';
import {createAuthUI} from './auth.mjs';
import {createAccountDataUI} from './account-data.mjs';
import {createLoader} from './loader.mjs';
import {createPublicConfig} from './global-config.mjs';
import {createInlineProgress} from './progress.mjs';
import {createTelemetrySink} from './telemetry-client.mjs';
import {hydrateMarkdown} from './markdown.mjs';
import {createAttachmentController} from './attachment-controller.mjs';
import {createStorageBridge} from './storage-bridge.mjs';
import { createAgentNameUI, defaultAgentName } from './agent-name.mjs';

export function mountApp({
  agents: initialAgents = [], messages = [], initialRoom = null, expandedIds = [], execution = null, logger = createLogger({intervalMs:5000,timeoutMs:10000}),
  attachmentLimits = {count:64, bytes:100 * 1024 * 1024}, authEnabled = false, persist = false, readAccountData
} = {}) {
  const store=createPreferenceStore();
  let lang = store.get('lang', 'zh-TW');
  if (!locales.includes(lang)) lang = 'zh-TW';
  let copy = translations(lang);
  const t = k => copy.t(k),
    L = i => copy.label(i),
    bt = i => copy.binding(i),
    layoutText = i => copy.layout(i);
  const compact = matchMedia('(max-width:899px)');
  const layout = createLayout({
    store,
    compact,
    layoutText,
    onVisibility: opened => logger.emit('ui.sidebar.toggled', {opened})
  });
  const {apply, sky, appearance, tune, actions: styleActions} = createAppearance({
    store,
    L,
    t,
    language: () => lang,
    onChanged: (kind, option) => logger.emit('ui.theme.changed', {kind, option})
  });
  const {open:binding} = createBindings({
    bt,
    t,
    onCreated: bindingType => logger.emit('binding.created', {bindingType}),
    onRemoved: bindingType => logger.emit('binding.removed', {bindingType})
  });
  let bootSettled=false,navigationEpoch=0,storageBridge;
  let agents = createAgentIndex(initialAgents,{onChange:(id,value)=>storageBridge?.agentChanged(id,value)});
  let side = 'agent', work = 'chat', agentId = initialRoom, opened = false, expanded = new Set(expandedIds), sheetHeight = 190;
  let rooms = createRoomStore({onChange:(...args)=>storageBridge?.roomChanged(...args)});
  const clearedHistory = new Set(), activeStreams = new Map();
  let messageSequence=0, fileSequence=0, toolMenu='main';
  const nextMessage=()=>{messageSequence++;return persist?crypto.randomUUID():String(messageSequence);};
  const nextFile=()=>persist?crypto.randomUUID():String(++fileSequence);
  for (const [id, items] of messages) {
    for (const message of items) {
      const files = message.files?.map(file => ({...file, id:nextFile()}));
      rooms.append(id, {...message, files, id:nextMessage()});
    }
  }
  const viewOf = id => rooms.read(id)?.view ?? 'chat';
  const queryOf = (id, view) => rooms.query(id,view) ?? '';
  const normalizeQuery=s=>String(s??'').normalize('NFKC').trim().toLowerCase();
  const matchesQuery=(candidate,query)=>normalizeQuery(candidate).includes(normalizeQuery(query));
  let selection=null, selectionBusy=false, selectionAbort;
  const nodeDot = a => '<span class="dot ' + a.status + '" title="' + esc(t(a.status === 'running' ? 'active' : a.status)) + '"></span>';
  let toolbarLanguage, toolbarWork, toolbarView, toolbarAgent;
  function renderToolbar() {
    const languageChanged = toolbarLanguage !== lang, view=work==='chat'?viewOf(agentId):'chat', library=work==='chat'&&view!=='chat';
    if (languageChanged || toolbarWork !== work || toolbarView!==view) {
      for (const [k, i] of [['past', 0], ['fresh', 1]]) $('#' + k).innerHTML = work === 'chat'&&!library ? UI.btn(k, L(i), k) : '';
    }
    if (languageChanged) {
      $('#workSwitch').innerHTML = [['chat','◫'],['editor','‹›'],['module','▦']].map(([k,i]) =>
        '<button data-work="' + k + '" title="' + esc(t(k)) + '" aria-label="' + esc(t(k)) + '">' + icon(i) + '</button>').join('');
      $('#sideTabs').innerHTML = [['agent','agent'],['files','▱'],['extensions','▦']].map(([k,i]) =>
        '<button data-side="' + k + '" title="' + esc(t(k)) + '">' + icon(i) + '<span class="ellipsis">' + esc(t(k)) + '</span></button>').join('');
    }
    for (const [host, key, value] of [['#workSwitch','work',work],['#sideTabs','side',side]]) {
      $(host).querySelectorAll('button').forEach(btn => {
        const active = btn.dataset[key] === value;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
      });
    }
    const search=$('#librarySearch');search.hidden=!library;$('#workSwitch').hidden=library;
    $('.toolbar').classList.toggle('library-toolbar',library);
    if(library){
      const label=t(view==='images'?'imageLibrary':view==='documents'?'documentLibrary':'favoritesLibrary');
      search.placeholder=t('searchKeyword');search.setAttribute('aria-label',label+' · '+t('searchKeyword'));
      if(toolbarView!==view||toolbarAgent!==agentId||toolbarWork!==work)search.value=queryOf(agentId,view);
    }
    toolbarLanguage=lang;toolbarWork=work;toolbarView=view;toolbarAgent=agentId;
    $('#settings').title = t('settings');
    $('#settings').setAttribute('aria-label',t('settings'));
    $('#workspaceProgress')?.querySelector?.('progress')?.setAttribute('aria-label',t('progress'));
    layout.localize();
  }
  function card(a, reason='') {
    const active=work==='chat'&&agentId===a.id;
    const edit=cardUI.markup(a,active,icon(a.parent?'subagent':'agent'),nodeDot(a));
    if(edit)return edit;
    return '<button class="node '+(active?'active':'')+'" data-agent="'+esc(a.id)+'" aria-pressed="'+active+
      '" aria-haspopup="true" aria-expanded="'+cardUI.visible(a.id)+'" aria-keyshortcuts="Shift+F10" title="'+esc(a.name+(reason?' · '+reason:''))+'">'+
      icon(a.parent?'subagent':'agent')+'<span class="grow ellipsis">'+esc(a.name)+'</span>'+
      (reason?'<span class="reason ellipsis">'+esc(reason)+'</span>':'')+nodeDot(a)+'</button>';
  }
  function treeMarkup({agent, depth, hasChildren, open}) {
    return '<div class="branch" style="--depth:'+Math.min(depth, 8)+'">' +
      (hasChildren ? '<button class="chev" data-expand="'+esc(agent.id)+'" aria-label="'+esc(agent.name)+
        '" aria-expanded="'+open+'">'+(open?'⌄':'›')+'</button>' : '<span class="chev"></span>') +
      card(agent)+'</div>';
  }
  let mountedSide = null, pendingTop = 0, treeTop = 0, workProjection, pendingList, treeList;
  function saveSideScroll() {
    if (mountedSide !== 'agent') return;
    pendingTop = $('.pending')?.scrollTop ?? pendingTop;
    if (opened) treeTop = $('#agentTree')?.scrollTop ?? treeTop;
  }
  function renderTree() {
    const viewport = $('#agentTree');
    const rows = opened ? flattenWork(workProjection.branches, expanded) : [];
    treeList.set(rows, row => row.agent.id, treeMarkup);
    if (opened && viewport.scrollTop === 0 && treeTop) {
      viewport.scrollTop = treeTop;
      treeList.render();
    }
  }
  function renderSide() {
    saveSideScroll();
    cardUI.beforeRender();
    if (side !== 'agent') {
      if (mountedSide === 'agent') {
        pendingList.dispose();
        treeList.dispose();
        $('#sideBody').innerHTML = '';
      }
      mountedSide = side;
      cardUI.afterRender();
      return;
    }
    workProjection = projectWork(agents);
    const {waiting, working} = workProjection;
    const mounting = mountedSide !== 'agent';
    if (mounting) {
      $('#sideBody').innerHTML = '<div class="sidehead"><span class="ellipsis" id="agentLabel"></span>' +
        '<button class="iconbtn" data-binding>'+icon('link')+'</button><span class="grow"></span></div>' +
        '<div class="pending" tabindex="0" role="region" aria-labelledby="pendingLabel"><div class="sectionhead">' +
        '<span class="grow" id="pendingLabel"></span><span class="count" id="pendingCount"></span></div><div id="pendingRows"></div></div>' +
        '<section class="sheet" id="sheet"><button class="sheethead" id="sheetHead" aria-controls="agentTree">' +
        '<span class="handle"></span><span class="dot idle" id="workingDot"></span><span class="grow ellipsis" id="workingLabel"></span>' +
        '<span class="count" id="workingCount"></span><span class="sheet-arrow">⌃</span></button>' +
        '<div class="tree" id="agentTree" tabindex="0" role="region" aria-labelledby="workingLabel"><div id="treeRows"></div></div></section>';
      mountedSide = side;
      pendingList = createVirtualList($('#pendingRows'), $('.pending'), 28);
      treeList = createVirtualList($('#treeRows'), $('#agentTree'), 24);
      bindSheet();
    }
    const focused = document.activeElement;
    const editing = focused?.closest?.('[data-agent-rename]');
    const selectionRange = editing ? [focused.selectionStart, focused.selectionEnd] : null;
    $('#agentLabel').textContent = t('agent');
    const bindButton = $('[data-binding]');
    bindButton.title = bt(0);
    bindButton.setAttribute('aria-label', bt(0));
    $('#pendingLabel').textContent = t('waitingTasks');
    $('#pendingCount').textContent = waiting.length;
    const empty = {id:null};
    pendingList.set(waiting.length ? waiting : [empty], a => a.id, a => a === empty
      ? '<div class="small" style="padding:6px">'+esc(t('noWaitingTasks'))+'</div>'
      : card(a,t(a.status==='waiting'?'authorization':a.status==='error'?'connection':'idle')));
    if (mounting) { $('.pending').scrollTop = pendingTop; pendingList.render(); }
    $('#workingLabel').textContent = t('working');
    $('#workingCount').textContent = working.length+'/'+(working.length+waiting.length);
    $('#workingDot').classList.toggle('running', working.length > 0);
    $('#workingDot').classList.toggle('idle', working.length === 0);
    updateSheet?.();
    if (selectionRange && !focused.isConnected) {
      const input = $('[data-agent-rename] input');
      input?.focus({preventScroll:true});
      input?.setSelectionRange?.(...selectionRange);
    }
    cardUI.afterRender();
  }
  function remember() {
    if (work === 'chat' && storageBridge.isReady()) {
      let input = $('#draft');
      if (input) rooms.updateState(agentId,{draft:input.value});
      if ($('.messages')&&viewOf(agentId)==='chat') rooms.updateState(agentId,{scrollTop:$('.messages').scrollTop});
    }
  }
  function navigate(w,id){
    const epoch=++navigationEpoch;
    if(w==='chat'&&id&&storageBridge.needsRoom(id)){void storageBridge.ensureRoom(id).then(ok=>{if(ok&&epoch===navigationEpoch)navigateNow(w,id);});return;}
    navigateNow(w,id);
  }
  function navigateNow(w, id) {
    if (w === work && (!id || id === agentId)) { if (id && compact.matches) layout.hide(); return; }
    remember();
    selection=null;
    if(work==='chat')leaveConversation(current(),agents);
    cardUI.close();
    if (w !== work || id) {toolsOpen = false;toolMenu='main';}
    if (work !== w) logger.emit('ui.view.changed', {viewType:w});
    work = w;
    if (w === 'chat') {
      if(id)agentId=id;
      enterConversation(current(),agents);
      if(viewOf(agentId)!=='chat'){toolMenu='chat';toolsOpen=true;}
    }
    render();
    if(work==='chat')storageBridge.noteRoom(agentId);else void storageBridge.trimRooms();
    if (id && compact.matches) layout.hide();
  }
  function render() {
    UI.localize(t);
    storageBridge.storageNotice();
    renderToolbar();
    renderSide();
    if (work === 'chat') chat();
    else {
      attachments.releasePreviews();
      observeInput(null);
      messageList?.dispose();
      destroyLibrary();
      messageList = null;
      $('#workspace').innerHTML = '';
      sky();
    }
    layout.updateSideVisibility();
  }
  let updateSheet;
  function bindSheet() {
    const h = $('#sheetHead'), sheet = $('#sheet'), tree = $('#agentTree');
    let gesture = null, suppressClick = false;
    updateSheet = () => {
      if (gesture?.moved) return;
      sheet.style.setProperty('--sheet-height', sheetHeight + 'px');
      sheet.classList.toggle('expanded', opened);
      tree.inert = !opened;
      h.setAttribute('aria-expanded', String(opened));
      renderTree();
    };
    h.onpointerdown = e => {
      if (gesture || e.button !== 0 || e.isPrimary === false) return;
      suppressClick = false;saveSideScroll();
      gesture = { id:e.pointerId, y:e.clientY, from:opened ? tree.clientHeight : 0, max:Math.max(0, $('#sideBody').clientHeight * .65 - h.clientHeight), moved:false };
      h.setPointerCapture(e.pointerId);
    };
    h.onpointermove = e => {
      if (gesture?.id !== e.pointerId || !gesture) return;
      const delta = gesture.y - e.clientY;
      if (!gesture.moved && Math.abs(delta) < 8) return;
      gesture.moved = true;
      sheet.classList.add('dragging', 'expanded');
      sheet.style.setProperty('--sheet-height', Math.max(0, Math.min(gesture.max, gesture.from + delta)) + 'px');
    };
    function end(e, cancel = false) {
      if (!gesture || gesture.id !== e.pointerId) return;
      const g = gesture;gesture = null;
      if (!g.moved && !cancel) return;
      suppressClick = true;
      if (!cancel) {
        const height = Math.min(g.max, g.from + g.y - e.clientY);
        opened = height >= Math.min(60, g.max * .5) && height > 0;
        if (opened) sheetHeight = height;
        logger.emit('ui.sheet.resized', {opened, height:Math.round(Math.max(0, height))});
      }
      sheet.classList.remove('dragging');updateSheet();cardUI.afterRender();
    }
    h.onpointerup = e => end(e);
    h.onpointercancel = e => end(e, true);
    h.onlostpointercapture = e => end(e, true);
    h.onclick = () => {
      if (suppressClick) { suppressClick = false; return; }
      saveSideScroll();opened = !opened;updateSheet();cardUI.afterRender();
    };
  }
  let timer;
  function toast(v) {
    $('#toast').textContent = v;
    $('#toast').classList.add('show');
    clearTimeout(timer);
    timer = setTimeout(() => $('#toast').classList.remove('show'), 1800);
  }
  document.addEventListener('click', e => {
    let b = e.target.closest('button');
    if (!b) return;
    let d = b.dataset;
    if (d.work) navigate(d.work);
    else if (d.side) { cardUI.close(); side = d.side; renderToolbar(); renderSide(); }
    else if (d.agent && agents.get(d.agent)) { cardUI.close(); navigate('chat', d.agent); }
    else if (d.expand) { expanded.has(d.expand) ? expanded.delete(d.expand) : expanded.add(d.expand); renderSide(); }
    else if ('binding' in d) binding();
  });
  let enterSend = store.get('enter4', false), toolsOpen = false;
  const current = () => agents.get(agentId);
  let roomSequence = 0;
  function emptyRoom() {
    let a = [...agents.values()].find(a => a.id.startsWith('room') && !storageBridge.messageCount(a.id) && !storageBridge.needsRoom(a.id) && !rooms.read(a.id)?.draft && !rooms.read(a.id)?.attachments.length && !a.manualName && !a.workMode);
    if (!a) {
      let id;
      do { id = persist?'room-'+crypto.randomUUID():'room' + (++roomSequence); } while (agents.get(id));
      a = {id, name: defaultAgentName(), parent: null, status: 'idle', workMode:false};
      agents.addRoot(a);
    }
    return a;
  }
  function newRoom() { remember(); toolsOpen = false; navigate('chat', emptyRoom().id); $('#draft')?.focus(); }
  function historyRooms(ref) {
    return [...agents.values()].filter(a => (!a.parent || storageBridge.messageCount(a.id) || !a.workMode || a.manualName) &&
      (!ref || a.id !== agentId) && (!a.id.startsWith('room') || storageBridge.messageCount(a.id) || a.manualName || a.workMode) &&
      (!clearedHistory.has(a.id) || storageBridge.messageCount(a.id)))
      .sort((a,b)=>(b.at||0)-(a.at||0)||(b.order||0)-(a.order||0));
  }
  function clearRoom(id) {
    storageBridge.clearRoom(id);
    execution?.remove?.(id);
    if (id === agentId) attachments.releasePreviews();
    activeStreams.delete(id);rooms.delete(id);
  }
  async function removeAgent(id) {
    if(!agents.get(id)||persist&&!storageBridge.isReady())return false;
    const scope=storageBridge.getEpoch(),model=storageBridge.getModel();
    const keys=model?await storageBridge.prepareRoomDeletion([id]):[];
    if(!keys||scope!==storageBridge.getEpoch()||model!==storageBridge.getModel()||!agents.get(id))return false;
    model?.stageDeletes(keys);clearRoom(id);clearedHistory.delete(id);expanded.delete(id);
    agents.remove(new Set([id]));
    logger.emit('agent.removed', {count:1});return true;
  }
  function restoreCurrent() {
    selection=null;toolsOpen=false;toolMenu='main';
    if(!current()){const next=agents.values().next().value?.id??null;agentId=null;render();if(next)navigate('chat',next);return;}
    if(storageBridge.needsRoom(agentId)){const id=agentId,scope=storageBridge.getEpoch();storageBridge.setReady(false);render();void storageBridge.ensureRoom(id).then(ok=>{if(scope===storageBridge.getEpoch()&&id===agentId){storageBridge.setReady(ok);render();}});return;}
    render();
  }
  async function deleteHistory(ids) {
    const removed=new Set(ids),scope=storageBridge.getEpoch(),model=storageBridge.getModel();
    if(persist&&!model){toast(t('batchFailed'));return false;}
    const keys=model?await storageBridge.prepareRoomDeletion(removed):[];
    if(!keys||scope!==storageBridge.getEpoch()||model!==storageBridge.getModel()){if(scope===storageBridge.getEpoch())toast(t('batchFailed'));return false;}
    model?.stageDeletes(keys);
    const activeRemoved=removed.has(agentId), deletedAgents = new Set();
    for (const id of removed) {
      const a = agents.get(id);if (!a) continue;
      clearRoom(id);
      if (id.startsWith('room')) { deletedAgents.add(id); clearedHistory.delete(id); expanded.delete(id); }
      else { clearedHistory.add(id); agents.update(id,{at:undefined}); }
    }
    if (deletedAgents.size) agents.remove(deletedAgents);
    if(activeRemoved)restoreCurrent();else renderSide();
    try { if(model)await model.flush(); }
    catch (error) { if(scope===storageBridge.getEpoch()){storageBridge.setError(error?.code??error?.name??'ERROR');toast(t('batchFailed'));}return false; }
    if(scope!==storageBridge.getEpoch()||model!==storageBridge.getModel())return false;
    if(!storageBridge.isReady()&&current()&&storageBridge.needsRoom(agentId))restoreCurrent();
    logger.emit('chat.history.deleted', {count:removed.size});
    toast(t('historyDeleted'));
    return true;
  }
  function renameAgent(id,name) {
    const a=agents.get(id);if(!a)return;
    if(work==='chat')remember();
    agents.update(id,{name,manualName:true});render();
    logger.emit('agent.renamed');
  }
  const cardUI=createAgentCardUI({t,interactions,viewportBounds:layout.viewportBounds,getAgent:id=>agents.get(id),refresh:renderSide,rename:renameAgent,
    makeGeneral:id=>{setWorkMode(agents.get(id),false,agents);renderSide();if(work==='chat')composer()}});
  layout.onGeometry(cardUI.reposition);
  const roomHistory = createHistoryUI({interactions,rooms:historyRooms,L,t,dot:nodeDot,remove:deleteHistory,rename:renameAgent});
  const roomList = ref => roomHistory.open(ref);
  createAgentNameUI({t,interactions,getAgent:id=>work==='chat'&&agentId===id?current():null,rename:renameAgent});
  const records = a => rooms.messages(a?.id ?? null);
  const getMessage=id=>work==='chat'?rooms.message(agentId,id):null;
  const messageChanged=()=>{remember();chat()};
  function selectable(){const all=records(current());return selection?.view==='favorites'?all.filter(m=>m.favorite&&matchesQuery([messageText(m,t,L),...(m.files||[]).map(f=>f.name)].join(' '),queryOf(agentId,'favorites'))):all}
  function refreshSelection(){const top=$('.messages')?.scrollTop||0;remember();chat();$('.messages').scrollTop=top}
  function beginSelection(mode,id){selection={room:agentId,view:viewOf(agentId),mode,ids:new Set([id])};refreshSelection();}
  function endSelection(){selection=null;refreshSelection()}
  function selectionLabel(){return t(selection.mode==='delete'?'historyDelete':'downloadMessage')+' ('+selection.ids.size+')'}
  function selectionBar(){
    if(!selection)return '';
    return '<div class="message-selection-bar">'+UI.choice(t('cancel'),'cancelMessages')+
      (selectionBusy ? '<button class="choice" disabled>'+esc(t('historySelectAll'))+'</button>'
        : UI.choice(t('historySelectAll'),'allMessages'))+
      '<button class="choice '+(selection.mode==='delete'?'history-danger':'')+'" data-act="confirmMessages" '+(!selection.ids.size||selectionBusy?'disabled':'')+'>'+esc(selectionLabel())+'</button></div>';
  }
  async function commitSelection(snapshot){
    if(selection!==snapshot||selectionBusy||snapshot.room!==agentId)return;
    const items=selectable().filter(m=>snapshot.ids.has(m.id));
    if(!items.length)return;
    selectionBusy=true;
    const controller=selectionAbort = new AbortController();
    UI.close();refreshSelection();
    const downloading = snapshot.mode === 'download';
    const progress=inlineProgress.start(selectionLabel());
    try{
      if(downloading)await attachments.runDownload(items,controller.signal,progress);
      else if(snapshot.view==='favorites'){rooms.updateMessages(snapshot.room,items.map(m=>m.id),{favorite:false});for(const m of items)if(m.files?.some(f=>f.favorite))rooms.replaceAttachments(snapshot.room,m.id,m.files.map(f=>({...f,favorite:false})));}
      else { rooms.removeMessages(snapshot.room, new Set(items.map(m=>m.id))); attachments.releasePreviews(); }
      if(selection===snapshot)endSelection();
    } catch (error) {
      if (error.name !== 'AbortError') toast(t('batchFailed'));
    } finally {
      progress.finish();
      if(selectionAbort===controller){selectionAbort=undefined;selectionBusy=false;if(selection)refreshSelection();}
    }
  }
  const loader=createLoader();
  const globalConfig=createPublicConfig({enabled:authEnabled});globalConfig.start();
  const inlineProgress=createInlineProgress(globalThis.document?.getElementById?.('workspaceProgress'),{delayMs:()=>globalConfig.snapshot().uiProgressDelayMs});
  let lastAuthPhase=null;
  const auth=createAuthUI({enabled:authEnabled,locale:()=>lang,loader,offlineMaxHours:()=>globalConfig.snapshot().offlineUnlockMaxHours,onChange:(old,next)=>{
    if(!next||old.id!==next.id||old.type!==next.type&&(old.type==='blacklist'||next.type==='blacklist')){
      storageBridge.resetOnAuthChange(old.id);
      ++navigationEpoch;
      selectionAbort?.abort();selectionAbort=undefined;selection=null;selectionBusy=false;toolsOpen=false;toolMenu='main';activeStreams.clear();clearedHistory.clear();expanded.clear();
      UI.close();$('#settingsDialog').replaceChildren();$('#agentCardPopup').replaceChildren();$('#agentCardPopup').hidden=true;attachments.releasePreviews();destroyLibrary();messageList?.dispose();messageList=null;
      agents=createAgentIndex([],{onChange:(id,v)=>storageBridge.agentChanged(id,v)});rooms=createRoomStore({onChange:(...a)=>storageBridge.roomChanged(...a)});agentId=null;work='chat';cardUI.close();render();
    }else if(old.type!==next.type)composer();
  },onState:()=>{
    const phase=auth.state().phase;
    if(phase==='offline-unlocked'&&lastAuthPhase!=='offline-unlocked')logger.emit('auth.offline.unlocked');
    lastAuthPhase=phase;
    attachTelemetry();accountData.refresh();if(bootSettled&&!storageBridge.getModel()&&auth.getIdentity())void storageBridge.initializeStorage();
  }});
  const accountData=createAccountDataUI({t,locale:()=>lang,identity:auth.getIdentity,authState:auth.state,readData:readAccountData,readLocal:()=>storageBridge.getModel(),progress:inlineProgress,onRecoveryBusy:(m,b)=>storageBridge.setRecoveryBusy(m,b),onRestored:m=>storageBridge.refreshRestored(m)});
  storageBridge=createStorageBridge({
    persist,authEnabled,t,getLang:()=>lang,logger,globalConfig,inlineProgress,auth,accountData,
    getAgents:()=>agents,getRooms:()=>rooms,getAgentId:()=>agentId,getWork:()=>work,
    isStreamActive:id=>activeStreams.has(id),
    onRenderChat:()=>chat(),
    onHydrated:({agents:loadedAgents,initialId,firstRoom,importRoom,markLoaded,setWindow})=>{
      agents=createAgentIndex(loadedAgents,{onChange:(id,v)=>storageBridge.agentChanged(id,v)});
      rooms=createRoomStore({onChange:(...a)=>storageBridge.roomChanged(...a)});
      if(firstRoom){markLoaded(initialId);importRoom(firstRoom);if(firstRoom.hasMore!==undefined)setWindow(initialId,{hasMore:firstRoom.hasMore,oldestCursor:firstRoom.oldestCursor,loading:false});agentId=initialId;}
      else{agentId=emptyRoom().id;markLoaded(agentId);}
      render();
      const m=storageBridge.getModel();void m?.documents.autoCommit().catch(()=>{});void m?.maintain().catch(()=>{});
    }
  });
  const attachments=createAttachmentController({
    t,lang:()=>lang,logger,toast,attachmentLimits,
    getRooms:()=>rooms,getWork:()=>work,getAgentId:()=>agentId,getViewOf:viewOf,getQueryOf:queryOf,
    getSelection:()=>selection,isStorageReady:()=>storageBridge.isReady(),getStorageEpoch:()=>storageBridge.getEpoch(),
    getLocalStorageModel:()=>storageBridge.getModel(),isAuthBlocked:()=>authEnabled&&auth.isBlocked(),
    normalizeQuery,nextFile,composer,messageChanged,closeTools:()=>{toolsOpen=false;},inlineProgress,globalConfig
  });
  attachments.setLabelFn(L);
  createMessageUI({t,L,interactions,getMessage,updateMessage:(id,changes)=>rooms.updateMessages(agentId,[id],changes),changed:messageChanged,beginSelection,isSelecting:()=>!!selection,pick:id=>actions.pickMessage(id),toast,openFile:id=>attachments.openFileOperations(id),openCollection:id=>attachments.openAttachmentCollection(id)});
  function favoriteMessages(a) {
    const query = normalizeQuery(queryOf(a?.id ?? null, 'favorites'));
    return records(a).filter(m => (m.favorite||m.files?.some(f=>f.favorite)) &&
      normalizeQuery([messageText(m), ...(m.files ?? []).map(f=>f.name)].join(' ')).includes(query));
  }
  let libraryList, libraryResize, galleryFiles = [], galleryColumns = 0;
  function destroyLibrary() {
    libraryResize?.disconnect();libraryResize = null;
    libraryList?.dispose();libraryList = null;
    galleryFiles = [];galleryColumns = 0;
  }
  function renderGallery() {
    const host = $('#gallery');
    const columns = viewOf(agentId) === 'images' ? Math.max(1, Math.floor((host.clientWidth + 6) / 112)) : 1;
    galleryColumns = columns;
    const rows = [];
    for (let i = 0; i < galleryFiles.length; i += columns) rows.push(galleryFiles.slice(i, i + columns));
    host.style.setProperty('--gallery-columns', columns);
    libraryList.set(rows, row => row[0].id, row => '<div class="gallery-row">'+row.map(attachments.fileMarkup).join('')+'</div>');
  }
  function refreshLibrary({reset = true} = {}) {
    const view = viewOf(agentId);
    if (work !== 'chat' || !['images','documents'].includes(view)) return;
    const host = $('#libraryResults'), viewport = $('.messages');
    if (!libraryList) {
      host.innerHTML = '<div class="chat-library '+view+'" id="gallery"></div><p class="small" id="galleryEmpty"></p>';
      const gallery = $('#gallery');
      libraryList = createVirtualList(gallery, viewport, 80, {measure:true, threshold:20, onMount:attachments.observePreviews, onUnmount:attachments.unobservePreviews});
      if (typeof ResizeObserver !== 'undefined') {
        libraryResize = new ResizeObserver(() => {
          const columns = view === 'images' ? Math.max(1, Math.floor((gallery.clientWidth + 6) / 112)) : 1;
          if (columns !== galleryColumns) renderGallery();
        });
        libraryResize.observe(gallery);
      }
    }
    galleryFiles = attachments.libraryFiles(current(),view);
    if (reset) viewport.scrollTop = 0;
    const empty = $('#galleryEmpty');
    empty.hidden = !!galleryFiles.length;
    empty.textContent = empty.hidden ? '' : t(queryOf(agentId,view) ? 'noSearchResults' : 'empty');
    renderGallery();
  }
  let messageList, chatLanguage, chatRoom, chatView;
  function chat({follow = false} = {}) {
    const a = current(), id = agentId, view = viewOf(id);
    renderToolbar();
    const newShell = !messageList || chatLanguage !== lang;
    if (newShell) {
      messageList?.dispose();
      $('#workspace').innerHTML = '<div class="chat"><canvas id="sky" aria-hidden="true"></canvas>' +
        '<div class="messages"><div class="chatinner">' +
        '<div id="loadOlderHost" hidden></div><div id="messageList"></div><div id="libraryResults"></div></div></div>' +
        composerMarkup({t,L})+'<div id="messageControls"></div></div>';
      messageList = createVirtualList($('#messageList'), $('.messages'), 96, {measure:true, threshold:80, onUnmount:attachments.unobservePreviews,onMount:node=>{attachments.observePreviews(node);void hydrateMarkdown(node,{t,toast,onResize:()=>messageList?.render(),onResult:ok=>{if(!ok)logger.emit('markdown.render.failed',{}, {outcome:'failed'})}})}});
      chatLanguage = lang;
    }
    const changedRoom = newShell || chatRoom !== id, changedView = newShell || chatView !== view;
    const viewport = $('.messages'), controls = $('#messageControls'), controlsMarkup = selectionBar();
    if (controls.innerHTML !== controlsMarkup) controls.innerHTML = controlsMarkup;
    $('.composerwrap').hidden = !!selection;
    $('#messageList').hidden = !['chat','favorites'].includes(view);
    $('#libraryResults').hidden = view === 'chat';
    const olderHost = $('#loadOlderHost');
    if (olderHost) {
      const canLoadOlder = view === 'chat' && storageBridge.hasMore(id);
      olderHost.hidden = !canLoadOlder;
      olderHost.innerHTML = canLoadOlder ? '<button type="button" class="choice" data-act="loadOlder">' + esc(t('loading')) + ' ↑</button>' : '';
    }
    if (changedRoom || changedView) { attachments.releasePreviews(); destroyLibrary(); viewport.scrollTop = 0; }
    if (view === 'chat' || view === 'favorites') {
      const rows = view === 'chat' ? records(a) : favoriteMessages(a);
      messageList.set(rows, m => m.id, m => messageMarkup(m,a,t,L,selection?.ids,lang));
      $('#libraryResults').innerHTML = view === 'favorites' && !rows.length
        ? '<p class="small">'+esc(t(queryOf(id,view)?'noSearchResults':'empty'))+'</p>' : '';
      if (follow || changedRoom || changedView) {
        viewport.scrollTop = view === 'chat' ? (follow ? viewport.scrollHeight : rooms.state(id).scrollTop ?? viewport.scrollHeight) : 0;
        messageList.render();
      }
    } else { messageList.set([], m => m.id, () => ''); refreshLibrary({reset:changedRoom || changedView}); }
    chatRoom = id; chatView = view;
    const input = $('#draft');
    input.disabled=!storageBridge.isReady();
    if (input.value !== rooms.state(id).draft) input.value = rooms.state(id).draft;
    input.oninput = () => { if(!storageBridge.isReady())return; rooms.updateState(agentId,{draft:input.value}); fitInput(input); composer(); };
    input.onkeydown = e => {
      if (e.key === 'Enter' && !e.isComposing && !e.shiftKey && (enterSend || e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        if (input.value.trim() || rooms.state(agentId).attachments?.length) post();
      }
    };
    $('#files').onchange = attachments.handleFileInput;
    $('#files').oncancel = attachments.cancelFilePicker;
    input.onpaste=e=>{const files=Array.from(e.clipboardData?.files||[]);if(files.length){e.preventDefault();attachments.addLocalAttachments(files);const text=e.clipboardData.getData('text/plain');if(text){input.setRangeText(text,input.selectionStart,input.selectionEnd,'end');input.oninput()}}};
    const dock=$('.composer-dock');
    dock.ondragover=e=>{if(Array.from(e.dataTransfer?.types||[]).includes('Files'))e.preventDefault()};
    dock.ondrop=e=>{const files=Array.from(e.dataTransfer?.files||[]);if(files.length){e.preventDefault();attachments.addLocalAttachments(files)}};
    input.oninput();
    if (newShell) { observeInput(input); sky(); }
  }
  function composer() {
    updateComposer({ attachments:rooms.state(agentId).attachments || [], busy:!!current()?.busy, toolsOpen, enterSend, workMode:!!current()?.workMode, toolMenu, chatView:viewOf(agentId), t, L, locale:lang });
  }
  let stateFrame = 0, changedAgents = 0, lastStateLog = -Infinity;
  const changedMessages = new Set();
  function refreshExecution() {
    stateFrame = 0;renderSide();
    if (changedAgents && performance.now() - lastStateLog >= 1000) { logger.emit('agent.status.changed', {count:changedAgents}); changedAgents = 0; lastStateLog = performance.now(); }
    if (work === 'chat') {
      if (changedMessages.has(agentId)) { remember(); const viewport = $('.messages'); chat({follow:viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 48}); }
      else composer();
    }
    changedMessages.clear();
  }
  function applyExecutionState(id, {status, busy = false, completed = false, message, streamId}) {
    if(storageBridge.needsRoom(id)){const epoch=storageBridge.getEpoch();void storageBridge.ensureRoom(id).then(ok=>{if(ok&&epoch===storageBridge.getEpoch())applyExecutionState(id,{status,busy,completed,message,streamId});});return;}
    const a = agents.get(id);
    if (!a || !['running','waiting','error','idle'].includes(status)) return;
    const changed = a.status !== status || !!a.busy !== busy || !!a.completed !== completed;
    if (!changed && typeof message !== 'string') return;
    if (a.status !== status) changedAgents++;
    if (changed) agents.update(id,{status,busy,completed,reviewedCompletion:false});
    if (typeof message === 'string') {
      const stream=activeStreams.get(id);
      if(typeof streamId==='string'&&stream?.key===streamId&&rooms.message(id,stream.id))rooms.updateMessages(id,[stream.id],{text:message});
      else{
        const messageId=nextMessage();rooms.append(id,{id:messageId,role:'assistant',text:message});
        if(typeof streamId==='string'&&busy)activeStreams.set(id,{key:streamId,id:messageId});
      }
      if(!busy)activeStreams.delete(id);
    }
    if (message !== undefined){changedMessages.add(id);storageBridge.noteRoom(id);}
    if (!stateFrame) stateFrame = requestAnimationFrame(refreshExecution);
  }
  function materializeRoom() {
    if (current()) return current();
    const a = emptyRoom();rooms.adoptDraft(a.id);++navigationEpoch;agentId = a.id;storageBridge.noteRoom(agentId);return a;
  }
  function post() {
    if(!storageBridge.isReady()){toast('Local storage unavailable');return;}
    if(authEnabled&&auth.isBlocked()){auth.show();return;}
    if (viewOf(agentId) !== 'chat') return;
    const text = $('#draft').value.trim(), files = rooms.state(agentId).attachments || [];
    if (!text && !files.length) { if (current()?.busy) execution?.stop?.(agentId); return; }
    const a = materializeRoom(), id = a.id;
    if (id.startsWith('room') && !rooms.messages(id).length && !a.manualName) agents.update(id,{name:defaultAgentName(text || files[0].name)});
    const message = {id:nextMessage(), role:'user', text, files:[...files]};
    const first = !rooms.messages(id).length;
    rooms.append(id, message);
    if (first) logger.emit('chat.created');
    logger.emit('chat.local_message.added', {count:1});
    agents.update(id,{at:Date.now(),order:messageSequence});
    rooms.clearDraft(id);toolsOpen = false;toolMenu = 'main';
    if (a.workMode) opened = true;
    renderSide();chat({follow:true});
    if(!authEnabled||auth.getIdentity())execution?.submit?.(id, message);
    composer();$('#draft')?.focus();
  }
  function setLocale(locale){
    if(!locales.includes(locale))return false;
    remember();lang=locale;logger.emit('ui.language.changed',{language:lang});
    copy=translations(lang);apply();render();accountData.localize();UI.close();return true;
  }
  function menu() {
    UI.modal(UI.item('language', t('language'), 'language') + UI.item('palette', L(7), 'palette') + UI.item('visitor', t('accountData'), 'accountData') + auth.markup(), true,'settings-menu');
  }
  const actions = {
    retryStorage:()=>storageBridge.retryStorage(),
    accountData:()=>{UI.close();cardUI.close();accountData.open();},
    account:auth.show,authGoogle:()=>void auth.action('authGoogle'),authVisitor:()=>void auth.action('authVisitor'),authLogout:()=>void auth.action('authLogout'),authRetry:()=>void auth.action('authRetry'),authOffline:()=>void auth.action('authOffline'),
    close: UI.close,
    agentCard: cardUI.action,
    agentDelete:id=>{if(!agents.get(id))return;UI.close();const epoch=storageBridge.getEpoch();void removeAgent(id).then(ok=>{if(ok&&epoch===storageBridge.getEpoch())restoreCurrent();});},
    pickMessage:id=>{if(!selection||selectionBusy||!(selection.view==='favorites'?selectable().some(m=>m.id===id):rooms.message(agentId,id)))return;selection.ids.has(id)?selection.ids.delete(id):selection.ids.add(id);refreshSelection()},
    cancelMessages: () => { if (selectionBusy) selectionAbort?.abort(); else if (selection) endSelection(); },
    allMessages:()=>{if(!selection||selectionBusy)return;const ids=selectable().map(m=>m.id);selection.ids=ids.every(id=>selection.ids.has(id))?new Set():new Set(ids);refreshSelection()},
    confirmMessages:()=>{if(!selection||selectionBusy||!selection.ids.size)return;
      const snapshot=selection;
      const names=selectable().filter(m=>snapshot.ids.has(m.id)).slice(0,5).map(m=>(messageText(m,t,L)||m.files?.[0]?.name||'').split('\n')[0].slice(0,65));
      UI.modal(UI.title(esc(t(snapshot.mode==='delete'?'historyConfirm':'downloadMessage')))+'<p>'+esc(selectionLabel())+'</p><p class="selection-summary">'+names.map(esc).join('<br>')+'</p><div class="history-actions compact-actions">'+UI.btn('back',t('cancel'),'close','attachment-control')+UI.btn(snapshot.mode==='delete'?'trash-check':'download-check',t(snapshot.mode==='delete'?'historyDelete':'downloadMessage'),'commitMessages','attachment-control')+'</div>',false,'modal-stage-message-confirm');
      actions.commitMessages=()=>void commitSelection(snapshot);
    },
    past: () => roomList(),
    fresh: newRoom,
    tools: () => { if(!toolsOpen)toolMenu='main'; toolsOpen = !toolsOpen; composer(); },
    chatMenu:()=>{toolMenu='chat';toolsOpen=true;composer()},
    chatBack:()=>{selection=null;remember();rooms.updateState(agentId,{view:'chat'});toolMenu='main';toolsOpen=true;chat()},
    chatView:value=>{if(!['chat','images','documents','favorites'].includes(value))return;selection=null;remember();rooms.updateState(agentId,{view:value});toolMenu='chat';toolsOpen=true;chat()},
    workMode: () => { remember(); const a = materializeRoom(), enabled=!a.workMode; setWorkMode(a,enabled,agents); logger.emit('agent.mode.changed',{enabled}); if(enabled)opened=true; renderSide(); composer(); },
    loadOlder:()=>void storageBridge.loadOlder(),
    enter: () => { enterSend = !enterSend; store.set('enter4', enterSend); composer(); },
    submit: post,
    go: id => { UI.close(); navigate('chat', id); },
    language: () => UI.modal(UI.title(t('language')) + '<div class="grid duo">' + ['繁體中文', 'English', 'Français', '日本語', 'Español', 'हिन्दी'].map((v, i) => UI.choice(v, 'lang:' + i, locales[i] === lang)).join('') + '</div>', false, 'settings-panel settings-stage-language'),
    lang: i => setLocale(locales[i]),
    palette: () => appearance(),
    styles: () => appearance(true),
    custom: () => appearance(false, true),
    tune: () => tune(),
    resetStyle: () => tune(true),
    ...attachments.actions,
    ...styleActions,
    ...roomHistory.actions
  };
  document.addEventListener('click', e => {
    let b = e.target.closest('[data-act]');
    const row=e.target.closest('[data-message-id]');
    if(selection&&row?.dataset.messageId&&!b){actions.pickMessage(row.dataset.messageId);return}
    if (b) { let [key, v] = b.dataset.act.split(':'); actions[key]?.(v); }
  });
  document.addEventListener('pointerdown', e => {
    if (!accountData.isOpen() && work === 'chat' && viewOf(agentId)==='chat' && toolsOpen && !e.target.closest('.composer-dock')) { toolsOpen = false; composer(); }
  });
  $('#librarySearch').oninput=e=>{
    const view=viewOf(agentId);if(work!=='chat'||view==='chat')return;
    if(selection){selection=null;chat()}
    rooms.setQuery(agentId,view,e.target.value.slice(0,160));
    if (view === 'favorites') chat(); else refreshLibrary();
  };
  $('#settings').onclick = ()=>{
    const setting=$('#settings');setting.classList.remove('gear-rotating');
    void setting.offsetWidth;setting.classList.add('gear-rotating');
    menu();if(authEnabled)refreshIdentity();
  };
  $('#overlay').onclick = e => { if (e.target === $('#overlay')) UI.close(); };
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      if ($('#overlay').classList.contains('show')) UI.close();
      else if(accountData.isOpen()) accountData.back();
      else if(selection) actions.cancelMessages();
      else if(work==='chat'&& viewOf(agentId)!=='chat') actions.chatBack();
      else if (toolsOpen && work === 'chat') { toolsOpen = false; composer(); $('[data-act=tools]').focus(); }
    }
  });
  document.querySelector('#settings .icon').outerHTML = icon('⚙');
  document.querySelector('#sideToggle .icon').outerHTML = icon('▥');
  const boot=loader.start(t('loading'), authEnabled?2:1);
  try{apply();render();accountData.syncRoute();boot.update(1);}catch(error){boot.finish();throw error;}
  let sinkErrors=-1,sinkPrincipal=null;
  const attachTelemetry=()=>{
    if(!authEnabled)return;
    const identity=auth.getIdentity(),phase=auth.state().phase;
    if(phase!=='verified'||!identity||auth.isBlocked()){if(sinkPrincipal!==null){logger.setSink(null);sinkPrincipal=null;}return;}
    if(sinkPrincipal!==identity.id||logger.stats().sinkErrors!==sinkErrors){sinkPrincipal=identity.id;sinkErrors=logger.stats().sinkErrors;logger.setSink(createTelemetrySink());}
  };
  let lastIdentityCheck=Date.now(),lastTouch=lastIdentityCheck;
  function refreshIdentity({active=false,force=false}={}){
    if(!authEnabled||document.visibilityState==='hidden')return;
    const now=Date.now(),phase=auth.state().phase,needsRecovery=phase==='unavailable'||phase==='idle';
    if(!force&&now-lastIdentityCheck<(needsRecovery?10000:30000)&&(!active||now-lastTouch<300000))return;
    const touch=active&&now-lastTouch>=300000;
    lastIdentityCheck=now;if(touch)lastTouch=now;
    void auth.ensure({refreshOnly:!needsRecovery&&!touch});
  }
  if(authEnabled){
    const touch=event=>{if(event.isTrusted&&(Date.now()-lastTouch>=300000||auth.state().phase==='unavailable'))refreshIdentity({active:true});};
    window.addEventListener('pointerdown',touch,{passive:true});
    window.addEventListener('keydown',touch,{passive:true});
    window.addEventListener('focus',()=>refreshIdentity());
    window.addEventListener('online',()=>refreshIdentity({force:true}));
    document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')refreshIdentity();});
  }
  void auth.ensure().finally(async()=>{try{await storageBridge.initializeStorage();}finally{boot.update(authEnabled?2:1);boot.finish();bootSettled=true;attachTelemetry();if(authEnabled)logger.emit('ui.init');if(auth.callbackFailed())auth.show();}});
  storageBridge.bindWindowHooks();
  if(!authEnabled)logger.emit('ui.init');
  window.addEventListener('error', () => logger.emit('ui.runtime.error', {source:'error'}, {outcome:'failed'}));
  window.addEventListener('unhandledrejection', () => logger.emit('ui.runtime.error', {source:'unhandledrejection'}, {outcome:'failed'}));
  return {applyExecutionState,getLocale:()=>lang,setLocale,addLocalAttachments:attachments.addLocalAttachments,openAttachmentCollection:attachments.openAttachmentCollection,openAttachment:attachments.openAttachment};
}

export {apiContracts} from '../contracts/public/app-apis.mjs';
