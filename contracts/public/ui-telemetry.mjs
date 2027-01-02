// Single authoritative catalog of UI/client events. Only events marked
// telemetry:true may cross the untrusted browser boundary. The server never
// accepts client principal IDs, free-form messages, request data or tokens.
const count='count',bool='boolean',enumOf=(...values)=>Object.freeze({enum:Object.freeze(values)});
export const uiEventRegistry=Object.freeze({
  'ui.init':Object.freeze({module:'app',level:'info',telemetry:true,fields:Object.freeze({})}),
  'ui.view.changed':Object.freeze({module:'app',level:'info',telemetry:true,fields:Object.freeze({viewType:enumOf('chat','editor','module','images','documents','favorites')})}),
  'ui.sidebar.toggled':Object.freeze({module:'layout',level:'info',telemetry:true,fields:Object.freeze({opened:bool})}),
  'ui.sheet.resized':Object.freeze({module:'layout',level:'info',telemetry:true,fields:Object.freeze({opened:bool,height:count})}),
  'ui.theme.changed':Object.freeze({module:'app',level:'info',telemetry:true,fields:Object.freeze({kind:enumOf('palette','style'),option:enumOf('0','1','2','3','4','5','6','7','8','custom')})}),
  'ui.language.changed':Object.freeze({module:'app',level:'info',telemetry:true,fields:Object.freeze({language:enumOf('zh-TW','en','fr','ja','es','hi')})}),
  'agent.removed':Object.freeze({module:'agent',level:'info',telemetry:true,fields:Object.freeze({count})}),
  'agent.renamed':Object.freeze({module:'agent',level:'info',telemetry:true,fields:Object.freeze({})}),
  'agent.mode.changed':Object.freeze({module:'agent',level:'info',telemetry:true,fields:Object.freeze({enabled:bool})}),
  'agent.status.changed':Object.freeze({module:'agent',level:'debug',telemetry:true,fields:Object.freeze({count})}),
  'chat.download.started':Object.freeze({module:'chat',level:'info',telemetry:true,fields:Object.freeze({count})}),
  'chat.download.finished':Object.freeze({module:'chat',level:'info',telemetry:true,fields:Object.freeze({count})}),
  'chat.created':Object.freeze({module:'chat',level:'info',telemetry:true,fields:Object.freeze({})}),
  'chat.local_message.added':Object.freeze({module:'chat',level:'info',telemetry:true,fields:Object.freeze({count})}),
  'chat.history.deleted':Object.freeze({module:'chat',level:'info',telemetry:true,fields:Object.freeze({count})}),
  'binding.created':Object.freeze({module:'binding',level:'info',telemetry:true,fields:Object.freeze({bindingType:enumOf('API Key','MCP','CLI')})}),
  'binding.removed':Object.freeze({module:'binding',level:'info',telemetry:true,fields:Object.freeze({bindingType:enumOf('API Key','MCP','CLI')})}),
  'attachment.added':Object.freeze({module:'attachments',level:'info',telemetry:true,fields:Object.freeze({count,bytes:count})}),
  'attachment.updated':Object.freeze({module:'attachments',level:'info',telemetry:true,fields:Object.freeze({count})}),
  'attachment.removed':Object.freeze({module:'attachments',level:'info',telemetry:true,fields:Object.freeze({count})}),
  'attachment.collection.opened':Object.freeze({module:'attachments',level:'info',telemetry:true,fields:Object.freeze({count})}),
  'image.document.opened':Object.freeze({module:'attachments',level:'info',telemetry:true,fields:Object.freeze({})}),
  'markdown.document.opened':Object.freeze({module:'markdown',level:'info',telemetry:true,fields:Object.freeze({})}),
  'markdown.document.operation':Object.freeze({module:'markdown',level:'info',telemetry:false,fields:Object.freeze({})}),
  'markdown.render.failed':Object.freeze({module:'markdown',level:'error',telemetry:true,fields:Object.freeze({})}),
  'storage.read':Object.freeze({module:'storage',level:'info',telemetry:true,fields:Object.freeze({})}),
  'storage.commit':Object.freeze({module:'storage',level:'info',telemetry:true,fields:Object.freeze({})}),
  'storage.migration':Object.freeze({module:'storage',level:'info',telemetry:false,fields:Object.freeze({})}),
  'storage.recovery':Object.freeze({module:'storage',level:'info',telemetry:false,fields:Object.freeze({})}),
  'storage.room.conflict':Object.freeze({module:'storage',level:'warn',telemetry:false,fields:Object.freeze({})}),
  'version.snapshot':Object.freeze({module:'version',level:'info',telemetry:true,fields:Object.freeze({})}),
  'version.branch':Object.freeze({module:'version',level:'info',telemetry:true,fields:Object.freeze({})}),
  'version.verify':Object.freeze({module:'version',level:'info',telemetry:true,fields:Object.freeze({})}),
  'version.restore':Object.freeze({module:'version',level:'info',telemetry:true,fields:Object.freeze({})}),
  'backup.complete':Object.freeze({module:'backup',level:'info',telemetry:false,fields:Object.freeze({bytes:count,missing:count})}),
  'backup.partial':Object.freeze({module:'backup',level:'warn',telemetry:false,fields:Object.freeze({bytes:count,missing:count})}),
  'backup.failed':Object.freeze({module:'backup',level:'error',telemetry:false,fields:Object.freeze({})}),
  'backup.restore.complete':Object.freeze({module:'backup',level:'info',telemetry:false,fields:Object.freeze({completed:count,total:count})}),
  'backup.restore.waiting':Object.freeze({module:'backup',level:'warn',telemetry:false,fields:Object.freeze({completed:count,total:count})}),
  'viewer.document.open':Object.freeze({module:'viewer',level:'info',telemetry:false,fields:Object.freeze({})}),
  'viewer.document.commit':Object.freeze({module:'viewer',level:'info',telemetry:false,fields:Object.freeze({})}),
  'viewer.document.close':Object.freeze({module:'viewer',level:'info',telemetry:false,fields:Object.freeze({})}),
  'viewer.document.unavailable':Object.freeze({module:'viewer',level:'warn',telemetry:false,fields:Object.freeze({})}),
  'auth.offline.unlocked':Object.freeze({module:'auth',level:'info',telemetry:false,fields:Object.freeze({})}),
  'ui.runtime.error':Object.freeze({module:'runtime',level:'error',telemetry:true,fields:Object.freeze({source:enumOf('error','unhandledrejection')})})
});
export const uiTelemetryEvents=Object.freeze(Object.keys(uiEventRegistry).filter(k=>uiEventRegistry[k].telemetry));
export const safeEventCode=/^[A-Z0-9_]{1,48}$/;
export const safeEventStage=/^[a-z0-9._-]{1,32}$/;

const allowed=new Set(uiTelemetryEvents);
export const validTelemetryRows=rows=>Array.isArray(rows)&&rows.length>=1&&rows.length<=100&&rows.every(row=>row&&allowed.has(row.event)&&Object.keys(row).every(k=>['event','outcome','durationMs','code','stage'].includes(k))&&(row.outcome===undefined||['ok','failed','cancelled','rejected'].includes(row.outcome))&&(row.durationMs===undefined||Number.isFinite(row.durationMs)&&row.durationMs>=0&&row.durationMs<=600000)&&(row.code===undefined||typeof row.code==='string'&&safeEventCode.test(row.code))&&(row.stage===undefined||typeof row.stage==='string'&&safeEventStage.test(row.stage)));
