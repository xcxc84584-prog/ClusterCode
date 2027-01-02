import {uiEventRegistry,safeEventCode,safeEventStage} from '../contracts/public/ui-telemetry.mjs';
// Version 2 of the local UI event catalog, derived from the single uiEventRegistry.
const count = value => Number.isSafeInteger(value) && value >= 0;
const boolean = value => typeof value === 'boolean';
const oneOf = (...values) => value => values.includes(value);
const outcomeValue = oneOf('ok', 'failed', 'cancelled', 'rejected');
const compileField = spec => spec === 'count' ? count : spec === 'boolean' ? boolean : oneOf(...spec.enum);
const specs = Object.fromEntries(Object.entries(uiEventRegistry).map(([id, def]) => [
  id,
  [def.module, def.level, Object.fromEntries(Object.entries(def.fields).map(([k, v]) => [k, compileField(v)]))]
]));
export const logEvents = Object.freeze(Object.keys(specs));

/**
 * @typedef {{write(batch: ReadonlyArray<Readonly<object>>): void | Promise<void>}} LogSink
 * @typedef {{queued:number,inFlight:number,emitted:number,delivered:number,dropped:number,unregistered:number,missingCode:number,sinkErrors:number}} LogStats
 * Creates an in-memory logger. The fixed event catalog bounds every record
 * below 512 bytes, so 1,024 records are also below the 1 MiB budget.
 */
export function createLogger({capacity = 1024, batchSize = 100, intervalMs = 250, timeoutMs = 1500} = {}) {
  const catalog=new Map(Object.entries(specs));
  const bounded = (value, max) => Number.isFinite(value) ? Math.min(max, Math.max(1, Math.floor(value))) : max;
  capacity = bounded(capacity, 1024);
  batchSize = bounded(batchSize, 100);
  intervalMs = bounded(intervalMs, 10_000);
  timeoutMs = bounded(timeoutMs, 10_000);
  const sessionId = globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2);
  const blockedSinks = new WeakSet();
  const totals = {emitted:0, delivered:0, dropped:0, unregistered:0, missingCode:0, sinkErrors:0};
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
  function emit(event, data = {}, {outcome, durationMs, code, stage} = {}) {
    if (disposed) return;
    if (typeof event !== 'string' || !catalog.has(event)) { totals.unregistered++; return; }
    const seq = ++totals.emitted;
    const rawCode = code ?? (data && Object.getOwnPropertyDescriptor(data, 'code')?.value);
    const rawStage = stage ?? (data && Object.getOwnPropertyDescriptor(data, 'stage')?.value);
    const safeCode = typeof rawCode === 'string' && safeEventCode.test(rawCode) ? rawCode : undefined;
    const safeStage = typeof rawStage === 'string' && safeEventStage.test(rawStage) ? rawStage : undefined;
    const [module, level, fields] = catalog.get(event);
    if ((outcome === 'failed' || level === 'error') && !safeCode) totals.missingCode++;
    if (!active) { totals.dropped++; return; }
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
      ...(safeCode ? {code:safeCode} : {}),
      ...(safeStage ? {stage:safeStage} : {}),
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
  function registerEvent({id,module,level='info',fields={}}){
    if(disposed||typeof module!=='string'||!/^[a-z][a-z0-9-]{0,31}$/.test(module)||typeof id!=='string'||
       id.length>80||!id.startsWith(module+'.')||!/^[a-z][a-z0-9.-]+$/.test(id)||catalog.has(id)||catalog.size>=256||
       !['debug','info','warn','error'].includes(level)||!fields||typeof fields!=='object'||Object.keys(fields).length>4)
      throw new TypeError('Invalid log event contract');
    const checks=Object.create(null);
    for(const [key,type] of Object.entries(fields)){
      if(!/^[a-z][a-zA-Z0-9]{0,19}$/.test(key)||!['count','boolean'].includes(type))throw new TypeError('Invalid log field');
      checks[key]=type==='count'?count:boolean;
    }
    const record=[module,level,checks];catalog.set(id,record);
    return ()=>{if(catalog.get(id)===record)catalog.delete(id);};
  }
  return {emit, setSink, flush, stats, dispose,registerEvent,events:()=>[...catalog.keys()],resetBuffer:dropQueue};
}

export {apiContracts} from '../contracts/public/logger-apis.mjs';
