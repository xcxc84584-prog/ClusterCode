import { $, esc, icon, UI } from './components.mjs';
import { downloadLocal, downloadMessages, operationGrid } from './message-ui.mjs';
import { attachmentKind, attachmentContent, attachmentRow, attachmentSize, totalBytes, imageMime } from './attachment.mjs';
import { openImageViewer, validateImage } from './image-viewer.mjs';
import { canPreviewMarkdown, openMarkdownFile } from './markdown-viewer.mjs';
import { createInlineProgress } from './progress.mjs';

export function createAttachmentController({
  t,
  lang,
  logger,
  toast,
  attachmentLimits,
  getRooms,
  getWork,
  getAgentId,
  getViewOf,
  getQueryOf,
  getSelection,
  isStorageReady,
  getStorageEpoch,
  getLocalStorageModel,
  isAuthBlocked,
  normalizeQuery,
  nextFile,
  composer,
  messageChanged,
  closeTools,
  inlineProgress,
  globalConfig
}) {
  const previews = new Map();
  let previewObserver = null, previewBytes = 0;
  let pickerRoom, pickerMessage, pickerEpoch;
  let collectionContext = null;

  const draftFiles = () => getRooms().state(getAgentId()).attachments;
  const filesFor = (messageId, room = getAgentId()) => messageId === null ? getRooms().state(room).attachments : getRooms().message(room, messageId)?.files;
  const editable = () => isStorageReady() && getWork() === 'chat' && !getSelection() && !isAuthBlocked();
  const isImage = f => !!imageMime(f) || (f.file?.type || f.type || '').startsWith('image/');

  function releasePreviews() {
    previewObserver?.disconnect();
    previewObserver = null;
    for (const {url} of previews.values()) URL.revokeObjectURL(url);
    previews.clear();
    previewBytes = 0;
  }

  function unobservePreviews(node) {
    if (previewObserver) for (const img of node.querySelectorAll('[data-preview]')) previewObserver.unobserve(img);
  }

  function previewURL(file, blob = file.file) {
    const cached = previews.get(file.id);
    if (cached) {
      previews.delete(file.id);
      previews.set(file.id, cached);
      return cached.url;
    }
    const size = blob?.size ?? file.size ?? file.file?.size ?? 0, budget = 32 * 1024 * 1024;
    if (!blob || size > budget) return null;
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

  async function attachmentBlob(file) {
    const model = getLocalStorageModel();
    if (file.documentPath || (canPreviewMarkdown(file) && model && !file.lazyBlobKey)) {
      if (!model) throw Error('STORAGE_UNAVAILABLE');
      return model.attachmentDocuments.blob(file);
    }
    if (!file.file && file.lazyBlobKey) {
      if (!model?.loadAttachmentBlob) throw Error('STORAGE_UNAVAILABLE');
      return model.loadAttachmentBlob(file);
    }
    return file.file;
  }

  function observePreviews(host) {
    if (typeof IntersectionObserver === 'undefined') return;
    const room = getAgentId();
    previewObserver ??= new IntersectionObserver((entries, observer) => {
      if (room !== getAgentId()) return;
      for (const entry of entries) {
        if (!entry.isIntersecting || !entry.target.isConnected) continue;
        const img = entry.target;
        observer.unobserve(img);
        const file = getRooms().file(room, img.dataset.preview);
        if (!file) continue;
        const attach = blob => {
          const cur = getRooms().file(room, file.id);
          if (room !== getAgentId() || !img.isConnected || cur?.file !== file.file || cur?.lazyBlobKey !== file.lazyBlobKey) return;
          const url = previewURL(file, blob);
          if (url) img.src = url;
        };
        const resolve = file.file ? Promise.resolve(file.file) : file.lazyBlobKey ? attachmentBlob(file) : Promise.reject(Error('FILE_UNAVAILABLE'));
        if (imageMime(file)) void resolve.then(blob => validateImage({...file, file: blob})).then(data => attach(data.blob), () => {});
        else if ((file.file?.type || file.type) === 'image/svg+xml' && (file.size ?? file.file?.size ?? 0) <= 2097152) void resolve.then(attach, () => {});
      }
    }, {root: $('.messages'), rootMargin: '160px'});
    for (const img of host.querySelectorAll('[data-preview]')) previewObserver.observe(img);
  }

  function libraryFiles(a, view) {
    const q = normalizeQuery(getQueryOf(a?.id ?? null, view));
    return getRooms().files(a?.id ?? null).filter(f => (view === 'images' ? isImage(f) : !isImage(f)) && normalizeQuery(f.name).includes(q));
  }

  function fileMarkup(file) {
    const preview = (imageMime(file) || (file.file?.type || file.type) === 'image/svg+xml') ? '<img data-preview="' + esc(file.id) + '" alt="">' : '';
    return '<button type="button" data-act="' + (canPreviewMarkdown(file) ? 'previewMarkdown:' : attachmentKind(file) === 'image' ? 'openAttachment:' : 'downloadFile:') + esc(file.id) + '" data-file-operation="' + esc(file.id) + '" title="' + esc(file.name) +
      '" aria-label="' + esc(t(attachmentKind(file) === 'download' ? 'downloadMessage' : 'viewAttachment') + ': ' + file.name) + '">' + preview +
      attachmentContent(file, lang()) + '</button>';
  }

  async function runDownload(items, signal, progress, count = items.length) {
    const start = performance.now(); let outcome = 'ok';
    logger.emit('chat.download.started', {count});
    try { await downloadMessages(items, t, i => copyLabel(i), {signal, onProgress: progress.update, resolveFile: attachmentBlob}); }
    catch (error) { outcome = error.name === 'AbortError' ? 'cancelled' : 'failed'; throw error; }
    finally { logger.emit('chat.download.finished', {count}, {outcome, durationMs: performance.now() - start}); }
  }

  // Note: downloadMessages receives label lookup callback `L`.
  let copyLabel = () => '';
  function setLabelFn(fn) { copyLabel = fn; }

  async function downloadAttachment(file) {
    const epoch = getStorageEpoch(), job = inlineProgress.start(t('downloadMessage'));
    try {
      const blob = await attachmentBlob(file);
      if (epoch === getStorageEpoch()) downloadLocal(blob, file.name);
    } catch {
      if (epoch === getStorageEpoch()) toast(t('batchFailed'));
    } finally {
      job.finish();
    }
  }

  function addLocalAttachments(files) {
    if (!isStorageReady() || getWork() !== 'chat' || getViewOf(getAgentId()) !== 'chat' || getSelection() || isAuthBlocked()) return false;
    if (!Array.isArray(files) || files.some(f => !(f instanceof Blob) || typeof f.name !== 'string')) return false;
    const existing = draftFiles(), bytes = files.reduce((n, f) => n + f.size, 0);
    if (existing.length + files.length > attachmentLimits.count || totalBytes(existing) + bytes > attachmentLimits.bytes) {
      toast(t('attachmentLimit'));
      return false;
    }
    if (!files.length) return true;
    getRooms().addAttachments(getAgentId(), files.map(file => ({id: nextFile(), name: file.name, file})));
    logger.emit('attachment.added', {count: files.length, bytes});
    closeTools();
    composer();
    if ($('#overlay').classList.contains('show') && $('#settingsDialog').classList.contains('attachment-draft')) openAttachmentCollection(null);
    return true;
  }

  function replaceFiles(messageId, files, room = getAgentId()) {
    if (room !== getAgentId() || !editable() || files.length > attachmentLimits.count || totalBytes(files) > attachmentLimits.bytes) {
      toast(t('attachmentLimit'));
      return false;
    }
    const current = [...(filesFor(messageId, room) || [])], next = new Map(files.map(f => [f.id, f]));
    if (!getRooms().replaceAttachments(room, messageId, files)) return false;
    for (const f of current) {
      const replacement = next.get(f.id);
      if (!replacement || replacement.file !== f.file) {
        const cached = previews.get(f.id);
        if (cached) { URL.revokeObjectURL(cached.url); previews.delete(f.id); previewBytes -= cached.size; }
      }
    }
    messageChanged();
    composer();
    return true;
  }

  function addToCollection(messageId, files) {
    const existing = filesFor(messageId);
    if (!existing || !files.length || files.some(f => !(f instanceof Blob) || typeof f.name !== 'string')) return false;
    const next = [...existing, ...files.map(file => ({id: nextFile(), name: file.name, file}))];
    if (!replaceFiles(messageId, next)) return false;
    logger.emit('attachment.added', {count: files.length, bytes: files.reduce((n, f) => n + f.size, 0)});
    return true;
  }

  function openAttachmentCollection(messageId = null, mode = null, selected = new Set()) {
    if (getWork() !== 'chat' || getSelection()) return false;
    const room = getAgentId(), files = filesFor(messageId);
    if (!files?.length) return false;
    const picked = files.filter(f => selected.has(f.id)), canEdit = editable(), locale = lang();
    const control = (glyph, label, act, disabled = false, caption = label) => '<button type="button" class="attachment-control" data-act="' + act + '" title="' + esc(label) + '" aria-label="' + esc(label) + '" ' + (disabled ? 'disabled' : '') + '>' + icon(glyph) + '<span class="attachment-action-label">' + esc(caption) + '</span></button>';
    const allLabel = t(picked.length === files.length ? 'historyDeselectAll' : 'historySelectAll');
    const confirm = mode ? control(mode === 'remove' ? 'trash-check' : 'download-check', t(mode === 'remove' ? 'removeSelected' : 'downloadSelected').replace('{n}', picked.length), 'collectionConfirm', !picked.length, t(mode === 'remove' ? 'historyDelete' : 'downloadMessage') + ' (' + picked.length + ')') : '';
    UI.modal('<div class="attachment-header"><strong title="' + esc(t('attachmentCollection')) + '">' + esc(t('attachmentCollection')) + '</strong>' + (mode ? '<button type="button" class="attachment-select-all" data-act="collectionAll" aria-pressed="' + (picked.length === files.length) + '" title="' + esc(allLabel) + '">' + esc(allLabel) + '</button>' : '') + '</div>' +
      '<div class="attachment-summary"><p class="small">' + esc(t('attachmentCount').replace('{n}', files.length) + ' · ' + attachmentSize(totalBytes(files), locale)) + '</p>' +
      (mode ? '<p class="small" aria-live="polite">' + esc(t('selectionFiles').replace('{n}', picked.length) + ' · ' + attachmentSize(totalBytes(picked), locale)) + '</p>' : '') + '</div>' +
      '<div class="attachment-list">' + files.map(f => '<div class="attachment-row">' + (mode ?
        '<label class="attachment-select-row">' + attachmentContent(f, locale) + '<input type="checkbox" data-collection-pick="' + esc(f.id) + '" ' + (selected.has(f.id) ? 'checked' : '') + ' aria-label="' + esc(f.name) + '"></label>' :
        attachmentRow(f, t, locale, 'collectionFile:' + f.id)) + '</div>').join('') + '</div>' +
      (mode === 'download' ? '<div class="cc-inline-progress collection-progress" hidden role="status"><progress aria-label="' + esc(t('progress')) + '"></progress><span data-progress-label></span></div>' : '') +
      '<div class="attachment-footer">' + control('plus', t('addFiles'), 'collectionAdd', !canEdit || !!mode) + (mode === 'download' ? confirm : control('download', t('downloadMessage'), 'collectionMode:download', !!mode)) +
      (mode === 'remove' ? confirm : control('trash', t('removeAttachment'), 'collectionMode:remove', !canEdit || !!mode, t('historyDelete'))) + control(mode ? 'back' : 'close', t(mode ? 'cancel' : 'close'), mode ? 'collectionCancel' : 'close') + '</div>',
    false, 'modal-stage-attachments' + (messageId === null ? ' attachment-draft' : ''));
    collectionContext = {room, messageId, files: [...files], mode, selected: new Set(selected)};
    const context = collectionContext;
    UI.onModalDispose(() => { context.download?.abort(); if (collectionContext === context) collectionContext = null; });
    for (const input of document.querySelectorAll('[data-collection-pick]')) input.onchange = () => {
      const c = collectionContext;
      if (!c || c.room !== getAgentId()) return;
      const next = new Set(c.selected);
      input.checked ? next.add(input.dataset.collectionPick) : next.delete(input.dataset.collectionPick);
      openAttachmentCollection(c.messageId, c.mode, next);
      [...document.querySelectorAll('[data-collection-pick]')].find(el => el.dataset.collectionPick === input.dataset.collectionPick)?.focus();
    };
    if (!mode) logger.emit('attachment.collection.opened', {count: files.length}, {outcome: 'ok'});
    return true;
  }

  async function downloadCollection(c, files) {
    if (c.download) return;
    const controller = c.download = new AbortController();
    const host = $('.collection-progress'), progress = createInlineProgress(host, {delayMs: () => globalConfig.snapshot().uiProgressDelayMs}).start(t('downloadMessage') + ' (' + files.length + ')');
    const dialog = host?.closest('[role=dialog]');
    for (const el of dialog?.querySelectorAll('button,input') ?? []) if (el.dataset.act !== 'collectionCancel') el.disabled = true;
    try { await runDownload([{id: 'attachments', files}], controller.signal, progress, files.length); }
    catch (error) { if (error.name !== 'AbortError') toast(t('batchFailed')); }
    finally {
      progress.finish(); c.download = null;
      if (collectionContext === c && c.room === getAgentId()) openAttachmentCollection(c.messageId);
    }
  }

  function findAttachment(id) { return draftFiles().find(f => f.id === id) || getRooms().file(getAgentId(), id); }
  function fileTarget(id) {
    const room = getAgentId(), messageId = getRooms().attachmentOwner(room, id), file = findAttachment(id);
    if (messageId === undefined || !file) return null;
    return {room, messageId, file};
  }
  function changeFile(target, replacement) {
    if (target.room !== getAgentId() || !editable() || findAttachment(target.file.id) !== target.file) {
      toast(t('fileChanged'));
      return false;
    }
    const files = filesFor(target.messageId, target.room);
    if (!files) return false;
    const ok = replaceFiles(target.messageId, files.flatMap(f => f.id === target.file.id ? (replacement ? [replacement] : []) : [f]), target.room);
    if (ok && replacement) logger.emit('attachment.updated', {count: 1}, {outcome: 'ok'});
    return ok;
  }

  function openFileOperations(id) {
    if (getWork() !== 'chat' || getSelection()) return;
    const target = fileTarget(id);
    if (!target) return;
    const {file, messageId} = target, kind = attachmentKind(file), context = collectionContext?.room === getAgentId() ? collectionContext : null;
    const back = context ? () => openAttachmentCollection(context.messageId) : () => UI.close();
    const item = (glyph, key, action, disabled = false, pressed = null) => '<button type="button" data-file-action="' + action + '" title="' + esc(t(key)) + '" ' + (disabled ? 'disabled' : '') + (pressed === null ? '' : ' aria-pressed="' + pressed + '"') + '>' + icon(glyph) + '<span>' + esc(t(key)) + '</span></button>';
    const canEdit = editable(), items = [];
    if (kind !== 'download') items.push(item(kind === 'image' ? 'image' : 'document', 'viewAttachment', 'view'));
    if (kind === 'markdown') items.push(item('edit', 'editFile', 'edit', !canEdit));
    items.push(item('trash', 'historyDelete', 'delete', !canEdit), item('download', 'downloadMessage', 'download'));
    if (messageId !== null) items.push(item('bookmark', 'favorite', 'favorite', !canEdit, !!file.favorite));
    if (kind === 'markdown' || (file.file?.type || file.type) === 'text/plain' || imageMime(file) === 'image/png') items.push(item('copy', 'copyFile', 'copy'));
    items.push(item('rename', 'renameFile', 'rename', !canEdit));
    UI.modal('<div class="message-ops">' + UI.title(esc(t('fileActions') + ' · ' + file.name)) + operationGrid(items) + '</div>', false, 'modal-stage-file-actions');
    if (context) $('#settingsDialog .row button').onclick = e => { e.stopPropagation(); back(); };
    for (const btn of document.querySelectorAll('[data-file-action]')) btn.onclick = async () => {
      if (target.room !== getAgentId() || findAttachment(id) !== file) { toast(t('fileChanged')); return; }
      switch (btn.dataset.fileAction) {
        case 'view': case 'edit': openAttachment(id, false, btn.dataset.fileAction === 'edit', context); break;
        case 'download': void downloadAttachment(file); break;
        case 'favorite': {
          const loaded = file.lazyBlobKey && !file.file && !file.documentPath ? {...file, file: await attachmentBlob(file)} : file;
          if (changeFile(target, {...loaded, favorite: !file.favorite})) back();
          break;
        }
        case 'delete':
          UI.modal(UI.title(esc(file.name)) + '<p>' + esc(t('removeAttachment')) + '?</p><div class="history-actions compact-actions">' + UI.btn('back', t('cancel'), 'close', 'attachment-control') + '<button type="button" id="fileRemoveConfirm" class="attachment-control" title="' + esc(t('historyConfirm')) + '" aria-label="' + esc(t('historyConfirm')) + '">' + icon('trash-check') + '</button></div>', false, 'modal-stage-file-delete');
          $('#fileRemoveConfirm').onclick = () => {
            if (changeFile(target, null)) {
              logger.emit('attachment.removed', {count: 1});
              if (context && !openAttachmentCollection(context.messageId)) UI.close();
              else if (!context) UI.close();
            }
          };
          break;
        case 'rename':
          UI.modal(UI.title(esc(t('renameFile'))) + '<form id="fileRenameForm" class="agent-rename-form"><input id="fileRename" type="text" maxlength="240" required aria-label="' + esc(t('renameFile')) + '"><div class="history-actions compact-actions">' + UI.btn('back', t('cancel'), 'close', 'attachment-control') + '<button type="submit" class="attachment-control" title="' + esc(t('save')) + '" aria-label="' + esc(t('save')) + '">' + icon('check') + '</button></div></form>', false, 'modal-stage-file-rename');
          $('#fileRename').value = file.name;
          $('#fileRenameForm').onsubmit = async e => {
            e.preventDefault();
            const name = $('#fileRename').value.trim();
            if (!name || /[\\/\u0000-\u001f]/.test(name)) return;
            const srcBlob = file.documentPath ? null : await attachmentBlob(file);
            if (changeFile(target, {...file, name, ...(file.documentPath ? {} : {file: new File([srcBlob], name, {type: srcBlob.type, lastModified: srcBlob.lastModified})})})) back();
          };
          break;
        case 'copy': {
          const epoch = getStorageEpoch();
          try {
            if (imageMime(file) === 'image/png') {
              const blob = await attachmentBlob(file);
              const data = await validateImage({...file, file: blob});
              if (epoch !== getStorageEpoch()) return;
              await navigator.clipboard.write([new ClipboardItem({'image/png': data.blob})]);
            } else {
              const data = await (await attachmentBlob(file)).text();
              if (epoch !== getStorageEpoch()) return;
              await navigator.clipboard.writeText(data);
            }
            if (epoch === getStorageEpoch()) toast(t('copiedMessage'));
          } catch {
            if (epoch === getStorageEpoch()) toast(t('copyFailed'));
          }
          break;
        }
      }
    };
  }

  function openAttachment(id, fromCollection = false, edit = false, priorContext = null) {
    if (getWork() !== 'chat' || getSelection()) return false;
    const target = fileTarget(id);
    if (!target?.file?.file && !target?.file?.documentPath && !target?.file?.lazyBlobKey) return false;
    const {file, room, messageId} = target;
    const context = priorContext || (fromCollection && collectionContext?.room === getAgentId() ? collectionContext : null);
    const back = context ? () => { if (getAgentId() === room && !openAttachmentCollection(context.messageId)) UI.close(); } : null;
    const kind = attachmentKind(file);
    if (kind === 'markdown') {
      const model = getLocalStorageModel(), epoch = getStorageEpoch();
      const allowed = () => epoch === getStorageEpoch() && model === getLocalStorageModel() && editable() && findAttachment(id) === target.file;
      const save = model && editable() ? updated => { if (!allowed()) return false; const ok = changeFile(target, updated); if (ok) { target.file = findAttachment(id); toast(t('fileSaved')); } return ok; } : null;
      const openMd = resolved => openMarkdownFile(resolved, {t, logger, toast, back, locale: lang(), save, edit, allowed, storage: model?.attachmentDocuments});
      if (!file.file && !file.documentPath && file.lazyBlobKey) void attachmentBlob(file).then(blob => { if (epoch === getStorageEpoch()) void openMd({...file, file: blob}); }, () => { if (epoch === getStorageEpoch()) toast(t('batchFailed')); });
      else void openMd(file);
    } else if (kind === 'image') {
      const source = context?.files || (messageId === null ? draftFiles() : getViewOf(getAgentId()) === 'images' ? getRooms().files(getAgentId()) : filesFor(messageId));
      const images = source.filter(f => attachmentKind(f) === 'image');
      if (images.some(f => !f.file && f.lazyBlobKey)) {
        const epoch = getStorageEpoch();
        void Promise.all(images.map(async f => f.file || !f.lazyBlobKey ? f : {...f, file: await attachmentBlob(f)})).then(resolved => { if (epoch === getStorageEpoch()) openImageViewer(resolved, resolved.findIndex(f => f.id === id), {t, locale: lang(), back, logger}); }, () => { if (epoch === getStorageEpoch()) toast(t('batchFailed')); });
      } else openImageViewer(images, images.findIndex(f => f.id === id), {t, locale: lang(), back, logger});
    } else void downloadAttachment(file);
    return true;
  }

  function handleFileInput(e) {
    const picked = Array.from(e.target.files);
    e.target.value = '';
    if ((pickerEpoch !== undefined && pickerEpoch !== getStorageEpoch()) || (pickerRoom !== undefined && pickerRoom !== getAgentId())) {
      pickerRoom = pickerMessage = pickerEpoch = undefined;
      return;
    }
    const target = pickerMessage;
    pickerRoom = pickerMessage = pickerEpoch = undefined;
    if (target !== undefined && target !== null) {
      if (addToCollection(target, picked)) openAttachmentCollection(target);
    } else addLocalAttachments(picked);
  }

  const actions = {
    previewMarkdown: id => openAttachment(id),
    openAttachment: id => openAttachment(id),
    attachmentDraft: () => openAttachmentCollection(null),
    attachmentCollection: id => openAttachmentCollection(id),
    collectionFile: id => openAttachment(id, true),
    attachmentDownload: id => { const f = findAttachment(id); if (f) void downloadAttachment(f); },
    collectionAdd: () => {
      const c = collectionContext;
      if (!c || c.room !== getAgentId() || !editable()) return;
      pickerEpoch = getStorageEpoch(); pickerRoom = getAgentId(); pickerMessage = c.messageId;
      $('#files').click();
    },
    collectionMode: mode => { const c = collectionContext; if (c?.room === getAgentId() && ['remove', 'download'].includes(mode)) openAttachmentCollection(c.messageId, mode); },
    collectionAll: () => { const c = collectionContext; if (c?.room === getAgentId() && c.mode) openAttachmentCollection(c.messageId, c.mode, c.selected.size === c.files.length ? new Set() : new Set(c.files.map(f => f.id))); },
    collectionCancel: () => { const c = collectionContext; if (c?.room === getAgentId()) { if (c.download) c.download.abort(); else openAttachmentCollection(c.messageId); } },
    collectionConfirm: () => {
      const c = collectionContext;
      if (!c || c.room !== getAgentId() || c.download || !c.selected.size) return;
      const files = filesFor(c.messageId);
      if (!files || c.files.some(f => !files.includes(f))) { toast(t('fileChanged')); return; }
      if (c.mode === 'download') void downloadCollection(c, files.filter(f => c.selected.has(f.id)));
      if (c.mode === 'remove' && replaceFiles(c.messageId, files.filter(f => !c.selected.has(f.id)))) {
        logger.emit('attachment.removed', {count: c.selected.size});
        if (!openAttachmentCollection(c.messageId)) UI.close();
      }
    },
    downloadFile: id => {
      if (!['images', 'documents'].includes(getViewOf(getAgentId()))) return;
      const file = getRooms().file(getAgentId(), id);
      if (file) void downloadAttachment(file);
    },
    file: () => { pickerEpoch = getStorageEpoch(); pickerRoom = getAgentId(); pickerMessage = undefined; $('#files').click(); },
    drop: i => {
      if (getRooms().removeAttachment(getAgentId(), +i)) logger.emit('attachment.removed', {count: 1});
      composer();
    }
  };

  return {
    releasePreviews,
    unobservePreviews,
    observePreviews,
    isImage,
    libraryFiles,
    fileMarkup,
    attachmentBlob,
    runDownload,
    setLabelFn,
    addLocalAttachments,
    openAttachmentCollection,
    openFileOperations,
    openAttachment,
    handleFileInput,
    cancelFilePicker: () => { pickerRoom = pickerMessage = pickerEpoch = undefined; },
    actions
  };
}
