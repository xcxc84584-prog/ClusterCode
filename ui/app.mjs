import {createPreferenceStore} from './preference-store.mjs';
import { $, esc, icon, UI } from './components.mjs';
import { translations, locales } from './locale.mjs';
import { createLayout } from './layout.mjs';
import { createAppearance } from './theme.mjs';
import { createBindings } from './bindings.mjs';
import { createHistoryUI } from './history.mjs';
import { composerMarkup, fitInput, observeInput, updateComposer } from './composer.mjs';
import {setWorkMode,enterConversation,leaveConversation,projectWork,flattenWork} from './work-mode.mjs';
import {createMessageUI,messageMarkup,messageText,downloadLocal,downloadMessages,operationGrid} from './message-ui.mjs';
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
import {attachmentKind,attachmentContent,attachmentRow,attachmentSize,totalBytes,imageMime} from './attachment.mjs';
import {openImageViewer,validateImage} from './image-viewer.mjs';
import {canPreviewMarkdown,openMarkdownFile} from './markdown-viewer.mjs';
import {createChatStorage} from '../client/model/chat-storage.mjs';
import {createCloudStorageClient} from '../client/model/cloud-storage.mjs';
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
  const {
    apply,
    sky,
    appearance,
    tune,
    actions: styleActions
  } = createAppearance({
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
  let localStorageModel,hydrating=false,storageReady=!persist,bootSettled=false,storageEpoch=0,storageError=null,externalChange=false,retiredError=false,cloudSyncStatus=null,cloudDirectoryStatus=null;
  const retiredStorage=new Map();
  let persistedRooms=new Map(),loadedRooms=new Set(),roomLoads=new Map(),olderLoads=new Map(),directoryAbort=null,directoryRetryTimer=null,directoryRetryCount=0,backgroundRooms=new Map(),libraryIndexCache=new Map(),libraryIndexPending=new Set(),navigationEpoch=0,importingRoom=false,trimmingRooms=false;
  const storageLabels={
    'zh-TW':['本機儲存失敗，尚未保存：','其他分頁已更新資料，請先保存再重新整理。','重試'],
    en:['Local storage not saved: ','Data changed in another tab. Save before refreshing.','Retry'],
    fr:['Enregistrement local échoué : ','Données modifiées dans un autre onglet. Enregistrez avant de recharger.','Réessayer'],
    ja:['ローカル保存に失敗：','別のタブで更新されました。保存してから再読み込みしてください。','再試行'],
    es:['No se guardaron los datos locales: ','Datos modificados en otra pestaña. Guarda antes de recargar.','Reintentar'],
    hi:['स्थानीय डेटा सहेजा नहीं गया: ','दूसरे टैब में डेटा बदला है। रीफ़्रेश से पहले सहेजें।','फिर कोशिश करें']
  };
  function storageNotice(){
    const el=$('#storageNotice');if(!persist||!el?.querySelector)return;
    const [fail,changed,retry]=storageLabels[lang]??storageLabels.en;
    el.hidden=!storageError&&!externalChange&&!retiredError;
    el.querySelector('span').textContent=storageError||retiredError?fail+(storageError??'PREVIOUS_SCOPE_PENDING'):externalChange?changed:'';
    el.querySelector('button').hidden=!storageError&&!retiredError;el.querySelector('button').textContent=retry;
  }
  const agentChanged=(id,value)=>{if(!hydrating)localStorageModel?.agent(id,value);};
  const roomChanged=(...args)=>{if(!hydrating&&!importingRoom){libraryIndexCache.clear();localStorageModel?.room(...args);}};
  let agents = createAgentIndex(initialAgents,{onChange:agentChanged});
  let side = 'agent',
    work = 'chat',
    agentId = initialRoom,
    opened = false,
    expanded = new Set(expandedIds),
    sheetHeight = 190;
  let rooms = createRoomStore({onChange:roomChanged});const clearedHistory = new Set(), activeStreams = new Map();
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
  let mountedSide = null, pendingTop = 0, treeTop = 0, workProjection;
  let pendingList, treeList;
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
    if (mounting) {
      $('.pending').scrollTop = pendingTop;
      pendingList.render();
    }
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
    if (work === 'chat'&&storageReady) {
      let input = $('#draft');
      if (input) rooms.updateState(agentId,{draft:input.value});
      if ($('.messages')&&viewOf(agentId)==='chat') rooms.updateState(agentId,{scrollTop:$('.messages').scrollTop});
    }
  }
  const needsRoom=id=>!!localStorageModel&&persistedRooms.has(id)&&!loadedRooms.has(id);
  const messageCount=id=>needsRoom(id)?persistedRooms.get(id).messages:rooms.messages(id).length;
  function importRoom(recovered){
    importingRoom=true;
    try{
      for(const [id,items] of recovered.messages)for(const item of items)rooms.append(id,item);
      for(const [id,draft] of recovered.drafts){rooms.updateState(id,{draft:draft.draft??''});rooms.addAttachments(id,draft.attachments??[]);}
    }finally{importingRoom=false;}
  }
  function importRoomWindow(id,win){
    importingRoom=true;
    try{
      for(const item of win.messages)rooms.append(id,item);
      for(const [draftId,draft] of win.drafts){rooms.updateState(draftId,{draft:draft.draft??''});rooms.addAttachments(draftId,draft.attachments??[]);}
      rooms.setWindowState(id,{
        oldestCursor:win.oldestCursor??null,
        hasMoreOlder:Boolean(win.hasMore),
        totalMessages:persistedRooms.get(id)?.messages??win.messages.length,
        cloudOnly:false
      });
    }finally{importingRoom=false;}
  }
  async function ensureRoom(id){
    if(!needsRoom(id))return true;if(roomLoads.has(id))return roomLoads.get(id);
    const scope=storageEpoch,model=localStorageModel;
    const limit=globalConfig.snapshot().chatWindowSize;
    const pending=(async()=>{
      try{
        await model.flush();
        const win=await model.hydrateRoomWindow(id,{limit,localOnly:true});
        if(scope!==storageEpoch||model!==localStorageModel||roomLoads.get(id)!==pending)return false;
        importRoomWindow(id,win);
        loadedRooms.add(id);
        return true;
      }catch(error){
        if(scope===storageEpoch){
          if(error?.code==='ROOM_VERSION_CHANGED')externalChange=true;
          else storageError=error?.code??error?.name??'ERROR';
          storageNotice();
        }
        return false;
      }finally{
        if(scope===storageEpoch&&roomLoads.get(id)===pending)roomLoads.delete(id);
      }
    })();
    roomLoads.set(id,pending);return pending;
  }
  async function loadOlderWindow(id=agentId){
    if(!localStorageModel||work!=='chat'||viewOf(id)!=='chat')return false;
    const ws=rooms.windowState(id);
    if(!ws.hasMoreOlder||!ws.oldestCursor||olderLoads.has(id))return false;
    const scope=storageEpoch,model=localStorageModel;
    const limit=globalConfig.snapshot().chatWindowSize;
    const pending=(async()=>{
      try{
        const older=await model.hydrateRoomWindow(id,{limit,before:ws.oldestCursor});
        if(scope!==storageEpoch||model!==localStorageModel||olderLoads.get(id)!==pending)return false;
        const viewport=$('.messages');
        const prevHeight=viewport?.scrollHeight??0;
        const prevTop=viewport?.scrollTop??0;
        rooms.prependMessages(id,older.messages);
        rooms.setWindowState(id,{
          oldestCursor:older.oldestCursor??null,
          hasMoreOlder:Boolean(older.hasMore)
        });
        if(id===agentId&&work==='chat'&&viewOf(id)==='chat'){
          renderWindowControls(id);
          messageList?.set(records(current()),m=>m.id,m=>messageMarkup(m,current(),t,L,selection?.ids,lang));
          if(viewport){
            viewport.scrollTop=prevTop+Math.max(0,viewport.scrollHeight-prevHeight);
            messageList?.render();
          }
        }
        return true;
      }catch(error){
        if(scope===storageEpoch&&error?.name!=='AbortError'){
          storageError=error?.code??error?.name??'ERROR';
          storageNotice();
        }
        return false;
      }finally{
        if(scope===storageEpoch&&olderLoads.get(id)===pending)olderLoads.delete(id);
      }
    })();
    olderLoads.set(id,pending);return pending;
  }
  function renderWindowControls(id){
    const host=$('#windowControls');
    if(!host)return;
    const view=viewOf(id);
    const ws=rooms.windowState(id);
    const show=view==='chat'&&ws.hasMoreOlder;
    host.hidden=!show;
    if(!show){host.innerHTML='';return;}
    const busy=olderLoads.has(id);
    host.innerHTML='<button type="button" class="window-load-older" data-act="loadOlder" '+(busy?'disabled':'')+'>'+
      esc(busy?t('loading'):t('loadOlderMessages'))+'</button>'+
      '<span class="window-scope-note">'+esc(t('loadedScopeNotice'))+'</span>';
  }
  function cancelDirectory(){
    directoryAbort?.abort();directoryAbort=null;
    clearTimeout(directoryRetryTimer);directoryRetryTimer=null;directoryRetryCount=0;
  }
  function scheduleDirectoryRetry(model,identity,epoch,error){
    if(directoryRetryTimer||directoryRetryCount>=3||!['BACKPRESSURE','OUTCOME_UNKNOWN','TIMEOUT','STORAGE_UNAVAILABLE','SERVICE_UNAVAILABLE'].includes(error?.code))return;
    if(epoch!==storageEpoch||model!==localStorageModel||!model.cloudEnabled?.())return;
    const delay=Math.min(60000,Math.max(error.retryAfterMs??0,3000*2**directoryRetryCount++));
    directoryRetryTimer=setTimeout(()=>{
      directoryRetryTimer=null;
      if(epoch===storageEpoch&&model===localStorageModel)syncCloudDirectory(model,identity,epoch,{retry:true});
    },delay);
  }
  function syncRoomBackground(id){
    const model=localStorageModel,epoch=storageEpoch;
    if(!model||(!model.cloudEnabled?.()&&model.folderStatus?.().state!=='mounted')||!authEnabled||!['user','member'].includes(auth.getIdentity()?.type)||id===null||backgroundRooms.has(id)||retiredRoomIds.has(id))return;
    const pending=model.syncRoom(id,{limit:globalConfig.snapshot().chatWindowSize,onRecord:(value,messageId)=>{
      if(epoch!==storageEpoch||model!==localStorageModel||!loadedRooms.has(id)||retiredRoomIds.has(id)||!agents.get(id))return;
      importingRoom=true;
      try{rooms.mergeRemote(id,value,messageId);}finally{importingRoom=false;}
      libraryIndexCache.clear();
      if(id===agentId&&work==='chat'&&viewOf(id)==='chat'){
        // Keep the current draft and scroll position during a passive merge.
        const top=$('.messages')?.scrollTop??0;
        messageList?.set(records(current()),m=>m.id,m=>messageMarkup(m,current(),t,L,selection?.ids,lang));
        if($('.messages'))$('.messages').scrollTop=top;
      }
    }}).then(result=>{
      if(epoch===storageEpoch&&model===localStorageModel&&loadedRooms.has(id)&&!retiredRoomIds.has(id)){
        const win=rooms.windowState(id);
        rooms.setWindowState(id,{hasMoreOlder:win.hasMoreOlder||result.hasMore});
        if(id===agentId&&work==='chat')renderWindowControls(id);
      }
    }).catch(error=>{
      if(epoch===storageEpoch&&model===localStorageModel&&error?.name!=='AbortError'){
        cloudDirectoryStatus={state:'paused',code:error.code??'STORAGE_UNAVAILABLE'};accountData.syncChanged();
      }
    }).finally(()=>{if(backgroundRooms.get(id)===pending)backgroundRooms.delete(id);});
    backgroundRooms.set(id,pending);
  }
  function syncCloudDirectory(model,identity,epoch,{retry=false}={}){
    if(!authEnabled||!['user','member'].includes(identity?.type)||!(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(identity.id))||(!model.cloudEnabled?.()&&model.folderStatus?.().state!=='mounted')||(globalThis.navigator?.onLine===false&&model.folderStatus?.().state!=='mounted'))return;
    // Repeated navigation/permission events must not spawn overlapping
    // directory scans or abort a request that already owns a server permit.
    if(directoryAbort)return;
    if(!retry){clearTimeout(directoryRetryTimer);directoryRetryTimer=null;directoryRetryCount=0;}
    const controller=directoryAbort=new AbortController();
    const cloud=createCloudStorageClient({identityId:identity.id});
    cloudDirectoryStatus={state:'running',done:0,total:null};accountData.syncChanged();
    void model.syncDirectoryFromCloud(cloud,{signal:controller.signal,onProgress:done=>{if(epoch===storageEpoch&&!controller.signal.aborted){cloudDirectoryStatus={state:'running',done,total:null};accountData.syncChanged();}}}).then(async result=>{
      if(epoch!==storageEpoch||controller.signal.aborted)return;
      const removed=new Set();
      for(const a of agents.values())if(await model.roomLogicallyDeleted(a.id))removed.add(a.id);
      if(epoch!==storageEpoch||controller.signal.aborted)return;
      if(removed.size){
        const old=hydrating;hydrating=true;
        try{for(const id of removed){retiredRoomIds.add(id);clearRoom(id,{committed:true});}agents.remove(removed);}finally{hydrating=old;}
        if(removed.has(agentId))restoreCurrent();
      }
      directoryRetryCount=0;cloudDirectoryStatus=null;accountData.syncChanged();
      if(!result?.rooms?.length){if(removed.size)render();if(agentId!==null)syncRoomBackground(agentId);return;}
      if(result.agents){
        const merged=new Map([...agents.values()].map(a=>[a.id,a]));
        for(const a of result.agents)if(!retiredRoomIds.has(a.id)&&!merged.has(a.id))merged.set(a.id,a);
        agents=createAgentIndex([...merged.values()],{onChange:agentChanged});
        for(const [id,row] of result.roomIndex??[])if(!retiredRoomIds.has(id)&&!persistedRooms.has(id))persistedRooms.set(id,row);
      }
      for(const r of result.rooms){
        if(r.id&&!retiredRoomIds.has(r.id)&&!persistedRooms.has(r.id)&&!loadedRooms.has(r.id)){
          persistedRooms.set(r.id,{messages:0,draft:false,cloudOnly:true});
        }
      }
      render();
      syncRoomBackground(agentId);
    }).catch(error=>{if(epoch===storageEpoch&&!controller.signal.aborted){cloudDirectoryStatus={state:'paused',code:error.code??'STORAGE_UNAVAILABLE'};accountData.syncChanged();scheduleDirectoryRetry(model,identity,epoch,error);}})
      .finally(()=>{if(directoryAbort===controller)directoryAbort=null;});
  }
  function noteRoom(id){if(!localStorageModel)return;loadedRooms.delete(id);loadedRooms.add(id);void trimRooms();}
  async function trimRooms(){
    if(trimmingRooms||!localStorageModel||externalChange||loadedRooms.size<=globalConfig.snapshot().localRoomCacheLimit)return;
    const epoch=storageEpoch,model=localStorageModel;trimmingRooms=true;
    try{await model.flush();if(epoch!==storageEpoch||externalChange||model.status().state!=='SAVED')return;
      for(const id of loadedRooms){if(loadedRooms.size<=globalConfig.snapshot().localRoomCacheLimit)break;if(id===agentId||id===null||agents.get(id)?.busy||activeStreams.has(id)||roomLoads.has(id))continue;
        const draft=rooms.read(id);persistedRooms.set(id,{messages:rooms.messages(id).length,draft:!!(draft?.draft||draft?.attachments.length)});
        rooms.evict(id);loadedRooms.delete(id);
      }
    }catch{/* unsaved rooms stay in memory */}finally{trimmingRooms=false;}
  }
  const lastRoomKey=scope=>'cc.chat.last-room:'+scope;
  function lastRoom(scope){try{const raw=localStorage.getItem(lastRoomKey(scope));return raw===null?undefined:JSON.parse(raw);}catch{return undefined;}}
  function saveLastRoom(){if(!persist)return;const scope=authEnabled?auth.getIdentity()?.id:'static-preview';if(scope)try{localStorage.setItem(lastRoomKey(scope),JSON.stringify(agentId));}catch{}}
  function navigate(w,id){
    const epoch=++navigationEpoch;
    if(w==='chat'&&id!==undefined&&needsRoom(id)){void ensureRoom(id).then(ok=>{if(ok&&epoch===navigationEpoch)navigateNow(w,id);});return;}
    navigateNow(w,id);
  }
  function navigateNow(w, id) {
    if (w === work && (id===undefined || id === agentId)) { if(w==='chat')syncRoomBackground(agentId);if (id && compact.matches) layout.hide(); return; }
    remember();
    selection=null;
    if(work==='chat')leaveConversation(current(),agents);
    cardUI.close();
    if (w !== work || id) {toolsOpen = false;toolMenu='main';}
    if (work !== w) logger.emit('ui.view.changed', {viewType:w});
    work = w;
    if (w === 'chat') {
      if(id!==undefined)agentId=id;
      enterConversation(current(),agents);
      if(viewOf(agentId)!=='chat'){toolMenu='chat';toolsOpen=true;}
    }
    render();
    if(work==='chat'){noteRoom(agentId);saveLastRoom();syncRoomBackground(agentId);}else void trimRooms();
    if (id && compact.matches) {
      layout.hide();
    }
  }
  function render() {
    UI.localize(t);
    storageNotice();
    renderToolbar();
    renderSide();
    if (work === 'chat') chat();
    else {
      releasePreviews();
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
      suppressClick = false;
      saveSideScroll();
      gesture = { id:e.pointerId, y:e.clientY, from:opened ? tree.clientHeight : 0,
        max:Math.max(0, $('#sideBody').clientHeight * .65 - h.clientHeight), moved:false };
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
      const g = gesture;
      gesture = null;
      if (!g.moved && !cancel) return;
      suppressClick = true;
      if (!cancel) {
        const height = Math.min(g.max, g.from + g.y - e.clientY);
        opened = height >= Math.min(60, g.max * .5) && height > 0;
        if (opened) sheetHeight = height;
        logger.emit('ui.sheet.resized', {opened, height:Math.round(Math.max(0, height))});
      }
      sheet.classList.remove('dragging');
      updateSheet();
      cardUI.afterRender();
    }
    h.onpointerup = e => end(e);
    h.onpointercancel = e => end(e, true);
    h.onlostpointercapture = e => end(e, true);
    h.onclick = () => {
      if (suppressClick) { suppressClick = false; return; }
      saveSideScroll();
      opened = !opened;
      updateSheet();
      cardUI.afterRender();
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
    if (d.work) navigate(d.work);else if (d.side) {
      cardUI.close();
      side = d.side;
      renderToolbar();
      renderSide();
    } else if (d.agent && agents.get(d.agent)) {cardUI.close();navigate('chat', d.agent);}else if (d.expand) {
      expanded.has(d.expand) ? expanded.delete(d.expand) : expanded.add(d.expand);
      renderSide();
    } else if ('binding' in d) binding();
  });
  let enterSend = store.get('enter4', false),
    toolsOpen = false;

  const current = () => agents.get(agentId);
  let roomSequence = 0,posting=false,draftWorkMode=false;
  const retiredRoomIds=new Set();
  // Only post() allocates a durable identity. Null is the single unsent draft.
  function createRoom(workMode=false) {
    let id;
    do { id = persist?'room-'+crypto.randomUUID():'room' + (++roomSequence); } while (agents.get(id)||retiredRoomIds.has(id));
    const a = {id,name:defaultAgentName(),parent:null,status:'idle',workMode,started:true};
    agents.addRoot(a);return a;
  }
  async function receiveRoomErasure(data,model=localStorageModel,epoch=storageEpoch){
    if(!model||!data?.rooms?.length||epoch!==storageEpoch)return;
    const erased=new Set([...agents.values()].filter(a=>data.rooms.includes(encodeURIComponent(a.id))).map(a=>a.id));
    for(const id of erased)retiredRoomIds.add(id);
    const active=erased.has(agentId);
    if(active){storageReady=false;++navigationEpoch;releasePreviews();selection=null;agentId=null;toolsOpen=false;toolMenu='main';}
    const previous=hydrating;hydrating=true;
    try{
      for(const id of erased){
        persistedRooms.delete(id);loadedRooms.delete(id);roomLoads.delete(id);olderLoads.delete(id);
        execution?.remove?.(id);activeStreams.delete(id);rooms.evict(id);clearedHistory.delete(id);expanded.delete(id);
      }
      agents.remove(erased);
    }finally{hydrating=previous;}
    libraryIndexCache.clear();
    if(active)render();
    try{await model.acceptRoomErasure(data.rooms);}
    catch(error){if(epoch===storageEpoch){storageError=error?.code??'ERROR';storageNotice();}return;}
    if(epoch!==storageEpoch||model!==localStorageModel)return;
    if(active)storageReady=true;
    externalChange=false;render();
  }
  function newRoom() {
    toolsOpen = false;
    navigate('chat', null);
    if(work==='chat'&&agentId===null){composer();$('#draft')?.focus();}
  }
  function historyRooms(ref) {
    return [...agents.values()].filter(a => (!a.parent || messageCount(a.id) || !a.workMode || a.manualName) &&
      (!ref || a.id !== agentId) && (!a.id.startsWith('room') || a.started || messageCount(a.id) || persistedRooms.get(a.id)?.cloudOnly || a.manualName || a.workMode) &&
      (!clearedHistory.has(a.id) || messageCount(a.id)))
      .sort((a,b)=>(b.at||0)-(a.at||0)||(b.order||0)-(a.order||0));
  }
  function clearRoom(id,{committed=false}={}) {
    persistedRooms.delete(id);loadedRooms.delete(id);roomLoads.delete(id);olderLoads.delete(id);
    execution?.remove?.(id);
    if (id === agentId) releasePreviews();
    activeStreams.delete(id);
    if(committed)rooms.evict(id);else rooms.delete(id);
  }
  async function prepareRoomDeletion(ids){
    const model=localStorageModel,epoch=storageEpoch;if(!model)return [];
    const job=inlineProgress.start(t('loading'));
    try{const keys=await model.planRoomDeletion(ids);if(epoch!==storageEpoch||model!==localStorageModel)return false;return keys;}
    catch(error){if(epoch===storageEpoch){if(error?.code==='ROOM_VERSION_CHANGED')externalChange=true;else storageError=error?.code??error?.name??'ERROR';storageNotice();}return false;}
    finally{job.finish();}
  }
  async function removeAgent(id) {
    if(!agents.get(id)||persist&&!storageReady)return false;
    const scope=storageEpoch,model=localStorageModel;
    const keys=model?await prepareRoomDeletion([id]):[];
    if(!keys||scope!==storageEpoch||model!==localStorageModel||!agents.get(id))return false;
    if(model){try{model.stageDeletes(keys);model.agent(id,null);await model.flush();}catch(error){if(scope===storageEpoch){storageError=error?.code??'ERROR';storageNotice();}return false;}}
    if(scope!==storageEpoch||model!==localStorageModel)return false;
    retiredRoomIds.add(id);clearRoom(id,{committed:!!model});clearedHistory.delete(id);expanded.delete(id);
    const previous=hydrating;hydrating=true;try{agents.remove(new Set([id]));}finally{hydrating=previous;}
    logger.emit('agent.removed', {count:1});return true;
  }
  function restoreCurrent() {
    selection=null;toolsOpen=false;toolMenu='main';
    if(!current()){++navigationEpoch;agentId=null;}saveLastRoom();
    if(needsRoom(agentId)){const id=agentId,scope=storageEpoch;storageReady=false;render();void ensureRoom(id).then(ok=>{if(scope===storageEpoch&&id===agentId){storageReady=ok;render();}});return;}render();
  }
  async function deleteHistory(ids) {
    const removed=new Set(ids),scope=storageEpoch,model=localStorageModel;if(persist&&!storageReady)return false;
    const keys=model?await prepareRoomDeletion(removed):[];if(!keys||scope!==storageEpoch||model!==localStorageModel)return false;
    if(model){
      const job=inlineProgress.start(t('loading'));
      try{
        model.stageDeletes(keys);
        for(const id of removed)if(id.startsWith('room'))model.agent(id,null);
        await model.flush();
      }catch(error){
        if(scope===storageEpoch){storageError=error?.code??error?.name??'ERROR';storageNotice();}
        return false;
      }finally{job.finish();}
      if(scope!==storageEpoch||model!==localStorageModel)return false;
    }
    const activeRemoved=removed.has(agentId);
    const deletedAgents = new Set();
    for (const id of removed) {
      const a = agents.get(id);
      if (!a) continue;
      clearRoom(id,{committed:!!model});
      if (id.startsWith('room')) {
        retiredRoomIds.add(id);
        deletedAgents.add(id);
        clearedHistory.delete(id);
        expanded.delete(id);
      } else {
        clearedHistory.add(id);
        agents.update(id,{at:undefined});
      }
    }
    if(deletedAgents.size){const previous=hydrating;hydrating=true;try{agents.remove(deletedAgents);}finally{hydrating=previous;}}
    if(activeRemoved)restoreCurrent();else renderSide();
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
  function beginSelection(mode,id){
    selection={room:agentId,view:viewOf(agentId),mode,ids:new Set([id])};
    refreshSelection();
  }
  function endSelection(){selection=null;refreshSelection()}
  function selectionLabel(){return t(selection.mode==='delete'?'historyDelete':'downloadMessage')+' ('+selection.ids.size+')'}
  function selectionBar(){
    if(!selection)return '';
    const selectLabel=t(rooms.windowState(agentId).hasMoreOlder?'selectLoaded':'historySelectAll');
    return '<div class="message-selection-bar">'+UI.choice(t('cancel'),'cancelMessages')+
      (selectionBusy ? '<button class="choice" disabled>'+esc(selectLabel)+'</button>'
        : UI.choice(selectLabel,'allMessages'))+
      '<button class="choice '+(selection.mode==='delete'?'history-danger':'')+'" data-act="confirmMessages" '+(!selection.ids.size||selectionBusy?'disabled':'')+'>'+esc(selectionLabel())+'</button></div>';
  }
  async function runDownload(items,signal,progress,count=items.length){
    const start=performance.now();let outcome='ok';
    logger.emit('chat.download.started',{count});
    try{await downloadMessages(items,t,L,{signal,onProgress:progress.update});}
    catch(error){outcome=error.name==='AbortError'?'cancelled':'failed';throw error;}
    finally{logger.emit('chat.download.finished',{count},{outcome,durationMs:performance.now()-start});}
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
      if(downloading)await runDownload(items,controller.signal,progress);
      else if(snapshot.view==='favorites'){rooms.updateMessages(snapshot.room,items.map(m=>m.id),{favorite:false});for(const m of items)if(m.files?.some(f=>f.favorite))rooms.replaceAttachments(snapshot.room,m.id,m.files.map(f=>({...f,favorite:false})));}
      else {
        const ids=new Set(items.map(m=>m.id)),room=snapshot.room;
        rooms.removeMessages(room, ids);
        releasePreviews();
      }
      if(selection===snapshot)endSelection();
    } catch (error) {
      if (error.name !== 'AbortError') toast(t('batchFailed'));
    } finally {
      progress.finish();
      if(selectionAbort===controller){selectionAbort=undefined;selectionBusy=false;if(selection)refreshSelection();}
    }
  }
  createMessageUI({t,L,interactions,getMessage,updateMessage:(id,changes)=>rooms.updateMessages(agentId,[id],changes),changed:messageChanged,beginSelection,isSelecting:()=>!!selection,pick:id=>actions.pickMessage(id),toast,openFile:id=>openFileOperations(id),openCollection:id=>openAttachmentCollection(id)});
  const previews = new Map();
  let previewObserver, previewBytes = 0;
  function releasePreviews() {
    previewObserver?.disconnect();
    previewObserver = null;
    for (const {url} of previews.values()) URL.revokeObjectURL(url);
    previews.clear();
    previewBytes = 0;
  }
  function previewURL(file,blob=file.file) {
    const cached = previews.get(file.id);
    if (cached) {
      previews.delete(file.id);
      previews.set(file.id, cached);
      return cached.url;
    }
    const size = file.file.size, budget = 32 * 1024 * 1024;
    if (size > budget) return null;
    while (previews.size && (previews.size >= 48 || previewBytes + size > budget)) {
      const [id, item] = previews.entries().next().value;
      URL.revokeObjectURL(item.url);
      previews.delete(id);
      previewBytes -= item.size;
    }
    const url = URL.createObjectURL(blob);
    previews.set(file.id, {url, size});
    previewBytes += size;
    return url;
  }
  function observePreviews(host) {
    if (typeof IntersectionObserver === 'undefined') return;
    const room = agentId;
    previewObserver ??= new IntersectionObserver((entries, observer) => {
      if (room !== agentId) return;
      for (const entry of entries) {
        if (!entry.isIntersecting || !entry.target.isConnected) continue;
        const img = entry.target;
        observer.unobserve(img);
        const file = rooms.file(room, img.dataset.preview);
        if(!file)continue;
        const attach=blob=>{if(room!==agentId||!img.isConnected||rooms.file(room,file.id)?.file!==file.file)return;const url=previewURL(file,blob);if(url)img.src=url;};
        if(imageMime(file))void validateImage(file).then(data=>attach(data.blob),()=>{});
        else if(file.file.type==='image/svg+xml'&&file.file.size<=2097152)attach(file.file);
      }
    }, {root:$('.messages'), rootMargin:'160px'});
    for (const img of host.querySelectorAll('[data-preview]')) previewObserver.observe(img);
  }
  const isImage=f=>!!imageMime(f)||f.file?.type.startsWith('image/');
  function ensureIndexedView(id,view,query){
    if(!localStorageModel||!rooms.windowState(id).hasMoreOlder)return null;
    const key=storageEpoch+'|'+id+'|'+view+'|'+normalizeQuery(query);
    if(libraryIndexCache.has(key))return libraryIndexCache.get(key);
    if(libraryIndexPending.has(key))return null;
    libraryIndexPending.add(key);
    const scope=storageEpoch,model=localStorageModel;
    const run=view==='favorites'
      ?model.queryFavorites(id,{query})
      :model.queryLibrary(id,{kind:view,query});
    void run.then(res=>{
      if(scope!==storageEpoch||model!==localStorageModel)return;
      if(libraryIndexCache.size>=64)libraryIndexCache.delete(libraryIndexCache.keys().next().value);
      libraryIndexCache.set(key,res.items);
      if(work==='chat'&&agentId===id&&viewOf(id)===view){
        if(view==='favorites')chat();else refreshLibrary({reset:false});
      }
    }).catch(()=>{}).finally(()=>{libraryIndexPending.delete(key);});
    return null;
  }
  function libraryFiles(a,view){
    const id=a?.id??null,rawQuery=queryOf(id,view),q=normalizeQuery(rawQuery);
    const indexed=ensureIndexedView(id,view,rawQuery);
    if(indexed)return indexed;
    return rooms.files(id).filter(f => (view === 'images' ? isImage(f) : !isImage(f)) && normalizeQuery(f.name).includes(q));
  }
  function favoriteMessages(a) {
    const id=a?.id??null,rawQuery=queryOf(id,'favorites'),query=normalizeQuery(rawQuery);
    const indexed=ensureIndexedView(id,'favorites',rawQuery);
    if(indexed)return indexed;
    return records(a).filter(m => (m.favorite||m.files?.some(f=>f.favorite)) &&
      normalizeQuery([messageText(m), ...(m.files ?? []).map(f=>f.name)].join(' ')).includes(query));
  }
  function fileMarkup(file) {
    const preview = (imageMime(file)||file.file?.type==='image/svg+xml') ? '<img data-preview="'+esc(file.id)+'" alt="">' : '';
    return '<button type="button" data-act="'+(canPreviewMarkdown(file)?'previewMarkdown:':attachmentKind(file)==='image'?'openAttachment:':'downloadFile:')+esc(file.id)+'" data-file-operation="'+esc(file.id)+'" title="'+esc(file.name)+
      '" aria-label="'+esc(t(attachmentKind(file)==='download'?'downloadMessage':'viewAttachment')+': '+file.name)+'">'+preview+
      attachmentContent(file,lang)+'</button>';
  }
  let libraryList, libraryResize, galleryFiles = [], galleryColumns = 0;
  function destroyLibrary() {
    libraryResize?.disconnect();
    libraryResize = null;
    libraryList?.dispose();
    libraryList = null;
    galleryFiles = [];
    galleryColumns = 0;
  }
  function renderGallery() {
    const host = $('#gallery');
    const columns = viewOf(agentId) === 'images' ? Math.max(1, Math.floor((host.clientWidth + 6) / 112)) : 1;
    galleryColumns = columns;
    const rows = [];
    for (let i = 0; i < galleryFiles.length; i += columns) rows.push(galleryFiles.slice(i, i + columns));
    host.style.setProperty('--gallery-columns', columns);
    libraryList.set(rows, row => row[0].id, row => '<div class="gallery-row">'+row.map(fileMarkup).join('')+'</div>');
  }
  function refreshLibrary({reset = true} = {}) {
    const view = viewOf(agentId);
    if (work !== 'chat' || !['images','documents'].includes(view)) return;
    const host = $('#libraryResults'), viewport = $('.messages');
    if (!libraryList) {
      host.innerHTML = '<div class="chat-library '+view+'" id="gallery"></div><p class="small" id="galleryEmpty"></p>';
      const gallery = $('#gallery');
      libraryList = createVirtualList(gallery, viewport, 80, {measure:true, threshold:20, onMount:observePreviews,
        onUnmount: node => {
          if (previewObserver) for (const img of node.querySelectorAll('[data-preview]')) previewObserver.unobserve(img);
        }});
      if (typeof ResizeObserver !== 'undefined') {
        libraryResize = new ResizeObserver(() => {
          const columns = view === 'images' ? Math.max(1, Math.floor((gallery.clientWidth + 6) / 112)) : 1;
          if (columns !== galleryColumns) renderGallery();
        });
        libraryResize.observe(gallery);
      }
    }
    galleryFiles = libraryFiles(current(),view);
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
        '<div id="windowControls" class="window-controls" hidden></div>' +
        '<div id="messageList"></div><div id="libraryResults"></div></div></div>' +
        composerMarkup({t,L})+'<div id="messageControls"></div></div>';
      const viewportEl=$('.messages');
      let scrollTimer;
      viewportEl.addEventListener?.('scroll',()=>{
        if(scrollTimer||viewOf(agentId)!=='chat'||!rooms.windowState(agentId).hasMoreOlder||viewportEl.scrollTop>100)return;
        scrollTimer=setTimeout(()=>{scrollTimer=null;if(viewOf(agentId)==='chat'&&viewportEl.scrollTop<=100)void loadOlderWindow(agentId);},120);
      },{passive:true});
      messageList = createVirtualList($('#messageList'), viewportEl, 96, {measure:true, threshold:80, onUnmount:node=>{if(previewObserver)for(const img of node.querySelectorAll('[data-preview]'))previewObserver.unobserve(img)},onMount:node=>{observePreviews(node);void hydrateMarkdown(node,{t,toast,onResize:()=>messageList?.render(),onResult:ok=>{if(!ok)logger.emit('markdown.render.failed',{}, {outcome:'failed'})}})}});
      chatLanguage = lang;
    }
    const changedRoom = newShell || chatRoom !== id;
    const changedView = newShell || chatView !== view;
    const viewport = $('.messages');
    const controls = $('#messageControls');
    const controlsMarkup = selectionBar();
    if (controls.innerHTML !== controlsMarkup) controls.innerHTML = controlsMarkup;
    $('.composerwrap').hidden = !!selection;
    $('#messageList').hidden = !['chat','favorites'].includes(view);
    $('#libraryResults').hidden = view === 'chat';
    renderWindowControls(id);
    if (changedRoom || changedView) {
      releasePreviews();
      destroyLibrary();
      viewport.scrollTop = 0;
    }
    if (view === 'chat' || view === 'favorites') {
      const rows = view === 'chat' ? records(a) : favoriteMessages(a);
      messageList.set(rows, m => m.id, m => messageMarkup(m,a,t,L,selection?.ids,lang));
      $('#libraryResults').innerHTML = view === 'favorites' && !rows.length
        ? '<p class="small">'+esc(t(queryOf(id,view)?'noSearchResults':'empty'))+'</p>' : '';
      if (follow || changedRoom || changedView) {
        viewport.scrollTop = view === 'chat'
          ? (follow ? viewport.scrollHeight : rooms.state(id).scrollTop ?? viewport.scrollHeight) : 0;
        messageList.render();
      }
    } else {
      messageList.set([], m => m.id, () => '');
      refreshLibrary({reset:changedRoom || changedView});
    }
    chatRoom = id;
    chatView = view;
    const input = $('#draft');
    input.disabled=!storageReady;
    if (input.value !== rooms.state(id).draft) input.value = rooms.state(id).draft;
    input.oninput = () => {
      if(!storageReady)return;
      rooms.updateState(agentId,{draft:input.value});
      fitInput(input);
      composer();
    };
    input.onkeydown = e => {
      if (e.key === 'Enter' && !e.isComposing && !e.shiftKey && (enterSend || e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        if (input.value.trim() || rooms.state(agentId).attachments?.length) post();
      }
    };
    $('#files').onchange = e => {
      const picked=Array.from(e.target.files);e.target.value='';
      if(pickerEpoch!==undefined&&pickerEpoch!==storageEpoch||pickerRoom!==undefined&&pickerRoom!==agentId){pickerRoom=pickerMessage=pickerEpoch=undefined;return}
      const target=pickerMessage;pickerRoom=pickerMessage=pickerEpoch=undefined;
      if(target!==undefined&&target!==null){if(addToCollection(target,picked))openAttachmentCollection(target);}else addLocalAttachments(picked);
    };
    $('#files').oncancel=()=>{pickerRoom=pickerMessage=pickerEpoch=undefined};
    input.onpaste=e=>{const files=Array.from(e.clipboardData?.files||[]);if(files.length){e.preventDefault();addLocalAttachments(files);const text=e.clipboardData.getData('text/plain');if(text){input.setRangeText(text,input.selectionStart,input.selectionEnd,'end');input.oninput()}}};
    const dock=$('.composer-dock');
    dock.ondragover=e=>{if(Array.from(e.dataTransfer?.types||[]).includes('Files'))e.preventDefault()};
    dock.ondrop=e=>{const files=Array.from(e.dataTransfer?.files||[]);if(files.length){e.preventDefault();addLocalAttachments(files)}};
    input.oninput();
    if (newShell) {
      observeInput(input);
      sky();
    }
  }
  let pickerRoom,pickerMessage,pickerEpoch;
  const draftFiles=()=>rooms.state(agentId).attachments;
  function addLocalAttachments(files){
    if(!storageReady||work!=='chat'||viewOf(agentId)!=='chat'||selection||authEnabled&&auth.isBlocked())return false;
    if(!Array.isArray(files)||files.some(f=>!(f instanceof Blob)||typeof f.name!=='string'))return false;
    const existing=draftFiles(), bytes=files.reduce((n,f)=>n+f.size,0);
    if(existing.length+files.length>attachmentLimits.count||totalBytes(existing)+bytes>attachmentLimits.bytes){toast(t('attachmentLimit'));return false}
    if(!files.length)return true;
    rooms.addAttachments(agentId,files.map(file=>({id:nextFile(),name:file.name,file})));
    logger.emit('attachment.added',{count:files.length,bytes});toolsOpen=false;composer();
    if($('#overlay').classList.contains('show')&&$('#settingsDialog').classList.contains('attachment-draft'))openAttachmentCollection(null);
    return true;
  }
  const filesFor=(messageId,room=agentId)=>messageId===null?rooms.state(room).attachments:rooms.message(room,messageId)?.files;
  const editable=()=>storageReady&&work==='chat'&&!selection&&!(authEnabled&&auth.isBlocked());
  function replaceFiles(messageId,files,room=agentId){
    if(room!==agentId||!editable()||files.length>attachmentLimits.count||totalBytes(files)>attachmentLimits.bytes){toast(t('attachmentLimit'));return false;}
    const current=[...(filesFor(messageId,room)||[])],next=new Map(files.map(f=>[f.id,f]));
    if(!rooms.replaceAttachments(room,messageId,files))return false;
    for(const f of current){const replacement=next.get(f.id);if(!replacement||replacement.file!==f.file){const cached=previews.get(f.id);if(cached){URL.revokeObjectURL(cached.url);previews.delete(f.id);previewBytes-=cached.size;}}}
    messageChanged();composer();return true;
  }
  function addToCollection(messageId,files){
    const existing=filesFor(messageId);if(!existing||!files.length||files.some(f=>!(f instanceof Blob)||typeof f.name!=='string'))return false;
    const next=[...existing,...files.map(file=>({id:nextFile(),name:file.name,file}))];
    if(!replaceFiles(messageId,next))return false;
    logger.emit('attachment.added',{count:files.length,bytes:files.reduce((n,f)=>n+f.size,0)});return true;
  }
  let collectionContext=null;
  function openAttachmentCollection(messageId=null,mode=null,selected=new Set()){
    if(work!=='chat'||selection)return false;
    const room=agentId,files=filesFor(messageId);if(!files?.length)return false;
    const picked=files.filter(f=>selected.has(f.id)),canEdit=editable();
    const control=(glyph,label,act,disabled=false,caption=label)=>'<button type="button" class="attachment-control" data-act="'+act+'" title="'+esc(label)+'" aria-label="'+esc(label)+'" '+(disabled?'disabled':'')+'>'+icon(glyph)+'<span class="attachment-action-label">'+esc(caption)+'</span></button>';
    const allLabel=t(picked.length===files.length?'historyDeselectAll':'historySelectAll');
    const confirm=mode?control(mode==='remove'?'trash-check':'download-check',t(mode==='remove'?'removeSelected':'downloadSelected').replace('{n}',picked.length),'collectionConfirm',!picked.length,t(mode==='remove'?'historyDelete':'downloadMessage')+' ('+picked.length+')'):'';
    UI.modal('<div class="attachment-header"><strong title="'+esc(t('attachmentCollection'))+'">'+esc(t('attachmentCollection'))+'</strong>'+(mode?'<button type="button" class="attachment-select-all" data-act="collectionAll" aria-pressed="'+(picked.length===files.length)+'" title="'+esc(allLabel)+'">'+esc(allLabel)+'</button>':'')+'</div>'+
      '<div class="attachment-summary"><p class="small">'+esc(t('attachmentCount').replace('{n}',files.length)+' · '+attachmentSize(totalBytes(files),lang))+'</p>'+
      (mode?'<p class="small" aria-live="polite">'+esc(t('selectionFiles').replace('{n}',picked.length)+' · '+attachmentSize(totalBytes(picked),lang))+'</p>':'')+'</div>'+
      '<div class="attachment-list">'+files.map(f=>'<div class="attachment-row">'+(mode?
       '<label class="attachment-select-row">'+attachmentContent(f,lang)+'<input type="checkbox" data-collection-pick="'+esc(f.id)+'" '+(selected.has(f.id)?'checked':'')+' aria-label="'+esc(f.name)+'"></label>':
       attachmentRow(f,t,lang,'collectionFile:'+f.id))+'</div>').join('')+'</div>'+
      (mode==='download'?'<div class="cc-inline-progress collection-progress" hidden role="status"><progress aria-label="'+esc(t('progress'))+'"></progress><span data-progress-label></span></div>':'')+
      '<div class="attachment-footer">'+control('plus',t('addFiles'),'collectionAdd',!canEdit||!!mode)+(mode==='download'?confirm:control('download',t('downloadMessage'),'collectionMode:download',!!mode))+
      (mode==='remove'?confirm:control('trash',t('removeAttachment'),'collectionMode:remove',!canEdit||!!mode,t('historyDelete')))+control(mode?'back':'close',t(mode?'cancel':'close'),mode?'collectionCancel':'close')+'</div>',
      false,'modal-stage-attachments'+(messageId===null?' attachment-draft':''));
    collectionContext={room,messageId,files:[...files],mode,selected:new Set(selected)};
    const context=collectionContext;
    UI.onModalDispose(()=>{context.download?.abort();if(collectionContext===context)collectionContext=null;});
    for(const input of document.querySelectorAll('[data-collection-pick]'))input.onchange=()=>{
      const c=collectionContext;if(!c||c.room!==agentId)return;const next=new Set(c.selected);input.checked?next.add(input.dataset.collectionPick):next.delete(input.dataset.collectionPick);
      openAttachmentCollection(c.messageId,c.mode,next);
      [...document.querySelectorAll('[data-collection-pick]')].find(el=>el.dataset.collectionPick===input.dataset.collectionPick)?.focus();
    };
    if(!mode)logger.emit('attachment.collection.opened',{count:files.length},{outcome:'ok'});return true;
  }
  async function downloadCollection(c,files){
    if(c.download)return;
    const controller=c.download=new AbortController();
    const host=$('.collection-progress'),progress=createInlineProgress(host,{delayMs:()=>globalConfig.snapshot().uiProgressDelayMs}).start(t('downloadMessage')+' ('+files.length+')');
    const dialog=host?.closest('[role=dialog]');
    for(const el of dialog?.querySelectorAll('button,input')??[])if(el.dataset.act!=='collectionCancel')el.disabled=true;
    try{await runDownload([{id:'attachments',files}],controller.signal,progress,files.length);}
    catch(error){if(error.name!=='AbortError')toast(t('batchFailed'));}
    finally{
      progress.finish();c.download=null;
      if(collectionContext===c&&c.room===agentId)openAttachmentCollection(c.messageId);
    }
  }
  function findAttachment(id){return draftFiles().find(f=>f.id===id)||rooms.file(agentId,id)}
  function fileTarget(id){
    const room=agentId,messageId=rooms.attachmentOwner(room,id),file=findAttachment(id);
    if(messageId===undefined||!file)return null;
    return {room,messageId,file};
  }
  function changeFile(target,replacement){
    if(target.room!==agentId||!editable()||findAttachment(target.file.id)!==target.file){toast(t('fileChanged'));return false;}
    const files=filesFor(target.messageId,target.room);if(!files)return false;
    const ok=replaceFiles(target.messageId,files.flatMap(f=>f.id===target.file.id?(replacement?[replacement]:[]):[f]),target.room);
    if(ok&&replacement)logger.emit('attachment.updated',{count:1},{outcome:'ok'});return ok;
  }
  function openFileOperations(id){
    if(work!=='chat'||selection)return;
    const target=fileTarget(id);if(!target)return;
    const {file,messageId}=target,kind=attachmentKind(file),context=collectionContext?.room===agentId?collectionContext:null;
    const back=context?()=>openAttachmentCollection(context.messageId):()=>UI.close();
    const item=(glyph,key,action,disabled=false,pressed=null)=>'<button type="button" data-file-action="'+action+'" title="'+esc(t(key))+'" '+(disabled?'disabled':'')+(pressed===null?'':' aria-pressed="'+pressed+'"')+'>'+icon(glyph)+'<span>'+esc(t(key))+'</span></button>';
    const canEdit=editable(),items=[];
    if(kind!=='download')items.push(item(kind==='image'?'image':'document','viewAttachment','view'));
    if(kind==='markdown')items.push(item('edit','editFile','edit',!canEdit));
    items.push(item('trash','historyDelete','delete',!canEdit),item('download','downloadMessage','download'));
    if(messageId!==null)items.push(item('bookmark','favorite','favorite',!canEdit,!!file.favorite));
    if(kind==='markdown'||file.file.type==='text/plain'||imageMime(file)==='image/png')items.push(item('copy','copyFile','copy'));
    items.push(item('rename','renameFile','rename',!canEdit));
    UI.modal('<div class="message-ops">'+UI.title(esc(t('fileActions')+' · '+file.name))+operationGrid(items)+'</div>',false,'modal-stage-file-actions');
    if(context)$('#settingsDialog .row button').onclick=e=>{e.stopPropagation();back();};
    for(const btn of document.querySelectorAll('[data-file-action]'))btn.onclick=async()=>{
      if(target.room!==agentId||findAttachment(id)!==file){toast(t('fileChanged'));return;}
      switch(btn.dataset.fileAction){
        case 'view':case 'edit':openAttachment(id,false,btn.dataset.fileAction==='edit',context);break;
        case 'download':downloadLocal(file.file,file.name);break;
        case 'favorite':if(changeFile(target,{...file,favorite:!file.favorite}))back();break;
        case 'delete':
          UI.modal(UI.title(esc(file.name))+'<p>'+esc(t('removeAttachment'))+'?</p><div class="history-actions compact-actions">'+UI.btn('back',t('cancel'),'close','attachment-control')+'<button type="button" id="fileRemoveConfirm" class="attachment-control" title="'+esc(t('historyConfirm'))+'" aria-label="'+esc(t('historyConfirm'))+'">'+icon('trash-check')+'</button></div>',false,'modal-stage-file-delete');
          $('#fileRemoveConfirm').onclick=()=>{if(changeFile(target,null)){logger.emit('attachment.removed',{count:1});if(context&&!openAttachmentCollection(context.messageId))UI.close();else if(!context)UI.close();}};break;
        case 'rename':
          UI.modal(UI.title(esc(t('renameFile')))+'<form id="fileRenameForm" class="agent-rename-form"><input id="fileRename" type="text" maxlength="240" required aria-label="'+esc(t('renameFile'))+'"><div class="history-actions compact-actions">'+UI.btn('back',t('cancel'),'close','attachment-control')+'<button type="submit" class="attachment-control" title="'+esc(t('save'))+'" aria-label="'+esc(t('save'))+'">'+icon('check')+'</button></div></form>',false,'modal-stage-file-rename');
          $('#fileRename').value=file.name;$('#fileRenameForm').onsubmit=e=>{e.preventDefault();const name=$('#fileRename').value.trim();if(!name||/[\\/\u0000-\u001f]/.test(name))return;if(changeFile(target,{...file,name,file:new File([file.file],name,{type:file.file.type,lastModified:file.file.lastModified})}))back();};break;
        case 'copy':{const epoch=storageEpoch;try{if(imageMime(file)==='image/png'){const data=await validateImage(file);if(epoch!==storageEpoch)return;await navigator.clipboard.write([new ClipboardItem({'image/png':data.blob})]);}else{const data=await file.file.text();if(epoch!==storageEpoch)return;await navigator.clipboard.writeText(data);}if(epoch===storageEpoch)toast(t('copiedMessage'));}catch{if(epoch===storageEpoch)toast(t('copyFailed'))}break;}
      }
    };
  }
  function openAttachment(id,fromCollection=false,edit=false,priorContext=null){
    if(work!=='chat'||selection)return false;
    const target=fileTarget(id);if(!target?.file?.file)return false;
    const {file,room,messageId}=target;
    const context=priorContext||(fromCollection&&collectionContext?.room===agentId?collectionContext:null);
    const back=context?()=>{if(agentId===room&&!openAttachmentCollection(context.messageId))UI.close()}:null;
    const kind=attachmentKind(file);
    if(kind==='markdown'){
      const save=editable()?updated=>{const ok=changeFile(target,{...target.file,file:updated});if(ok){target.file=findAttachment(id);toast(t('fileSaved'));}return ok;}:null;
      void openMarkdownFile(file,{t,logger,toast,back,locale:lang,save,edit});
    }else if(kind==='image'){
      const source=context?.files||(messageId===null?draftFiles():viewOf(agentId)==='images'?rooms.files(agentId):filesFor(messageId));
      const images=source.filter(f=>attachmentKind(f)==='image');
      openImageViewer(images,images.findIndex(f=>f.id===id),{t,locale:lang,back,logger});
    }else downloadLocal(file.file,file.name);
    return true;
  }
  function composer() {
    updateComposer({ attachments:rooms.state(agentId).attachments || [], busy:!!current()?.busy, toolsOpen, enterSend, workMode:agentId===null?draftWorkMode:!!current()?.workMode, toolMenu, chatView:viewOf(agentId), t, L, locale:lang });
  }
  let stateFrame = 0, changedAgents = 0, lastStateLog = -Infinity;
  const changedMessages = new Set();
  function refreshExecution() {
    stateFrame = 0;
    renderSide();
    if (changedAgents && performance.now() - lastStateLog >= 1000) {
      logger.emit('agent.status.changed', {count:changedAgents});
      changedAgents = 0;
      lastStateLog = performance.now();
    }
    if (work === 'chat') {
      if (changedMessages.has(agentId)) {
        remember();
        const viewport = $('.messages');
        chat({follow:viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 48});
      }
      else composer();
    }
    changedMessages.clear();
  }
  // An execution adapter owns execution state and any asynchronous work.
  function applyExecutionState(id, {status, busy = false, completed = false, message, streamId}) {
    if(needsRoom(id)){const epoch=storageEpoch;void ensureRoom(id).then(ok=>{if(ok&&epoch===storageEpoch)applyExecutionState(id,{status,busy,completed,message,streamId});});return;}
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
        const messageId=nextMessage();rooms.append(id,{id:messageId,role:'assistant',text:message,timestamp:Date.now()});
        if(typeof streamId==='string'&&busy)activeStreams.set(id,{key:streamId,id:messageId});
      }
      if(!busy)activeStreams.delete(id);
    }
    if (message !== undefined){changedMessages.add(id);noteRoom(id);}
    if (!stateFrame) stateFrame = requestAnimationFrame(refreshExecution);
  }
  function materializeRoom() {
    if (current()&&!retiredRoomIds.has(agentId)) return current();
    const a = createRoom(agentId===null&&draftWorkMode);
    if(agentId===null){rooms.adoptDraft(a.id);draftWorkMode=false;}
    ++navigationEpoch;agentId = a.id;
    return a;
  }
  async function post() {
    if(posting)return;
    if(!storageReady){toast('Local storage unavailable');return;}
    if(authEnabled&&auth.isBlocked()){auth.show();return;}
    if(viewOf(agentId)!=='chat')return;
    const text=$('#draft').value.trim(),files=[...(rooms.state(agentId).attachments||[])];
    if(!text&&!files.length){if(current()?.busy)execution?.stop?.(agentId);return;}
    const source=agentId,epoch=storageEpoch,model=localStorageModel;
    posting=true;
    try{
      if(source&&model){
        // Check durable same-device erasure before writing; remotely check
        // an existing empty/blocked room to recover legacy ghost directory entries.
        const a=current(),legacyBlank=!a?.started&&source.startsWith('room-')&&!messageCount(source)&&!a?.manualName&&!a?.workMode;
        const erased=retiredRoomIds.has(source)||legacyBlank||await model.isRoomErased(source,{
          checkCloud:!messageCount(source)||cloudSyncStatus?.state==='partial'
        });
        if(epoch!==storageEpoch||model!==localStorageModel)return;
        if(agentId!==source&&!(agentId===null&&retiredRoomIds.has(source)))return;
        if(agentId===source&&($('#draft').value.trim()!==text||rooms.state(source).attachments.length!==files.length||
          rooms.state(source).attachments.some((f,i)=>f.id!==files[i].id)))return;
        if(erased){
          retiredRoomIds.add(source);
          if(await model.roomRetired(source))await model.acceptRoomErasure([encodeURIComponent(source)]);
          if(epoch!==storageEpoch||model!==localStorageModel)return;
          // This send is explicitly new user content. Use a new UUID, not a
          // re-created deleted path; leave legacy nonempty local data available.
          const a=createRoom(!!current()?.workMode);agentId=a.id;++navigationEpoch;
          storageReady=true;
        }
      }
      const a=materializeRoom(),id=a.id;
      const first=id!==source;
      if(id.startsWith('room')&&first&&!a.manualName)agents.update(id,{name:defaultAgentName(text||files[0].name)});
      const message={id:nextMessage(),role:'user',text,files,timestamp:Date.now()};
      rooms.append(id,message);
      if(first)logger.emit('chat.created');
      logger.emit('chat.local_message.added',{count:1});
      agents.update(id,{at:Date.now(),order:messageSequence,...(id.startsWith('room')?{started:true}:{})});rooms.clearDraft(id);
      // Cache trimming can flush storage: only schedule it once both the new
      // agent descriptor and first message are staged in the same turn.
      noteRoom(id);saveLastRoom();
      // If a legacy erased room supplied this new send, retire its old draft
      // after staging the new message, but never clear a changed/newer draft.
      if(source&&source!==id&&retiredRoomIds.has(source)){
        const old=rooms.read(source);
        if(old&&old.draft.trim()===text&&old.attachments.length===files.length&&old.attachments.every((f,i)=>f.id===files[i].id))rooms.clearDraft(source);
      }
      toolsOpen=false;toolMenu='main';if(a.workMode)opened=true;
      renderSide();chat({follow:true});
      if(model){await model.flush();if(epoch!==storageEpoch||model!==localStorageModel)return;}
      if(!authEnabled||auth.getIdentity())execution?.submit?.(id,message);
      composer();$('#draft')?.focus();
    }catch(error){storageError=error?.code??'ERROR';storageNotice();}
    finally{posting=false;}
  }
  function setLocale(locale){
    if(!locales.includes(locale))return false;
    remember();lang=locale;logger.emit('ui.language.changed',{language:lang});
    copy=translations(lang);apply();render();accountData.localize();UI.close();return true;
  }
  const loader=createLoader();
  const globalConfig=createPublicConfig({enabled:authEnabled});globalConfig.start();
  const inlineProgress=createInlineProgress(globalThis.document?.getElementById?.('workspaceProgress'),{delayMs:()=>globalConfig.snapshot().uiProgressDelayMs});
  const auth=createAuthUI({enabled:authEnabled,locale:()=>lang,loader,onChange:(old,next)=>{
    // Account boundary still requires isolation. Membership/display updates
    // for the same principal must not wipe local draft/attachments.
    if(!next||old.id!==next.id||old.type!==next.type&&(old.type==='blacklist'||next.type==='blacklist')){
      ++storageEpoch;++navigationEpoch;accountData.closeStorageDialog();
      cancelDirectory();backgroundRooms=new Map();
      draftWorkMode=false;retiredRoomIds.clear();persistedRooms=new Map();loadedRooms=new Set();roomLoads=new Map();olderLoads=new Map();
      libraryIndexCache=new Map();libraryIndexPending=new Set();
      storageReady=!persist;storageError=null;externalChange=false;cloudSyncStatus=null;cloudDirectoryStatus=null;
      const previous=localStorageModel;localStorageModel=null;
      if(previous){
        const closing=previous.close();retiredStorage.set(old.id,{model:previous,closing});
        void closing.then(()=>{if(retiredStorage.get(old.id)?.model===previous)retiredStorage.delete(old.id);},()=>{retiredError=true;storageNotice();console.warn('Local storage pending for previous principal');});
      }
      selectionAbort?.abort();selectionAbort=undefined;selection=null;selectionBusy=false;toolsOpen=false;toolMenu='main';activeStreams.clear();clearedHistory.clear();expanded.clear();
      UI.close();$('#settingsDialog').replaceChildren();$('#agentCardPopup').replaceChildren();$('#agentCardPopup').hidden=true;releasePreviews();destroyLibrary();messageList?.dispose();messageList=null;
      agents=createAgentIndex([],{onChange:agentChanged});rooms=createRoomStore({onChange:roomChanged});agentId=null;work='chat';cardUI.close();render();
    }else if(old.type!==next.type)composer();
  },onState:()=>{attachTelemetry();accountData.refresh();if(bootSettled&&!localStorageModel&&auth.getIdentity())void initializeStorage();}});
  const accountData=createAccountDataUI({t,locale:()=>lang,storageModel:()=>localStorageModel,
    onStorageChanged:model=>{
      if(model!==localStorageModel)return;
      if(!model.cloudEnabled()){cancelDirectory();cloudDirectoryStatus=null;cloudSyncStatus=null;accountData.syncChanged();}
      syncCloudDirectory(model,auth.getIdentity(),storageEpoch);
    },identity:auth.getIdentity,authState:auth.state,readData:readAccountData,readSyncStatus:()=>cloudSyncStatus&&cloudSyncStatus.state!=='idle'?cloudSyncStatus:cloudDirectoryStatus??cloudSyncStatus,loadData:authEnabled?({identityId,signal})=>createCloudStorageClient({identityId}).usage({signal}):undefined,setLru:authEnabled?(identityId,enabled,signal)=>createCloudStorageClient({identityId}).setLru(enabled,{signal}):undefined});
  function menu() {
    UI.modal(UI.item('language', t('language'), 'language') +
      UI.item('palette', L(7), 'palette') + UI.item('visitor', t('accountData'), 'accountData') + auth.markup(), true,'settings-menu');
  }
  const actions = {
    retryStorage:()=>{void retryRetired();if(localStorageModel)void localStorageModel.retry().catch(()=>{});else void initializeStorage();},
    accountData:()=>{UI.close();cardUI.close();accountData.open();},
    account:auth.show,authGoogle:()=>void auth.action('authGoogle'),authVisitor:()=>void auth.action('authVisitor'),authLogout:()=>void auth.action('authLogout'),authRetry:()=>void auth.action('authRetry'),
    close: UI.close,
    agentCard: cardUI.action,
    agentDelete:id=>{if(!agents.get(id))return;UI.close();const epoch=storageEpoch;void removeAgent(id).then(ok=>{if(ok&&epoch===storageEpoch)restoreCurrent();});},
    pickMessage:id=>{if(!selection||selectionBusy||!(selection.view==='favorites'?selectable().some(m=>m.id===id):rooms.message(agentId,id)))return;selection.ids.has(id)?selection.ids.delete(id):selection.ids.add(id);refreshSelection()},
    cancelMessages: () => {
      if (selectionBusy) selectionAbort?.abort();
      else if (selection) endSelection();
    },
    allMessages:()=>{if(!selection||selectionBusy)return;const ids=selectable().map(m=>m.id);selection.ids=ids.every(id=>selection.ids.has(id))?new Set():new Set(ids);refreshSelection()},
    confirmMessages:()=>{if(!selection||selectionBusy||!selection.ids.size)return;
      const snapshot=selection;
      const names=selectable().filter(m=>snapshot.ids.has(m.id)).slice(0,5).map(m=>(messageText(m,t,L)||m.files?.[0]?.name||'').split('\n')[0].slice(0,65));
      UI.modal(UI.title(esc(t(snapshot.mode==='delete'?'historyConfirm':'downloadMessage')))+'<p>'+esc(selectionLabel())+'</p><p class="selection-summary">'+names.map(esc).join('<br>')+'</p><div class="history-actions compact-actions">'+UI.btn('back',t('cancel'),'close','attachment-control')+UI.btn(snapshot.mode==='delete'?'trash-check':'download-check',t(snapshot.mode==='delete'?'historyDelete':'downloadMessage'),'commitMessages','attachment-control')+'</div>',false,'modal-stage-message-confirm');
      actions.commitMessages=()=>void commitSelection(snapshot);
    },
    past: () => roomList(),
    fresh: newRoom,
    tools: () => {
      if(!toolsOpen)toolMenu='main';
      toolsOpen = !toolsOpen;
      composer();
    },
    chatMenu:()=>{toolMenu='chat';toolsOpen=true;composer()},
    chatBack:()=>{selection=null;remember();rooms.updateState(agentId,{view:'chat'});toolMenu='main';toolsOpen=true;chat()},
    chatView:value=>{if(!['chat','images','documents','favorites'].includes(value))return;selection=null;remember();rooms.updateState(agentId,{view:value});toolMenu='chat';toolsOpen=true;chat()},
    workMode: () => {
      remember();
      const a=current(),enabled=a?!a.workMode:!draftWorkMode;
      if(a)setWorkMode(a,enabled,agents);else draftWorkMode=enabled;
      logger.emit('agent.mode.changed',{enabled});
      if(enabled)opened=true;
      renderSide();
      composer();
    },
    previewMarkdown: id => openAttachment(id),
    openAttachment:id=>openAttachment(id),
    attachmentDraft:()=>openAttachmentCollection(null),
    attachmentCollection:id=>openAttachmentCollection(id),
    collectionFile:id=>openAttachment(id,true),
    attachmentDownload:id=>{const f=findAttachment(id);if(f)downloadLocal(f.file,f.name)},
    collectionAdd:()=>{const c=collectionContext;if(!c||c.room!==agentId||!editable())return;pickerEpoch=storageEpoch;pickerRoom=agentId;pickerMessage=c.messageId;$('#files').click()},
    collectionMode:mode=>{const c=collectionContext;if(c?.room===agentId&&['remove','download'].includes(mode))openAttachmentCollection(c.messageId,mode)},
    collectionAll:()=>{const c=collectionContext;if(c?.room===agentId&&c.mode)openAttachmentCollection(c.messageId,c.mode,c.selected.size===c.files.length?new Set():new Set(c.files.map(f=>f.id)))},
    collectionCancel:()=>{const c=collectionContext;if(c?.room===agentId){if(c.download)c.download.abort();else openAttachmentCollection(c.messageId)}},
    collectionConfirm:()=>{const c=collectionContext;if(!c||c.room!==agentId||c.download||!c.selected.size)return;
      const files=filesFor(c.messageId);if(!files||c.files.some(f=>!files.includes(f))){toast(t('fileChanged'));return;}
      if(c.mode==='download')void downloadCollection(c,files.filter(f=>c.selected.has(f.id)));
      if(c.mode==='remove'&&replaceFiles(c.messageId,files.filter(f=>!c.selected.has(f.id)))){logger.emit('attachment.removed',{count:c.selected.size});if(!openAttachmentCollection(c.messageId))UI.close();}
    },
    downloadFile: id => {
      if (!['images','documents'].includes(viewOf(agentId))) return;
      const file = rooms.file(agentId, id);
      if (file) downloadLocal(file.file, file.name);
    },
    file: () => {pickerEpoch=storageEpoch;pickerRoom=agentId;pickerMessage=undefined;$('#files').click()},
    enter: () => {
      enterSend = !enterSend;
      store.set('enter4', enterSend);
      composer();
    },
    submit: post,
    drop: i => {
      if (rooms.removeAttachment(agentId,+i)) logger.emit('attachment.removed', {count:1});
      composer();
    },
    go: id => {
      UI.close();
      navigate('chat', id);
    },
    language: () => UI.modal(UI.title(t('language')) + '<div class="grid duo">' + ['繁體中文', 'English', 'Français', '日本語', 'Español', 'हिन्दी'].map((v, i) => UI.choice(v, 'lang:' + i, locales[i] === lang)).join('') + '</div>', false, 'settings-panel settings-stage-language'),
    lang: i => setLocale(locales[i]),
    palette: () => appearance(),
    styles: () => appearance(true),
    custom: () => appearance(false, true),
    tune: () => tune(),
    resetStyle: () => tune(true),
    ...styleActions,
    ...roomHistory.actions
  };
  document.addEventListener('click', e => {
    let b = e.target.closest('[data-act]');
    const row=e.target.closest('[data-message-id]');
    if(selection&&row?.dataset.messageId&&!b){actions.pickMessage(row.dataset.messageId);return}
    if (b) {
      let [key, v] = b.dataset.act.split(':');
      actions[key]?.(v);
    }
  });
  document.addEventListener('pointerdown', e => {
    if (!accountData.isOpen() && work === 'chat' && viewOf(agentId)==='chat' && toolsOpen && !e.target.closest('.composer-dock')) {
      toolsOpen = false;
      composer();
    }
  });
  $('#librarySearch').oninput=e=>{
    const view=viewOf(agentId);if(work!=='chat'||view==='chat')return;
    if(selection){selection=null;chat()}
    rooms.setQuery(agentId,view,e.target.value.slice(0,160));
    if (view === 'favorites') chat();
    else refreshLibrary();
  };
  $('#settings').onclick = ()=>{
    const setting=$('#settings');setting.classList.remove('gear-rotating');
    void setting.offsetWidth;setting.classList.add('gear-rotating');
    menu();
    if(authEnabled)refreshIdentity();
  };
  $('#overlay').onclick = e => {
    if (e.target === $('#overlay')) UI.close();
  };
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      if ($('#overlay').classList.contains('show')) UI.close();
      else if(accountData.isOpen()) accountData.back();
      else if(selection) actions.cancelMessages();
      else if(work==='chat'&& viewOf(agentId)!=='chat'){actions.chatBack()}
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
    if(phase==='checking'){if(sinkPrincipal!==null){logger.setSink(null);sinkPrincipal=null;}return;}
    if(!identity||auth.isBlocked()){if(sinkPrincipal!==null){logger.setSink(null);sinkPrincipal=null;}return;}
    if(sinkPrincipal!==identity.id||logger.stats().sinkErrors!==sinkErrors){sinkPrincipal=identity.id;sinkErrors=logger.stats().sinkErrors;logger.setSink(createTelemetrySink());}
  };
  let lastIdentityCheck=Date.now(),lastTouch=lastIdentityCheck;
  function refreshIdentity({active=false,force=false}={}){
    if(!authEnabled||document.visibilityState==='hidden')return;
    const now=Date.now(),phase=auth.state().phase,needsRecovery=phase==='unavailable'||phase==='idle';
    if(!force&&now-lastIdentityCheck<(needsRecovery?10000:30000)&&(!active||now-lastTouch<300000))return;
    const touch=active&&now-lastTouch>=300000;
    lastIdentityCheck=now;if(touch)lastTouch=now;
    // Verify first; only a confirmed absent session may bootstrap a guest.
    void auth.ensure({refreshOnly:!needsRecovery&&!touch});
  }
  if(authEnabled){
    const touch=event=>{if(event.isTrusted&&(Date.now()-lastTouch>=300000||auth.state().phase==='unavailable'))refreshIdentity({active:true});};
    window.addEventListener('pointerdown',touch,{passive:true});
    window.addEventListener('keydown',touch,{passive:true});
    window.addEventListener('focus',()=>refreshIdentity());
    window.addEventListener('online',()=>{refreshIdentity({force:true});if(localStorageModel?.cloudEnabled?.())syncCloudDirectory(localStorageModel,auth.getIdentity(),storageEpoch);});
    document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')refreshIdentity();});
  }
  async function retryRetired(){
    for(const [id,entry] of retiredStorage){try{await entry.closing;}catch{try{entry.closing=entry.model.close();await entry.closing;}catch{continue;}}if(retiredStorage.get(id)===entry)retiredStorage.delete(id);}
    retiredError=retiredStorage.size>0;storageNotice();
  }
  async function initializeStorage(){
    if(!persist||localStorageModel||hydrating)return;
    const identity=auth.getIdentity();
    if(authEnabled&&(!identity||auth.isBlocked()))return;
    const scope=authEnabled?identity.id:'static-preview';
    hydrating=true;const epoch=storageEpoch;let model,folderPrompt=false;
    try{
      const retired=retiredStorage.get(scope);if(retired){try{await retired.closing;}catch{await retired.model.close();}retiredStorage.delete(scope);retiredError=retiredStorage.size>0;storageNotice();}
      if(epoch!==storageEpoch)return;
      model=await createChatStorage(scope,{onCloudPreference:enabled=>{
        if(epoch!==storageEpoch||localStorageModel!==model)return;
        if(!enabled){cancelDirectory();cloudDirectoryStatus=null;cloudSyncStatus=null;}
        accountData.refresh();
        if(enabled)syncCloudDirectory(model,auth.getIdentity(),epoch);
      },onFolderState:status=>{
        if(epoch!==storageEpoch)return;
        if(status.needsPrompt){if(localStorageModel===model&&model)accountData.folderPermissionLost();else folderPrompt=true;}
        if(localStorageModel===model&&model){accountData.refresh();if(status.state==='mounted')syncCloudDirectory(model,auth.getIdentity(),epoch);}
      },cloudEnabled:authEnabled&&['user','member'].includes(identity?.type),onSyncStatus:status=>{if(epoch===storageEpoch){cloudSyncStatus=status;accountData.syncChanged({usageChanged:['idle','partial'].includes(status.state)&&status.done>0});}},policy:()=>globalConfig.snapshot(),onExternalChange:data=>{if(epoch===storageEpoch){if(data?.kind==='erase')void receiveRoomErasure(data,model,epoch);else{externalChange=true;storageNotice();}}},onStatus:({state,code})=>{
        if(epoch!==storageEpoch)return;
        if(state==='SAVED'||state==='ERROR'){storageError=state==='ERROR'?(code??'ERROR'):null;storageNotice();}
      },onEvent:(event,details)=>logger.emit(event,{},details)});
      const recovered=await model.hydrateIndex();
      const saved=lastRoom(scope);
      const initialId=saved!==undefined&&(saved===null||recovered.agents.some(a=>a.id===saved))?saved:recovered.agents[0]?.id??null;
      const limit=globalConfig.snapshot().chatWindowSize;
      const firstWin=await model.hydrateRoomWindow(initialId,{limit,localOnly:true});
      if(epoch!==storageEpoch||authEnabled&&(auth.getIdentity()?.id!==scope||auth.isBlocked())){await model.close();return;}
      localStorageModel=model;
      agents=createAgentIndex(recovered.agents,{onChange:agentChanged});
      rooms=createRoomStore({onChange:roomChanged});
      persistedRooms=recovered.roomIndex;loadedRooms=new Set([initialId]);roomLoads=new Map();olderLoads=new Map();
      libraryIndexCache=new Map();libraryIndexPending=new Set();
      importRoomWindow(initialId,firstWin);
      agentId=initialId;
      storageReady=true;render();accountData.refresh();
      if(folderPrompt)accountData.folderPermissionLost();
      if(authEnabled){syncCloudDirectory(model,auth.getIdentity(),epoch);}
    }catch(error){if(model&&model!==localStorageModel)await model.close().catch(()=>{});if(epoch===storageEpoch){console.warn('Local storage initialization failed',error?.code??error?.name);storageReady=false;localStorageModel=null;const input=$('#draft');if(input)input.disabled=true;storageError=error?.code??error?.name??'ERROR';storageNotice();logger.emit('storage.read',{}, {outcome:'failed'});}}
    finally{hydrating=false;if(epoch!==storageEpoch&&auth.getIdentity()&&!auth.isBlocked())void initializeStorage();}
  }
  void auth.ensure().finally(async()=>{try{await initializeStorage();}finally{boot.update(authEnabled?2:1);boot.finish();bootSettled=true;attachTelemetry();if(authEnabled)logger.emit('ui.init');if(auth.callbackFailed())auth.show();}});
  if(persist){
    const flushLocal=()=>{void localStorageModel?.flush().catch(()=>{});};
    window.addEventListener('pagehide',flushLocal);
    document.addEventListener('visibilitychange',()=>{if(document.hidden)flushLocal();});
    window.addEventListener('focus',()=>{if(!localStorageModel)void initializeStorage();});
  }
  if(!authEnabled)logger.emit('ui.init');
  window.addEventListener('error', () => logger.emit('ui.runtime.error', {source:'error'}, {outcome:'failed'}));
  window.addEventListener('unhandledrejection', () => logger.emit('ui.runtime.error', {source:'unhandledrejection'}, {outcome:'failed'}));
  return {applyExecutionState,getLocale:()=>lang,setLocale,addLocalAttachments,openAttachmentCollection,openAttachment};
}

export {apiContracts} from '../contracts/public/app-apis.mjs';
