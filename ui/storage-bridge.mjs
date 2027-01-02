import { $ } from './components.mjs';
import { createChatStorage } from '../client/model/chat-storage.mjs';

export const storageLabels = {
  'zh-TW': ['本機儲存失敗，尚未保存：', '其他分頁已更新資料，請先保存再重新整理。', '重試', '此聊天室在另一分頁已更新，本地變更已保留至衝突分支，請重新整理後檢視。'],
  en: ['Local storage not saved: ', 'Data changed in another tab. Save before refreshing.', 'Retry', 'This room changed in another tab. Local edits were saved to a conflict branch; reload to review.'],
  fr: ['Enregistrement local échoué : ', 'Données modifiées dans un autre onglet. Enregistrez avant de recharger.', 'Réessayer', 'Ce salon a été modifié dans un autre onglet. Les modifications locales sont conservées sur une branche de conflit ; rechargez pour vérifier.'],
  ja: ['ローカル保存に失敗：', '別のタブで更新されました。保存してから再読み込みしてください。', '再試行', 'このチャットは別のタブで更新されました。ローカル変更は競合ブランチに保存されました。再読み込みして確認してください。'],
  es: ['No se guardaron los datos locales: ', 'Datos modificados en otra pestaña. Guarda antes de recargar.', 'Reintentar', 'Esta sala cambió en otra pestaña. Los cambios locales se guardaron en una rama de conflicto; recarga para revisar.'],
  hi: ['स्थानीय डेटा सहेजा नहीं गया: ', 'दूसरे टैब में डेटा बदला है। रीफ़्रेश से पहले सहेजें।', 'फिर कोशिश करें', 'यह कक्ष दूसरे टैब में बदला है। स्थानीय बदलाव संघर्ष शाखा में सहेजे गए हैं; समीक्षा के लिए रीलोड करें।']
};

export function createStorageBridge({
  persist,
  authEnabled,
  t,
  getLang,
  logger,
  globalConfig,
  inlineProgress,
  auth,
  accountData,
  getAgents,
  getRooms,
  getAgentId,
  getWork,
  isStreamActive,
  onHydrated,
  onRenderChat
}) {
  let localStorageModel = null, hydrating = false, storageReady = !persist, storageJob = null;
  let storageEpoch = 0, storageError = null, externalChange = false, retiredError = false;
  const retiredStorage = new Map();
  let persistedRooms = new Map(), loadedRooms = new Set(), roomLoads = new Map(), roomWindows = new Map();
  let importingRoom = false, trimmingRooms = false;

  const needsRoom = id => !!localStorageModel && persistedRooms.has(id) && !loadedRooms.has(id);
  const messageCount = id => needsRoom(id) ? persistedRooms.get(id).messages : getRooms().messages(id).length;

  function storageNotice() {
    const el = $('#storageNotice');
    if (!persist || !el?.querySelector) return;
    const [fail, changed, retry, conflict] = storageLabels[getLang()] ?? storageLabels.en;
    const isConflict = storageError === 'ROOM_CONFLICT';
    el.hidden = !storageError && !externalChange && !retiredError;
    el.querySelector('span').textContent = isConflict ? conflict : storageError || retiredError ? fail + (storageError ?? 'PREVIOUS_SCOPE_PENDING') : changed;
    el.querySelector('button').hidden = isConflict || (!storageError && !retiredError);
    el.querySelector('button').textContent = retry;
  }

  function importRoom(recovered) {
    importingRoom = true;
    try {
      const rooms = getRooms();
      for (const [id, items] of recovered.messages) for (const item of items) rooms.append(id, item);
      for (const [id, draft] of recovered.drafts) {
        rooms.updateState(id, {draft: draft.draft ?? ''});
        rooms.addAttachments(id, draft.attachments ?? []);
      }
    } finally {
      importingRoom = false;
    }
  }

  async function ensureRoom(id) {
    if (!needsRoom(id)) return true;
    if (roomLoads.has(id)) return roomLoads.get(id);
    const scope = storageEpoch, model = localStorageModel, job = inlineProgress.start(t('loading'));
    const limit = globalConfig.snapshot().chatWindowSize ?? 50;
    const pending = (async () => {
      try {
        await model.flush();
        const recovered = model.hydrateRoomWindow ? await model.hydrateRoomWindow(id, {limit, lazyBlobs: true}) : await model.hydrateRoom(id);
        if (scope !== storageEpoch || model !== localStorageModel || roomLoads.get(id) !== pending) return false;
        importRoom(recovered);
        if (recovered.hasMore !== undefined) roomWindows.set(id, {hasMore: recovered.hasMore, oldestCursor: recovered.oldestCursor, loading: false});
        loadedRooms.add(id);
        return true;
      } catch (error) {
        if (scope === storageEpoch) {
          if (error?.code === 'ROOM_VERSION_CHANGED') externalChange = true;
          else storageError = error?.code ?? error?.name ?? 'ERROR';
          storageNotice();
        }
        return false;
      } finally {
        job.finish();
        if (scope === storageEpoch && roomLoads.get(id) === pending) roomLoads.delete(id);
      }
    })();
    roomLoads.set(id, pending);
    return pending;
  }

  async function loadOlder(id = getAgentId()) {
    const model = localStorageModel, win = roomWindows.get(id);
    if (!model?.hydrateRoomWindow || !win?.hasMore || win.loading) return;
    const epoch = storageEpoch, limit = globalConfig.snapshot().chatWindowSize ?? 50;
    win.loading = true;
    const job = inlineProgress.start(t('loading'));
    try {
      const older = await model.hydrateRoomWindow(id, {limit, before: win.oldestCursor, lazyBlobs: true});
      if (epoch !== storageEpoch || model !== localStorageModel) return;
      const items = older.messages.get(id) ?? [];
      if (items.length) getRooms().prepend(id, items);
      roomWindows.set(id, {hasMore: older.hasMore, oldestCursor: older.oldestCursor, loading: false});
      if (getWork() === 'chat' && getAgentId() === id) onRenderChat();
    } catch (error) {
      if (epoch === storageEpoch) { win.loading = false; storageError = error?.code ?? error?.name ?? 'ERROR'; storageNotice(); }
    } finally {
      job.finish();
    }
  }

  function noteRoom(id) {
    if (!localStorageModel) return;
    loadedRooms.delete(id);
    loadedRooms.add(id);
    void trimRooms();
  }

  async function trimRooms() {
    if (trimmingRooms || !localStorageModel || externalChange || loadedRooms.size <= globalConfig.snapshot().localRoomCacheLimit) return;
    const epoch = storageEpoch, model = localStorageModel;
    trimmingRooms = true;
    try {
      await model.flush();
      if (epoch !== storageEpoch || externalChange || model.status().state !== 'SAVED') return;
      const agents = getAgents(), rooms = getRooms();
      for (const id of loadedRooms) {
        if (loadedRooms.size <= globalConfig.snapshot().localRoomCacheLimit) break;
        if (id === getAgentId() || id === null || agents.get(id)?.busy || isStreamActive(id) || roomLoads.has(id)) continue;
        const draft = rooms.read(id);
        persistedRooms.set(id, {messages: rooms.messages(id).length, draft: !!(draft?.draft || draft?.attachments.length)});
        rooms.evict(id);
        loadedRooms.delete(id);
        roomWindows.delete(id);
      }
    } catch {/* unsaved rooms stay in memory */} finally { trimmingRooms = false; }
  }

  async function prepareRoomDeletion(ids) {
    const model = localStorageModel, epoch = storageEpoch;
    if (!model) return [];
    const job = inlineProgress.start(t('loading'));
    try {
      const keys = await model.planRoomDeletion(ids);
      if (epoch !== storageEpoch || model !== localStorageModel) return false;
      return keys;
    } catch (error) {
      if (epoch === storageEpoch) {
        if (error?.code === 'ROOM_VERSION_CHANGED') externalChange = true;
        else storageError = error?.code ?? error?.name ?? 'ERROR';
        storageNotice();
      }
      return false;
    } finally {
      job.finish();
    }
  }

  async function retryRetired() {
    for (const [id, entry] of retiredStorage) {
      try { await entry.closing; }
      catch { try { entry.closing = entry.model.close(); await entry.closing; } catch { continue; } }
      if (retiredStorage.get(id) === entry) retiredStorage.delete(id);
    }
    retiredError = retiredStorage.size > 0;
    storageNotice();
  }

  async function checkLocalFolder() {
    const model = localStorageModel;
    if (!model) return;
    try {
      const result = await model.folder.check({claimPrompt: true});
      if (model === localStorageModel && result.prompt) accountData.offerRecovery(model);
      if (model === localStorageModel && result.status === 'catalog-required') void accountData.resumeMountRecovery(model);
    } catch {}
  }

  async function hydrateModel(model,scope,epoch) {
      const recovered = await model.hydrateIndex();
      let initialId = recovered.agents[0]?.id ?? null, firstRoom, missingRoom = null;
      const limit = globalConfig.snapshot().chatWindowSize ?? 50;
      try {
        firstRoom = model.hydrateRoomWindow ? await model.hydrateRoomWindow(initialId, {limit, lazyBlobs: true}) : await model.hydrateRoom(initialId);
      } catch (error) {
        if (!['MOUNT_REQUIRED', 'MOUNT_PERMISSION_REQUIRED', 'MOUNT_DATA_MISSING', 'MOUNT_SOURCE_REQUIRED', 'MOUNT_SOURCE_DAMAGED', 'MOUNT_CHANGED', 'MOUNT_IDENTITY_MISMATCH', 'HASH_MISMATCH', 'NotFoundError', 'TypeMismatchError'].includes(typeof error.code === 'string' ? error.code : error.name)) throw error;
        missingRoom = typeof error.code === 'string' ? error.code : error.name;
        initialId = null;
        if (!recovered.roomIndex.has(null)) firstRoom = {messages: new Map(), drafts: []};
      }
      if (epoch !== storageEpoch || (authEnabled && (auth.getIdentity()?.id !== scope || auth.isBlocked()))) {
        return false;
      }
      localStorageModel = model;
      storageError = null;
      externalChange = false;
      persistedRooms = recovered.roomIndex;
      loadedRooms = new Set();
      roomLoads = new Map();
      roomWindows = new Map();
      if (missingRoom) storageError = missingRoom;
      storageReady = true;
      onHydrated({agents: recovered.agents, initialId, firstRoom, importRoom, markLoaded: id => loadedRooms.add(id), setWindow: (id, w) => roomWindows.set(id, w)});
    return true;
  }

  async function refreshRestored(model){
    if(model!==localStorageModel)return;
    const epoch=storageEpoch,scope=authEnabled?auth.getIdentity()?.id:'static-preview';
    hydrating=true;
    try{await hydrateModel(model,scope,epoch);}
    finally{hydrating=false;}
  }
  function setRecoveryBusy(model,busy){
    if(model!==localStorageModel)return;
    storageReady=!busy;onRenderChat();
  }
  async function initializeStorage() {
    if (!persist || localStorageModel || hydrating) return;
    const identity = auth.getIdentity();
    if (authEnabled && (!identity || auth.isBlocked())) return;
    const scope = authEnabled ? identity.id : 'static-preview';
    hydrating = true;
    const epoch = storageEpoch;
    let model;
    try {
      const retired = retiredStorage.get(scope);
      if (retired) {
        try { await retired.closing; } catch { await retired.model.close(); }
        retiredStorage.delete(scope);
        retiredError = retiredStorage.size > 0;
        storageNotice();
      }
      if (epoch !== storageEpoch) return;
      model = await createChatStorage(scope, {
        resumeSession: true,
        policy: () => globalConfig.snapshot(),
        onExternalChange: data => {
          if (epoch !== storageEpoch) return;
          const active = getAgentId();
          const currentScope = 'room:' + encodeURIComponent(active === null ? '~draft' : active);
          if (Array.isArray(data?.scopes) && !data.scopes.includes(currentScope)) return;
          externalChange = true;
          storageNotice();
        },
        onStatus: ({state, code}) => {
          if (epoch !== storageEpoch) return;
          if (state === 'WRITING') storageJob ??= inlineProgress.start(t('loading'));
          else if (state === 'SAVED' || state === 'ERROR') {
            storageJob?.finish();
            storageJob = null;
            storageError = state === 'ERROR' ? (code ?? 'ERROR') : null;
            storageNotice();
          }
        },
        onEvent: (event, details) => logger.emit(event, {}, details),
        onMountChange: () => { if (epoch === storageEpoch) accountData.refreshMount(); },
        onSyncChange: state => {
          if (epoch === storageEpoch) {
            accountData.refreshMount();
            if (state.status !== 'running') void accountData.refreshLocalUsage();
          }
        }
      });
      if(!await hydrateModel(model,scope,epoch)){await model.close();return;}
      accountData.refresh();
      void model.documents.autoCommit().catch(() => {});
      void model.maintain().catch(() => {});
      void checkLocalFolder();
    } catch (error) {
      if (model && model !== localStorageModel) await model.close().catch(() => {});
      if (epoch === storageEpoch) {
        console.warn('Local storage initialization failed', error?.code ?? error?.name);
        storageReady = false;
        localStorageModel = null;
        const input = $('#draft');
        if (input) input.disabled = true;
        storageError = error?.code ?? error?.name ?? 'ERROR';
        storageNotice();
        logger.emit('storage.read', {}, {outcome: 'failed', code: storageError});
      }
    } finally {
      hydrating = false;
      if (epoch !== storageEpoch && auth.getIdentity() && !auth.isBlocked()) void initializeStorage();
    }
  }

  function resetOnAuthChange(oldId) {
    ++storageEpoch;
    persistedRooms = new Map();
    loadedRooms = new Set();
    roomLoads = new Map();
    roomWindows = new Map();
    storageReady = !persist;
    storageError = null;
    externalChange = false;
    storageJob?.finish();
    storageJob = null;
    const previous = localStorageModel;
    localStorageModel = null;
    accountData.closeRecovery();
    if (previous) {
      const closing = previous.close();
      retiredStorage.set(oldId, {model: previous, closing});
      void closing.then(() => {
        if (retiredStorage.get(oldId)?.model === previous) retiredStorage.delete(oldId);
      }, () => {
        retiredError = true;
        storageNotice();
        console.warn('Local storage pending for previous principal');
      });
    }
  }

  function bindWindowHooks() {
    if (!persist) return;
    const flushLocal = () => { void localStorageModel?.flush().catch(() => {}); };
    window.addEventListener('pagehide', flushLocal);
    document.addEventListener('visibilitychange', () => { if (document.hidden) flushLocal(); });
    window.addEventListener('focus', () => {
      if (!localStorageModel) void initializeStorage();
      else { void checkLocalFolder(); void localStorageModel.maintain().catch(() => {}); }
    });
  }

  return {
    storageNotice,
    needsRoom,
    messageCount,
    ensureRoom,
    loadOlder,
    noteRoom,
    trimRooms,
    prepareRoomDeletion,
    initializeStorage,
    refreshRestored,setRecoveryBusy,
    resetOnAuthChange,
    bindWindowHooks,
    retryStorage: () => { void retryRetired(); if (localStorageModel) void localStorageModel.retry().catch(() => {}); else void initializeStorage(); },
    clearRoom: id => { persistedRooms.delete(id); loadedRooms.delete(id); roomLoads.delete(id); roomWindows.delete(id); },
    hasMore: id => !!roomWindows.get(id)?.hasMore,
    agentChanged: (id, value) => { if (!hydrating) localStorageModel?.agent(id, value); },
    roomChanged: (...args) => { if (!hydrating && !importingRoom) localStorageModel?.room(...args); },
    getModel: () => localStorageModel,
    isReady: () => storageReady,
    setReady: v => { storageReady = v; },
    getEpoch: () => storageEpoch,
    setError: code => { storageError = code; storageNotice(); }
  };
}
