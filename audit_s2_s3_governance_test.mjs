import 'fake-indexeddb/auto';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createAuthClient, identityRecordKey} from './ui/auth-client.mjs';
import {authLocalizationIssues} from './ui/auth.mjs';
import {createInlineProgress} from './ui/progress.mjs';
import {uiEventRegistry, uiTelemetryEvents, validTelemetryRows} from './contracts/public/ui-telemetry.mjs';
import {logEvents, createLogger} from './ui/logger.mjs';
import {createTelemetrySink} from './ui/telemetry-client.mjs';
import {apiContracts as localStorageContracts, localStoragePolicyDefaults} from './contracts/public/local-storage-apis.mjs';
import {localCliCatalog} from './client/model/version-cli.mjs';
import {publicRuntimePolicyFields, runtimePolicyFields, runtimePolicyDefaults} from './contracts/public/iam-policy.mjs';
import {runtimePolicyContracts} from './contracts/public/runtime-policy-apis.mjs';
import {createPublicConfig} from './ui/global-config.mjs';
import {createIdentityPlacement} from './dcam/address/identity-placement.mjs';
import {createRouting} from './dcam/address/routing.mjs';
import {createIdentityRouter} from './dcam/data/identity-router.mjs';
import {openIndexTrans} from './client/data/index-trans.mjs';
import {createLocalStorageModel} from './client/model/local-storage.mjs';
import {createRestoreJobs} from './client/model/local-restore.mjs';
import {createGlobalControl} from './modules/diagnosis/control.mjs';

function makeLocalStorage() {
  const map = new Map();
  return {
    getItem: k => map.has(k) ? map.get(k) : null,
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k)
  };
}

function makeFakeStore() {
  const ops = ['policy','configure','runtimeGet','runtimeConfigure','taskClaim','taskSave','taskStatus','visitor','session','revoke','putFlow','consumeFlow','login','diagnosisResolve','diagnosisIssue','diagnosisList','diagnosisDescribe','diagnosisRevoke','diagnosisAudit','diagnosisLogs','audit','logs','cleanup','controlObservationappend'];
  const store = {};
  for (const op of ops) store[op] = async () => ({ok: true});
  return store;
}

test('F04: offline unlock verifies non-extractable HMAC-SHA256 IDB snapshot, rejects forged localStorage and tampers, wipes on logout/blacklist/user-switch', async () => {
  assert.deepEqual(authLocalizationIssues(), []);
  let mode = 'online-user-a';
  const ls = makeLocalStorage();
  const changes = [];
  const fetcher = async path => {
    if (mode === 'offline') throw new TypeError('network down');
    if (path === '/api/auth/session') {
      if (mode === 'online-user-a') return Response.json({identity: {id: 'user-a', type: 'user', name: 'Alice'}});
      if (mode === 'online-user-b') return Response.json({identity: {id: 'user-b', type: 'user', name: 'Bob'}});
      if (mode === 'blacklist') return Response.json({identity: {id: 'user-a', type: 'blacklist'}});
      return Response.json({identity: null});
    }
    if (path === '/api/auth/logout') return Response.json({identity: {id: 'visitor-new', type: 'visitor'}});
    return Response.json({identity: {id: 'visitor-new', type: 'visitor'}});
  };

  // Fresh client with ONLY spoofed localStorage must reject unlockOffline
  ls.setItem(identityRecordKey, JSON.stringify({id: 'spoofed-admin', type: 'user'}));
  const spoofClient = createAuthClient({enabled: true, fetcher: async () => { throw new TypeError('offline'); }, storage: ls, events: null});
  assert.equal(await spoofClient.hasOfflineSnapshot(), false);
  await assert.rejects(() => spoofClient.unlockOffline(), err => err.code === 'OFFLINE_UNAVAILABLE');

  // Verified login stores signed non-extractable snapshot
  const client = createAuthClient({enabled: true, fetcher, storage: ls, events: null, onChange: (o, n) => changes.push([o?.id, n?.id, n?.type])});
  await client.ensure();
  assert.equal(client.state().phase, 'verified');
  assert.equal(await client.hasOfflineSnapshot(), true);

  // Offline reconnect enables explicit unlockOffline
  mode = 'offline';
  const client2 = createAuthClient({enabled: true, fetcher, storage: ls, events: null});
  await client2.ensure();
  assert.equal(client2.state().phase, 'unavailable');
  assert.equal(await client2.hasOfflineSnapshot(), true);
  const unlocked = await client2.unlockOffline();
  assert.equal(unlocked.id, 'user-a');
  assert.equal(client2.state().phase, 'offline-unlocked');
  assert.equal(client2.state().offline, true);
  // Transient refresh while offline retains offline-unlocked
  await client2.ensure({refreshOnly: true});
  assert.equal(client2.state().phase, 'offline-unlocked');

  // Reconnect as different user switches scope and replaces snapshot
  mode = 'online-user-b';
  const switchChanges = [];
  const client3 = createAuthClient({enabled: true, fetcher, storage: ls, events: null, onChange: (o, n) => switchChanges.push([o?.id, n?.id])});
  await client3.ensure({refreshOnly: true});
  assert.equal(client3.snapshot().identity.id, 'user-b');
  await client3.hasOfflineSnapshot();
  // Wait for queued snapshot save, then tamper payload directly in IDB
  await new Promise((ok, no) => {
    const r = indexedDB.open('cluster-code.offline-auth.v1', 1);
    r.onsuccess = () => {
      const db = r.result;
      const tx = db.transaction('records', 'readwrite');
      const os = tx.objectStore('records');
      const g = os.get('snapshot');
      g.onsuccess = () => {
        os.put({...g.result, payload: {...g.result.payload, id: 'evil-admin'}}, 'snapshot');
      };
      tx.oncomplete = () => { db.close(); ok(); };
      tx.onerror = () => { db.close(); no(tx.error); };
    };
  });
  assert.equal(await client3.hasOfflineSnapshot(), false, 'tampered HMAC payload must fail verification');
  await assert.rejects(() => client3.unlockOffline(), err => err.code === 'OFFLINE_UNAVAILABLE');

  // Blacklist wipes snapshot
  mode = 'blacklist';
  await client3.ensure({refreshOnly: true});
  assert.equal(await client3.hasOfflineSnapshot(), false);

  // Logout wipes snapshot
  mode = 'online-user-a';
  await client3.ensure({refreshOnly: true});
  assert.equal(await client3.hasOfflineSnapshot(), true);
  await client3.logout();
  assert.equal(await client3.hasOfflineSnapshot(), false);
});

test('F10: concurrent createInlineProgress keeps host visible when job B finishes before job A', async () => {
  const attrs = new Map();
  const bar = {max: 0, value: 0, removeAttribute: k => attrs.delete(k)};
  const label = {textContent: ''};
  const host = {hidden: true, querySelector: sel => sel === 'progress' ? bar : label};
  const mgr = createInlineProgress(host, {delayMs: 10});

  const jobA = mgr.start('Job A', 100);
  const jobB = mgr.start('Job B', 50);
  assert.equal(mgr.activeCount(), 2);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(host.hidden, false);
  assert.ok(label.textContent.includes('(2)'), `expected concurrent count badge, got ${label.textContent}`);

  jobB.finish();
  assert.equal(mgr.activeCount(), 1);
  assert.equal(host.hidden, false, 'finishing job B must not hide active job A');
  assert.ok(label.textContent.includes('Job A'));

  jobA.finish();
  assert.equal(mgr.activeCount(), 0);
  assert.equal(host.hidden, true, 'host should hide once all jobs finish');
});

test('F11 & F18: single uiEventRegistry, logger stats counters, safe code/stage, and browser-local labels', async () => {
  const expectedTelemetry = Object.keys(uiEventRegistry).filter(k => uiEventRegistry[k].telemetry).sort();
  assert.deepEqual([...uiTelemetryEvents].sort(), expectedTelemetry);
  assert.deepEqual([...logEvents].sort(), Object.keys(uiEventRegistry).sort());

  const delivered = [];
  const logger = createLogger({intervalMs: 10});
  logger.setSink({write: batch => { delivered.push(...batch); }});
  logger.emit('not.registered.event');
  logger.emit('backup.failed', {code: 'DISK_FULL', stage: 'backup.write'}, {outcome: 'failed'});
  logger.emit('markdown.render.failed', {}, {outcome: 'failed'});
  logger.emit('storage.read', {code: 'bad lowercase spaces!!', stage: 'INVALID STAGE!'});
  await logger.flush();

  const stats = logger.stats();
  assert.equal(stats.unregistered, 1);
  assert.equal(stats.missingCode, 1);
  assert.equal(delivered.length, 3);
  assert.equal(delivered[0].code, 'DISK_FULL');
  assert.equal(delivered[0].stage, 'backup.write');
  assert.equal(delivered[2].code, undefined);
  assert.equal(delivered[2].stage, undefined);
  logger.dispose();

  // Telemetry row validation accepts safe bounded code/stage, rejects unsafe values
  assert.equal(validTelemetryRows([{event: 'storage.read', outcome: 'failed', code: 'DISK_FULL', stage: 'sync.write'}]), true);
  assert.equal(validTelemetryRows([{event: 'storage.read', outcome: 'failed', code: 'secret token value'}]), false);
  assert.equal(validTelemetryRows([{event: 'backup.complete'}]), false, 'telemetry:false event must not cross boundary');

  let sentBody = null;
  const sink = createTelemetrySink(async (_url, init) => { sentBody = JSON.parse(init.body); return Response.json({accepted: 1}); });
  await sink.write([{event: 'storage.read', outcome: 'failed', code: 'DISK_FULL', stage: 'sync.write'}, {event: 'backup.complete'}]);
  assert.equal(sentBody.length, 1);
  assert.equal(sentBody[0].code, 'DISK_FULL');
  assert.equal(sentBody[0].stage, 'sync.write');

  // F18: browser-local labeling
  assert.ok(localStorageContracts.length > 20);
  for (const c of localStorageContracts) assert.equal(c.executionLocation, 'browser-local');
  assert.ok(localCliCatalog.length >= 10);
  for (const item of localCliCatalog) assert.equal(item.executionLocation, 'browser-local');
});

test('F13: observation write saturation is bounded to <=25% of identityNodeMaxActive without starving auth', async () => {
  const store = makeFakeStore();
  let releaseObs;
  const obsGate = new Promise(r => { releaseObs = r; });
  let obsEntered = 0;
  store.controlObservationappend = async () => {
    obsEntered++;
    await obsGate;
    return {inserted: 1};
  };
  const policy = {...runtimePolicyDefaults, identityNodeMaxActive: 8, observationWriteConcurrency: 4};
  const placement = createIdentityPlacement({
    revision: 0, control: 'db02-main', buckets: Array(256).fill('db02-main'),
    groups: [{id: 'db02-main', provider: 'neon', primary: {id: 'db02-primary', store}, replicas: []}]
  });
  const router = createIdentityRouter({placement, routing: createRouting(), policy: () => policy});
  // Cap should be floor(8 * 0.25) = 2 even though observationWriteConcurrency is 4
  assert.equal(router.observationStats().cap, 2);

  const p1 = router.controlObservationappend({});
  const p2 = router.controlObservationappend({});
  await assert.rejects(() => router.controlObservationappend({}), err => err.code === 'BACKPRESSURE');
  assert.equal(router.observationStats().dropped, 1);

  // Auth/session calls remain healthy while observation writes are blocked
  const sessionRes = await router.session({hash: 'x'});
  assert.deepEqual(sessionRes, {ok: true});
  releaseObs();
  await Promise.all([p1, p2]);
  assert.equal(obsEntered, 2);
  assert.equal(router.observationStats().active, 0);
});

test('F14 & F15: unified runtimePolicyFields owners, derived iam.config.get, global-config status, and sync honesty', async () => {
  const roomLimitField = runtimePolicyFields.find(f => f.key === 'localRoomCacheLimit');
  assert.equal(roomLimitField.owner, 'storage');
  assert.equal(roomLimitField.public, true);
  assert.ok(Object.hasOwn(localStoragePolicyDefaults, 'localBackupConcurrency'));

  const iamCfg = runtimePolicyContracts.find(c => c.id === 'iam.config.get');
  const expectedKeys = ['revision', ...publicRuntimePolicyFields.map(f => f.key)].sort();
  assert.deepEqual(Object.keys(iamCfg.response).sort(), expectedKeys);

  const cfg = createPublicConfig({
    enabled: true,
    fetcher: async () => Response.json({revision: 3, uiProgressDelayMs: 600, chatWindowSize: 80, localConfigPollMs: 30000})
  });
  await cfg.refresh();
  assert.equal(cfg.snapshot().uiProgressDelayMs, 600);
  assert.equal(cfg.snapshot().chatWindowSize, 80);
  assert.equal(cfg.status().pollMs, 30000);
  assert.equal(cfg.status().syncMode, 'eventual-poll-on-focus-online');
  assert.ok(typeof cfg.status().lastSyncAt === 'number');
  cfg.dispose();

  const control = createGlobalControl({
    call: async () => ({revision: 1, runtimeRevision: 1, apiRevision: 1, disabled: {}, selected: {}, identities: {}}),
    registry: {replaceState() {}, list: () => []},
    providers: {list: () => [], metrics: () => []},
    probe: async () => {},
    stats: () => ({}),
    manifest: () => ({}),
    commands: [],
    effective: () => ({runtimeRevision: 1, apiRevision: 1})
  });
  const resetList = await control['diagnosis.reset.list']({module: ['storage']});
  assert.ok(resetList.items.some(i => i.key === 'localRoomCacheLimit' && i.module === 'storage'));
  const sysStatus = await control['diagnosis.system.config.status']({}, {});
  assert.equal(sysStatus.clientSyncMode, 'eventual-poll-on-focus-online');
  assert.deepEqual(sysStatus.nonResettable, ['password.secret', 'local.indexeddb', 'local.folder']);
});

test('F16: recoveryEvidence cleans only expired metadata without touching live blocks; restore caches validation and caps auto retries at 12', async () => {
  const scope = 's2-f16-' + crypto.randomUUID();
  const tx = await openIndexTrans(scope);
  const model = await createLocalStorageModel(scope, {openTrans: async () => tx});
  model.stage('keep/1', new Blob(['live-data-must-stay'], {type: 'text/plain'}));
  await model.flush();

  const now = Date.now();
  // Seed one expired and one fresh recovery-evidence record directly
  await new Promise((ok, no) => {
    const r = indexedDB.open('cluster-code.local.v1.' + encodeURIComponent(scope), 5);
    r.onsuccess = () => {
      const db = r.result;
      const t = db.transaction('metadata', 'readwrite');
      t.objectStore('metadata').put({data: new Blob(['old']), createdAt: now - 40 * 86_400_000, bytes: 3}, 'recovery-evidence:old');
      t.objectStore('metadata').put({data: new Blob(['fresh']), createdAt: now - 2 * 86_400_000, bytes: 5}, 'recovery-evidence:fresh');
      t.oncomplete = () => { db.close(); ok(); };
      t.onerror = () => { db.close(); no(t.error); };
    };
  });

  const before = await model.recoveryEvidence.status();
  assert.equal(before.count, 2);
  assert.equal(before.bytes, 8);
  const cleaned = await model.recoveryEvidence.clean({maxAgeDays: 30, confirm: true, now});
  assert.equal(cleaned.count, 1);
  const after = await model.recoveryEvidence.status();
  assert.equal(after.count, 1);
  // Live record remains readable
  const live = await model.readAll({keys: ['keep/1']});
  assert.equal(await live[0][1].text(), 'live-data-must-stay');
  await model.close();

  // Restore validation cache + MAX_AUTO_RETRIES=12
  let validateCalls = 0;
  let storedTask = null;
  const fakeIt = {
    getRestoreTask: async () => storedTask,
    listRestoreTasks: async () => storedTask ? [storedTask] : [],
    putRestoreTask: async (expected, task) => {
      if ((storedTask?.revision ?? null) !== expected) throw Object.assign(Error('CONFLICT'), {code: 'RESTORE_TASK_CONFLICT'});
      storedTask = task;
      return task;
    },
    getBackup: async () => ({id: 'b1', hash: 'h1', status: 'VALID'})
  };
  const jobs = createRestoreJobs(fakeIt, {
    withBackup: async (_id, fn) => fn({body: {docs: [{path: 'cluster/local/documents/a.txt', id: 'f1', main: 'm1', members: []}], dirty: [], values: []}, pool: {}}, null, async () => {}),
    validate: async () => { validateCalls++; },
    physicalBlock: async () => { throw Error('UNEXPECTED'); },
    previewRestore: async () => ({}),
    restoreFiles: async () => ({
      restoreFile: async () => { throw Object.assign(Error('TEMP_LOCK'), {code: 'TEMP_LOCK'}); },
      close: async () => {}
    }),
    restoreLegacy: async () => {},
    onEvent: () => {}
  });
  storedTask = {
    id: 't1', backupId: 'b1', base: null, hash: 'h1', revision: 0, status: 'WAITING',
    runner: null, leaseUntil: 0, nextRetry: 0, time: now,
    items: [{key: 'cluster/local/documents/a.txt', path: 'cluster/local/documents/a.txt', status: 'PENDING', attempt: 10}]
  };
  await jobs.resume(); // attempt 11: validates once, still schedules retry
  assert.equal(validateCalls, 1);
  assert.ok(storedTask.nextRetry > 0);
  storedTask = {...storedTask, nextRetry: 0};
  await jobs.resume(); // attempt 12: uses cached validation, stops auto retries
  assert.equal(validateCalls, 1, 'non-force retry within 10min should reuse cached backup validation');
  assert.equal(storedTask.nextRetry, null, 'MAX_AUTO_RETRIES=12 must halt automatic retry polling');
  assert.equal(storedTask.manualRetryRequired, true);
  await jobs.close();
});

test('F12, F17, F20: UI sub-layer DAG rules, honest single-authority topology, and bindings honesty', async () => {
  const {readFileSync} = await import('node:fs');
  const {allowed, inspect} = await import('./scripts/check-architecture.mjs');
  const result = inspect();
  assert.deepEqual(result.errors, []);
  assert.ok(result.serverFiles > 0 && result.clientFiles > 0);
  // Reverse edges across UI sub-layers must be rejected
  assert.equal(allowed('ui/components.mjs', 'ui/app.mjs'), false);
  assert.equal(allowed('ui/message-ui.mjs', 'ui/auth.mjs'), false);
  assert.equal(allowed('ui/auth.mjs', 'ui/app.mjs'), false);
  assert.equal(allowed('ui/components.mjs', 'client/data/index-trans.mjs'), false);
  // Downward edges from ui-entry to new controllers must be allowed
  assert.equal(allowed('ui/app.mjs', 'ui/storage-bridge.mjs'), true);
  assert.equal(allowed('ui/app.mjs', 'ui/attachment-controller.mjs'), true);

  // F12: honest single-authority topology in router and control status
  const store = makeFakeStore();
  const placement = createIdentityPlacement({
    revision: 0, control: 'db02-main', buckets: Array(256).fill('db02-main'),
    groups: [{id: 'db02-main', provider: 'neon', primary: {id: 'db02-primary', store}, replicas: []}]
  });
  const router = createIdentityRouter({placement, routing: createRouting(), policy: () => runtimePolicyDefaults});
  const topo = router.identityTopology();
  assert.equal(topo.mode, 'single-authority');
  assert.equal(topo.activePrimary, 'db02-primary');
  assert.equal(topo.horizontalScalingReady, false);
  assert.deepEqual(topo.singlePointsOfFailure, ['db02-primary']);

  const control = createGlobalControl({
    call: async () => ({revision: 1, runtimeRevision: 1, apiRevision: 1, disabled: {}, selected: {}, identities: {}}),
    registry: {replaceState() {}, list: () => []},
    providers: {list: () => [], metrics: () => []},
    probe: async () => {},
    stats: () => ({}),
    topology: () => topo,
    manifest: () => ({}),
    commands: [],
    effective: () => ({runtimeRevision: 1, apiRevision: 1})
  });
  const sysStatus = await control['diagnosis.system.config.status']({}, {});
  assert.equal(sysStatus.authorityTopology.mode, 'single-authority');
  assert.equal(sysStatus.authorityTopology.activePrimary, 'db02-primary');
  assert.equal(sysStatus.authorityTopology.horizontalScalingReady, false);
  assert.deepEqual(sysStatus.authorityTopology.singlePointsOfFailure, ['db02-primary']);

  // F20: bindings UI must preserve honest executionUnavailable messaging
  const bindingsSource = readFileSync(new URL('./ui/bindings.mjs', import.meta.url), 'utf8');
  assert.ok(bindingsSource.includes("t('executionUnavailable')"));
});
