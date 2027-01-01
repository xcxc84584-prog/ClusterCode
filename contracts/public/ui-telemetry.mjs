// Only these event names may cross the untrusted browser boundary. The server
// never accepts client principal IDs, free-form messages, request data or tokens.
export const uiTelemetryEvents=Object.freeze([
  'storage.read','storage.force.commit','storage.folder.sync','storage.backup.download','storage.backup.recover',
  'storage.sync.write','storage.sync.push','storage.sync.pull','storage.sync.observe',
  'storage.window.load','storage.index.sync','storage.outbox.flush','storage.conflict.preserved',
  'storage.delete.preview','storage.delete.committed','storage.lru.reclaimed',
  'storage.cache.trimmed','storage.direct.upload',
  'storage.pointer.select','storage.pointer.reset','storage.pointer.ack',
  'storage.branch.created','storage.branch.archived','storage.retention.purged','storage.device.revoked',
  'version.snapshot','version.branch','version.verify','storage.commit','version.restore',
  'ui.init','ui.view.changed','ui.sidebar.toggled','ui.sheet.resized','ui.theme.changed','ui.language.changed',
  'agent.removed','agent.renamed','agent.mode.changed','agent.status.changed',
  'chat.download.started','chat.download.finished','chat.created','chat.local_message.added','chat.history.deleted',
  'binding.created','binding.removed','attachment.added','attachment.removed','attachment.updated',
  'attachment.collection.opened','image.document.opened','ui.runtime.error','markdown.document.opened','markdown.render.failed'
]);

const allowed=new Set(uiTelemetryEvents);
export const validTelemetryRows=rows=>Array.isArray(rows)&&rows.length>=1&&rows.length<=100&&rows.every(row=>row&&allowed.has(row.event)&&Object.keys(row).every(k=>['event','outcome','durationMs'].includes(k))&&(row.outcome===undefined||['ok','failed','cancelled','rejected'].includes(row.outcome))&&(row.durationMs===undefined||Number.isFinite(row.durationMs)&&row.durationMs>=0&&row.durationMs<=600000));
