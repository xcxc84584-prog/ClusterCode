import 'fake-indexeddb/auto';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createLocalStorageModel} from './client/model/local-storage.mjs';
import {createLocalFiles} from './client/model/local-files.mjs';
import {createLocalBackup} from './client/model/local-backup.mjs';
import {openIndexTrans} from './client/data/index-trans.mjs';

function makeMockFolder(scope, {failWriteAt = null} = {}) {
  const id = crypto.randomUUID(), binding = crypto.randomUUID(), name = 'ClusterCode-' + id;
  let writes = 0, permission = 'granted';
  function dir(label) {
    const dirs = new Map(), files = new Map();
    return {
      kind: 'directory', name: label, dirs, files,
      queryPermission: async () => permission,
      async getDirectoryHandle(n, {create = false} = {}) {
        if (!dirs.has(n)) {
          if (!create) throw new DOMException('missing', 'NotFoundError');
          dirs.set(n, dir(n));
        }
        return dirs.get(n);
      },
      async getFileHandle(n, {create = false} = {}) {
        if (!files.has(n)) {
          if (!create) throw new DOMException('missing', 'NotFoundError');
          files.set(n, new Blob([]));
        }
        return {
          getFile: async () => files.get(n),
          createWritable: async () => {
            let bytes = new Blob([]);
            return {
              write: async data => {
                writes++;
                if (typeof failWriteAt === 'function' ? failWriteAt(writes, n) : failWriteAt === writes) {
                  throw Object.assign(Error('DISK_FULL'), {code: 'DISK_FULL'});
                }
                bytes = data instanceof Blob ? data : new Blob([data]);
              },
              close: async () => files.set(n, bytes),
              abort: async () => {}
            };
          }
        };
      },
      async *values() {
        for (const d of dirs.values()) yield d;
        for (const [k, f] of files.entries()) yield {kind: 'file', name: k, getFile: async () => f};
      },
      async removeEntry(n, {recursive = false} = {}) {
        if (!dirs.has(n) && !files.has(n)) throw new DOMException('missing', 'NotFoundError');
        if (dirs.has(n) && !recursive) throw new DOMException('not empty', 'InvalidModificationError');
        dirs.delete(n);
        files.delete(n);
      }
    };
  }
  const root = dir('root');
  return {
    id, binding, name, root,
    get writes() { return writes; },
    setFail(fn) { failWriteAt = fn; },
    async init() {
      const app = await root.getDirectoryHandle(name, {create: true});
      app.files.set('mount.json', new Blob([JSON.stringify({schemaVersion: 1, id, owner: scope})]));
      return app;
    },
    async openModel() {
      return createLocalStorageModel(scope, {
        openTrans: async () => {
          const db = await openIndexTrans(scope);
          return {
            ...db,
            getMount: async () => {
              const value = await db.getMount();
              return value ? {...value, handle: root} : null;
            }
          };
        }
      });
    },
    async mount(tx) {
      const app = await this.init();
      await tx.setMount(null, {id, binding, owner: scope, directory: name});
      return app;
    }
  };
}

test('F01: disjoint chat rooms from two stale tabs coexist on MAIN; same-room conflict preserves MAIN and side branch', async () => {
  const scope = 'f01-' + crypto.randomUUID();
  const seed = await createLocalStorageModel(scope);
  seed.stage('agents/r0', {id: 'r0', name: 'Seed'});
  await seed.flush();
  await seed.close();

  const tabA = await createLocalStorageModel(scope);
  const tabB = await createLocalStorageModel(scope);
  tabA.stage('agents/roomA', {id: 'roomA', name: 'Room A'});
  tabA.stage('chat/roomA/messages/m1', {id: 'm1', text: 'hello A', persistOrder: 0});
  await tabA.flush();

  tabB.stage('agents/roomB', {id: 'roomB', name: 'Room B'});
  tabB.stage('chat/roomB/messages/m1', {id: 'm1', text: 'hello B', persistOrder: 0});
  await tabB.flush();

  const branchesAfterDisjoint = await tabB.branch('list');
  assert.equal(Object.keys(branchesAfterDisjoint).length, 1, 'disjoint room commits must stay on MAIN');
  const all = new Map(await tabB.readAll());
  assert.equal(all.get('chat/roomA/messages/m1')?.text, 'hello A');
  assert.equal(all.get('chat/roomB/messages/m1')?.text, 'hello B');
  assert.equal((await tabB.verify()).integrity, 'PASS');

  // Now simulate same-room concurrent edit from tabA (still at stale base) vs tabB.
  tabA.stage('chat/roomA/messages/m2', {id: 'm2', text: 'from A', persistOrder: 1});
  await tabA.flush();
  tabB.stage('chat/roomA/messages/m2', {id: 'm2', text: 'from B', persistOrder: 1});
  let conflictErr = null;
  try {
    await tabB.flush();
  } catch (e) {
    conflictErr = e;
  }
  assert.equal(conflictErr?.code, 'ROOM_CONFLICT');
  assert.ok(conflictErr?.branch?.startsWith('conflict-'));
  const branchesAfterConflict = await tabB.branch('list');
  assert.equal(branchesAfterConflict[conflictErr.branch]?.state, 'ACTIVE');
  assert.equal(tabB.status().pending, 0, 'conflict batch must not re-queue indefinitely');
  await tabA.close();
  await tabB.close();

  const reopened = await createLocalStorageModel(scope);
  const view = new Map(await reopened.readAll());
  assert.equal(view.get('chat/roomA/messages/m1')?.text, 'hello A');
  assert.equal(view.get('chat/roomB/messages/m1')?.text, 'hello B');
  assert.equal(view.get('chat/roomA/messages/m2')?.text, 'from A', 'MAIN must keep committed tabA edit');
  assert.equal((await reopened.verify()).integrity, 'PASS');
  await reopened.close();
});

test('F02: corrupt memberVersions, sourceVersion, dirty base, and value manifest isolate broken docs while backing up healthy docs', async () => {
  const scope = 'f02-' + crypto.randomUUID();
  const tx = await openIndexTrans(scope);
  const mf = makeMockFolder(scope);
  await mf.mount(tx);
  const model = await mf.openModel();
  try {
    const docA = await model.documents.create('cluster/local/documents/a.txt', 'alpha');
    const docB = await model.documents.create('cluster/local/documents/b.txt', 'healthy-beta');
    const docC = await model.documents.create('cluster/local/documents/c.txt', 'gamma-source');
    const subC = await model.documents.createSub('cluster/local/documents/c.txt', docC.member, docC.head);
    const docD = await model.documents.create('cluster/local/documents/d.txt', 'delta-dirty');
    const winD = await model.documents.readWindow('cluster/local/documents/d.txt', docD.member);
    await model.documents.stageWindow('cluster/local/documents/d.txt', docD.member, docD.epoch, winD, 'dirty-edit');
    const docE = await model.documents.create('cluster/local/documents/e.txt', 'epsilon-bad-val');
    const infoE = await model.documents.info('cluster/local/documents/e.txt');
    const headValE = (await tx.get('memberVersions', infoE.members[0].head)).value;

    // Inject 4 distinct metadata/value corruptions via raw IDB.
    const raw = await new Promise((ok, no) => {
      const r = indexedDB.open('cluster-code.local.v1.' + encodeURIComponent(scope));
      r.onsuccess = () => ok(r.result);
      r.onerror = () => no(r.error);
    });
    await new Promise((ok, no) => {
      const t = raw.transaction(['memberVersions', 'values'], 'readwrite');
      t.objectStore('memberVersions').delete(docA.head);
      t.objectStore('memberVersions').delete(docC.head); // breaks both C main head and subC sourceVersion
      t.objectStore('memberVersions').delete(docD.head); // breaks dirty base for D
      t.objectStore('values').delete(headValE);          // breaks value manifest for E
      t.oncomplete = ok;
      t.onabort = () => no(t.error);
    });
    raw.close();

    const partial = await model.backup.create('FULL', {includeDirty: true});
    assert.equal(partial.status, 'PARTIAL');
    assert.ok(partial.corruptMeta.length >= 4);
    assert.ok(partial.affectedPaths.includes('cluster/local/documents/a.txt'));
    assert.ok(partial.affectedPaths.includes('cluster/local/documents/c.txt'));
    assert.ok(partial.affectedPaths.includes('cluster/local/documents/d.txt'));
    assert.ok(partial.affectedPaths.includes('cluster/local/documents/e.txt'));
    assert.equal(partial.affectedPaths.includes('cluster/local/documents/b.txt'), false);
    assert.equal((await model.backup.verify(partial.id)).integrity, 'PARTIAL');

    const extracted = await model.backup.extract(partial.id, 'cluster/local/documents/b.txt', 'cluster/local/documents/b-recovered.txt');
    assert.equal(extracted.bytes, 'healthy-beta'.length);
    assert.equal((await model.documents.readWindow('cluster/local/documents/b-recovered.txt')).text, 'healthy-beta');
    assert.ok(docB.head && subC.member);
  } finally {
    tx.close();
    await model.close();
  }
});

test('F03: FAILED backups count real physical bytes, cleanup removes FAILED/DELETING/superseded PARTIAL/orphan dirs, and reconciles expired WRITING', async () => {
  const scope = 'f03-' + crypto.randomUUID();
  const tx = await openIndexTrans(scope);
  const mf = makeMockFolder(scope);
  await mf.mount(tx);
  const model = await mf.openModel();
  try {
    await model.documents.create('cluster/local/documents/doc.txt', 'payload-for-disk-full-test-'.repeat(20));

    // Inject 3 failed backups writing partial data before DISK_FULL.
    for (let i = 0; i < 3; i++) {
      mf.setFail((_n, filename) => filename === 'manifest.json');
      await assert.rejects(model.backup.create('FULL'), /DISK_FULL/);
    }
    mf.setFail(null);

    const duringFailures = await model.backup.status();
    assert.equal(duringFailures.failed, 3);
    assert.ok(duringFailures.failedBytes > 0, 'failed physical bytes must be measured before cleanup');
    assert.equal(duringFailures.bytes, duringFailures.failedBytes);

    // Succeeding a VALID FULL auto-cleans the 3 FAILED directories safely.
    const validFull = await model.backup.create('FULL');
    assert.equal(validFull.status, 'VALID');
    const postValid = await model.backup.status();
    assert.equal(postValid.valid, 1);
    assert.equal(postValid.failed, 0);
    assert.equal(postValid.bytes, validFull.bytes);

    // Inject fresh FAILED, expired WRITING, interrupted DELETING, and an orphan dir.
    mf.setFail((_n, filename) => filename === 'manifest.json');
    await assert.rejects(model.backup.create('FULL'), /DISK_FULL/);
    mf.setFail(null);

    const orphanId = crypto.randomUUID();
    const fullGroup = await (await (await mf.root.getDirectoryHandle(mf.name)).getDirectoryHandle('backups', {create: true})).getDirectoryHandle('full', {create: true});
    const orphanDir = await fullGroup.getDirectoryHandle(orphanId, {create: true});
    orphanDir.files.set('manifest.json', new Blob(['{"orphan":true}']));

    const staleId = crypto.randomUUID();
    await tx.captureBackup({id: staleId, kind: 'FULL', mountId: mf.id, binding: mf.binding, time: Date.now() - 900_000});

    const deletingId = crypto.randomUUID();
    const delDir = await fullGroup.getDirectoryHandle(deletingId, {create: true});
    delDir.files.set('manifest.json', new Blob(['{"del":true}']));
    await tx.captureBackup({id: deletingId, kind: 'FULL', mountId: mf.id, binding: mf.binding, time: Date.now() - 10_000});
    await tx.failBackup(deletingId, 'INTERRUPTED', 12);
    await tx.beginBackupDelete(deletingId, {mountId: mf.id});

    const before = await model.backup.status();
    assert.equal(before.valid, 1);
    assert.equal(before.failed, 2, '1 DISK_FULL + 1 reconciled expired WRITING');
    assert.equal(before.deleting, 1);
    assert.equal(before.orphanDirs, 1);
    assert.ok(before.failedBytes >= 12, 'failed + deleting physical bytes must be measured');
    assert.equal(before.orphanBytes, 15);
    assert.equal(before.bytes, before.validBytes + before.partialBytes + before.failedBytes + before.orphanBytes);

    const preview = await model.backup.cleanup({preview: true});
    assert.equal(preview.failedTargets.length, 3);
    assert.equal(preview.orphanDirs.length, 1);
    assert.ok(preview.reclaimableBytes >= before.failedBytes + 15);

    const cleaned = await model.backup.cleanup();
    assert.equal(cleaned.removed.length, 3);
    assert.deepEqual(cleaned.orphanRemoved, [orphanId]);
    assert.equal(cleaned.failed.length, 0);

    const after = await model.backup.status();
    assert.equal(after.valid, 1);
    assert.equal(after.failed, 0);
    assert.equal(after.deleting, 0);
    assert.equal(after.orphanDirs, 0);
    assert.equal(after.bytes, validFull.bytes);
    assert.equal((await model.backup.verify(validFull.id)).integrity, 'PASS');
  } finally {
    tx.close();
    await model.close();
  }
});
