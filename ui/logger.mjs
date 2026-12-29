// Version 1 of the local UI event catalog. String fields are closed enums.
const count = value => Number.isSafeInteger(value) && value >= 0;
const boolean = value => typeof value === 'boolean';
const oneOf = (...values) => value => values.includes(value);
const outcomeValue = oneOf('ok', 'failed', 'cancelled', 'rejected');
const specs = {
  'ui.init': ['app', 'info', {}],
  'ui.view.changed': ['app', 'info', {viewType:oneOf('chat', 'editor', 'module', 'images', 'documents', 'favorites')}],
  'ui.sidebar.toggled': ['layout', 'info', {opened:boolean}],
  'ui.sheet.resized': ['layout', 'info', {opened:boolean, height:count}],
  'ui.theme.changed': ['app', 'info', {kind:oneOf('palette','style'), option:oneOf('0','1','2','3','4','5','6','7','8','custom')}],
  'ui.language.changed': ['app', 'info', {language:oneOf('zh-TW', 'en', 'fr', 'ja', 'es', 'hi')}],
  'agent.removed': ['agent', 'info', {count}],
  'agent.renamed': ['agent', 'info', {}],
  'agent.mode.changed': ['agent', 'info', {enabled:boolean}],
  'agent.status.changed': ['agent', 'debug', {count}],
  'chat.download.started': ['chat', 'info', {count}],
  'chat.download.finished': ['chat', 'info', {count}],
  'chat.created': ['chat', 'info', {}],
  'chat.local_message.added': ['chat', 'info', {count}],
  'chat.history.deleted': ['chat', 'info', {count}],
  'binding.created': ['binding', 'info', {bindingType:oneOf('API Key','MCP','CLI')}],
  'binding.removed': ['binding', 'info', {bindingType:oneOf('API Key','MCP','CLI')}],
  'attachment.added': ['attachments', 'info', {count, bytes:count}],
  'attachment.removed': ['attachments', 'info', {count}],
  'ui.runtime.error': ['runtime', 'error', {source:oneOf('error','unhandledrejection')}]
};
export const logEvents = Object.freeze(Object.keys(specs));

/**
 * @typedef {{write(batch: ReadonlyArray<Readonly<object>>): void | Promise<void>}} LogSink
 * @typedef {{queued:number,inFlight:number,emitted:number,delivered:number,dropped:number,sinkErrors:number}} LogStats
 * Creates an in-memory logger. The fixed event catalog bounds every record
 * below 512 bytes, so 1,024 records are also below the 1 MiB budget.
 */
export function createLogger({capacity = 1024, batchSize = 100, intervalMs = 250, timeoutMs = 1500} = {}) {
  const bounded = (value, max) => Number.isFinite(value) ? Math.min(max, Math.max(1, Math.floor(value))) : max;
  capacity = bounded(capacity, 1024);
  batchSize = bounded(batchSize, 100);
  intervalMs = bounded(intervalMs, 10_000);
  timeoutMs = bounded(timeoutMs, 10_000);
  const sessionId = globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2);
  const blockedSinks = new WeakSet();
  const totals = {emitted:0, delivered:0, dropped:0, sinkErrors:0};
  let queue = [], active = null, timer = null, drain = null, inFlight = 0, disposed = false;

  function dropQueue() {
    totals.dropped += queue.length;
    queue = [];
    clearTimeout(timer);
    timer = null;
  }
  function schedule() {
    if (!timer && !drain && active && queue.length) {
      timer = setTimeout(() => { timer = null; void flush(); }, intervalMs);
    }
  }
  function emit(event, data = {}, {outcome, durationMs} = {}) {
    if (disposed || typeof event !== 'string' || !Object.hasOwn(specs,event)) return;
    const seq = ++totals.emitted;
    if (!active) { totals.dropped++; return; }
    const [module, level, fields] = specs[event];
    const safe = {};
    for (const [key, check] of Object.entries(fields)) {
      // Read data properties only, without invoking user-provided getters.
      const value = data && Object.getOwnPropertyDescriptor(data, key);
      if (value && Object.hasOwn(value, 'value') && check(value.value)) safe[key] = value.value;
    }
    if (inFlight + queue.length >= capacity) {
      const evict = ['error','warn'].includes(level)
        ? queue.findIndex(record => ['debug','info'].includes(record.level)) : -1;
      totals.dropped++;
      if (evict < 0) return;
      queue.splice(evict, 1);
    }
    queue.push(Object.freeze({
      schemaVersion:1, ts:new Date().toISOString(), sessionId, seq, module, event, level,
      ...(outcomeValue(outcome) ? {outcome} : {}),
      ...(Number.isFinite(durationMs) && durationMs >= 0 && durationMs <= 600_000 ? {durationMs:Math.round(durationMs)} : {}),
      ...(Object.keys(safe).length ? {data:Object.freeze(safe)} : {})
    }));
    schedule();
  }
  function setSink(sink) {
    if (disposed) return () => {};
    if (sink !== null && (typeof sink?.write !== 'function' || blockedSinks.has(sink))) {
      throw new TypeError('Invalid or quarantined log sink');
    }
    dropQueue();
    const attachment = sink ? {sink} : null;
    active = attachment;
    return () => {
      if (active !== attachment || !attachment) return;
      active = null;
      dropQueue();
    };
  }
  async function write(attachment, batch) {
    const {sink} = attachment;
    let deadline;
    const pending = Promise.resolve().then(() => sink.write(batch));
    const result = await Promise.race([
      pending.then(() => 'delivered', () => 'failed'),
      new Promise(resolve => { deadline = setTimeout(() => resolve('timeout'), timeoutMs); })
    ]);
    clearTimeout(deadline);
    if (result === 'timeout') blockedSinks.add(sink);
    if (result === 'delivered') totals.delivered += batch.length;
    else {
      totals.sinkErrors++;
      totals.dropped += batch.length;
      if (active?.sink === sink && (active === attachment || result === 'timeout')) {
        active = null;
        dropQueue();
      }
    }
  }
  function stats() {
    return {...totals, queued:queue.length, inFlight};
  }
  function flush() {
    if (drain) return drain;
    clearTimeout(timer);
    timer = null;
    const before = stats();
    const attachment = active, lastSeq = queue.at(-1)?.seq ?? 0;
    drain = Promise.resolve().then(async () => {
      while (active && active === attachment && queue[0]?.seq <= lastSeq) {
        let length = 0;
        while (length < batchSize && queue[length]?.seq <= lastSeq) length++;
        const batch = Object.freeze(queue.splice(0, length));
        inFlight = batch.length;
        await write(attachment, batch);
        inFlight = 0;
      }
      return {
        delivered:totals.delivered - before.delivered,
        dropped:totals.dropped - before.dropped,
        sinkErrors:totals.sinkErrors - before.sinkErrors,
        queued:queue.length
      };
    }).finally(() => { drain = null; schedule(); });
    return drain;
  }
  function dispose() {
    disposed = true;
    active = null;
    dropQueue();
  }
  return {emit, setSink, flush, stats, dispose};
}
