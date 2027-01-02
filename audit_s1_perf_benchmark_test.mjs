import 'fake-indexeddb/auto';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import {manifestFromPieces, spliceBlockTree, treeKey, dehydrateBlockTree, readBlockTreeNodes} from './client/data/block-tree.mjs';
import {measureDelta, measureDeltaBruteForce} from './client/data/delta-meter.mjs';
import {openIndexTrans} from './client/data/index-trans.mjs';
import {createLocalStorageModel} from './client/model/local-storage.mjs';
import {createChatStorage} from './client/model/chat-storage.mjs';
import {createLocalFiles} from './client/model/local-files.mjs';
import {sha256} from './client/data/stream.mjs';

async function makeHead(text, seed) {
  const bytes = new TextEncoder().encode(text);
  const hash = await sha256(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  const key = crypto.randomUUID();
  const base = {schemaVersion: 2, key, hash, valid: true, dirty: false, resume: '', parserIndex: 0, extension: null, length: bytes.byteLength};
  const headHash = await sha256(JSON.stringify([base.schemaVersion, base.key, base.hash, base.valid, base.dirty, base.resume, base.parserIndex, base.extension, base.length]));
  return {head: {...base, headHash}, data: new Blob([bytes], {type: 'text/plain'}), seed};
}

function makeMockFolder(scope, {delayMs = 0} = {}) {
  const id = crypto.randomUUID(), binding = crypto.randomUUID(), name = 'ClusterCode-' + id;
  let permission = 'granted', writeCount = 0;
  function dir(label) {
    const dirs = new Map(), files = new Map();
    return {
      kind: 'directory', name: label, dirs, files,
      queryPermission: async () => permission,
      isSameEntry: async other => other === root,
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
          getFile: async () => {
            if (delayMs) await new Promise(r => setTimeout(r, delayMs));
            return files.get(n);
          },
          createWritable: async () => {
            let bytes = new Blob([]);
            return {
              write: async data => {
                writeCount++;
                if (delayMs) await new Promise(r => setTimeout(r, delayMs));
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
      async *entries() {
        for (const [k, d] of dirs.entries()) yield [k, d];
        for (const [k, f] of files.entries()) yield [k, {kind: 'file', name: k, getFile: async () => f}];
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
    get writes() { return writeCount; },
    async init() {
      const app = await root.getDirectoryHandle(name, {create: true});
      app.files.set('mount.json', new Blob([JSON.stringify({schemaVersion: 1, id, owner: scope})]));
      return app;
    },
    async mount(tx, extra = {}) {
      await this.init();
      await tx.setMount(null, {id, binding, owner: scope, directory: name, ...extra});
    },
    wrapTx(db) {
      return {
        ...db,
        getMount: async () => {
          const value = await db.getMount();
          if (!value) return null;
          return {...value, handle: value.id === id ? root : value.handle};
        }
      };
    }
  };
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

function countTx(fn) {
  const orig = IDBDatabase.prototype.transaction;
  let total = 0;
  const storesUsed = [];
  IDBDatabase.prototype.transaction = function(names, mode, options) {
    total++;
    storesUsed.push({names: Array.isArray(names) ? [...names] : [names], mode: mode ?? 'readonly'});
    return orig.call(this, names, mode, options);
  };
  return Promise.resolve().then(fn).then(
    result => ({result, total, storesUsed}),
    err => { throw err; }
  ).finally(() => { IDBDatabase.prototype.transaction = orig; });
}

test('F06 fuzz: measureDelta matches measureDeltaBruteForce across 100 random splices', async () => {
  const baseRows = [];
  for (let i = 0; i < 64; i++) {
    const p = await makeHead(`chunk-${String(i).padStart(3, '0')}-abcdefgh\n`, i);
    baseRows.push({head: p.head, offset: 0, length: p.head.length});
  }
  let manifest = await manifestFromPieces('text/plain', baseRows);
  let state = 1234567;
  const rand = () => { state = (state * 1103515245 + 12345) & 0x7fffffff; return state / 0x80000000; };
  for (let i = 0; i < 100; i++) {
    const start = Math.floor(rand() * manifest.size);
    const maxLen = Math.min(40, manifest.size - start);
    const end = start + Math.floor(rand() * (maxLen + 1));
    const ins = rand() < 0.25 ? new Blob([], {type: 'text/plain'}) : new Blob([`x${i}`], {type: 'text/plain'});
    const spliced = await spliceBlockTree(manifest, start, end, ins);
    const fast = measureDelta(manifest, spliced.manifest);
    const brute = measureDeltaBruteForce(manifest, spliced.manifest);
    assert.equal(fast.forward, brute.forward, `splice #${i} forward mismatch`);
    assert.equal(fast.reverse, brute.reverse, `splice #${i} reverse mismatch`);
    assert.ok(fast.tree >= brute.tree, `splice #${i} tree delta should not undercount`);
    assert.ok(fast.head >= brute.head, `splice #${i} head delta should not undercount`);
    manifest = spliced.manifest;
  }
});

test('F06 synthetic benchmark: 100 / 1000 / 10000 piece trees with treeNodes dehydration and O(log N) delta', async () => {
  console.log('\n[SYNTHETIC BENCHMARK — fake-indexeddb + Node.js, NOT Android/Neon/Cloudflare]');
  const results = [];
  for (const pieceCount of [100, 1000, 10000]) {
    const scope = `s1-bench-${pieceCount}-${crypto.randomUUID()}`;
    const rows = [];
    const blockMap = new Map();
    for (let i = 0; i < pieceCount; i++) {
      const p = await makeHead(`P${String(i).padStart(5, '0')}::12345678\n`, i);
      rows.push({head: p.head, offset: 0, length: p.head.length});
      blockMap.set(p.head.key, p.data);
    }
    const manifest = await manifestFromPieces('text/plain', rows);
    const key1 = await treeKey(manifest);
    const tx = await openIndexTrans(scope);
    const {meta} = await tx.state({metadataOnly: true});
    await tx.apply(meta.generation, {
      meta: {...meta},
      trees: [{key: key1, manifest, blocks: [...blockMap.entries()]}]
    });

    // Measure 5 single-byte splices + O(log N) measureDelta
    const deltaTimes = [];
    let spliceMs = 0;
    let newNodeCount = 0;
    let stubBytes = 0;
    let latestKey = key1;
    let latestManifest = manifest;
    const txCountRes = await countTx(async () => {
      const mid = Math.floor(latestManifest.size / 2);
      const t0 = performance.now();
      const s = await spliceBlockTree(latestManifest, mid, mid + 1, new Blob(['Z'], {type: 'text/plain'}));
      spliceMs = performance.now() - t0;
      for (let k = 0; k < 5; k++) {
        const d0 = performance.now();
        measureDelta(latestManifest, s.manifest);
        deltaTimes.push(performance.now() - d0);
      }
      const key2 = await treeKey(s.manifest);
      const st = await tx.state({metadataOnly: true});
      const existingNodes = new Set(await tx.keys('treeNodes'));
      await tx.apply(st.meta.generation, {
        meta: {...st.meta},
        trees: [{key: key2, manifest: s.manifest, blocks: s.blocks}]
      });
      const afterNodes = await tx.keys('treeNodes');
      newNodeCount = afterNodes.filter(h => !existingNodes.has(h)).length;
      const storedStub = await new Promise((resolve, reject) => {
        const open = indexedDB.open('cluster-code.local.v1.' + encodeURIComponent(scope), 5);
        open.onsuccess = () => {
          const db = open.result;
          const t = db.transaction(['blobs'], 'readonly');
          const r = t.objectStore('blobs').get(key2);
          r.onsuccess = () => { db.close(); resolve(r.result); };
          r.onerror = () => { db.close(); reject(r.error); };
        };
        open.onerror = () => reject(open.error);
      });
      stubBytes = new TextEncoder().encode(JSON.stringify(storedStub)).byteLength;
      latestKey = key2;
      latestManifest = s.manifest;
    });
    tx.close();

    // Fresh reopen lazy range read without hydrating the full tree
    const tx2 = await openIndexTrans(scope);
    const r0 = performance.now();
    const slice = await tx2.readBlobRange(latestKey, {start: Math.floor(latestManifest.size / 2), end: Math.floor(latestManifest.size / 2) + 1});
    const rangeReadMs = performance.now() - r0;
    assert.equal(await slice.text(), 'Z');
    tx2.close();

    const row = {
      pieces: pieceCount,
      spliceMs: Number(spliceMs.toFixed(2)),
      deltaP50Ms: Number(percentile(deltaTimes, 0.5).toFixed(3)),
      deltaP95Ms: Number(percentile(deltaTimes, 0.95).toFixed(3)),
      persistedNewNodes: newNodeCount,
      stubBytes,
      lazyRangeReadMs: Number(rangeReadMs.toFixed(2)),
      idbTxCount: txCountRes.total
    };
    results.push(row);
    console.log(JSON.stringify(row));
    assert.ok(stubBytes < 300, `stub must stay compact (<300B), got ${stubBytes}`);
    if (pieceCount === 10000) {
      assert.ok(newNodeCount <= 120, `10k-piece splice should write O(log N) nodes (<=120), got ${newNodeCount}`);
      assert.ok(row.deltaP95Ms < 15, `10k-piece delta p95 should stay well under 15ms, got ${row.deltaP95Ms}ms`);
    }
  }
  assert.equal(results.length, 3);
});

test('F05: scopedCAS allows concurrent independent doc/room writes and narrows store locks', async () => {
  const scope = 's1-f05-' + crypto.randomUUID();
  const tx = await openIndexTrans(scope);
  const filesA = createLocalFiles(tx, {session: 'session-A'});
  const filesB = createLocalFiles(tx, {session: 'session-B'});
  const pathA = 'cluster/local/documents/a.txt';
  const pathB = 'cluster/local/documents/b.txt';
  const docA = await filesA.create(pathA, 'hello doc A');
  const docB = await filesB.create(pathB, 'hello doc B');
  const wA = await filesA.readWindow(pathA, docA.member, {start: 0, limit: 100});
  const wB = await filesB.readWindow(pathB, docB.member, {start: 0, limit: 100});

  const txSpy = await countTx(async () => {
    const [, draftB] = await Promise.all([
      filesA.stageWindow(pathA, docA.member, docA.epoch, wA, 'hello doc A edited'),
      filesB.stageWindow(pathB, docB.member, docB.epoch, wB, 'hello doc B edited')
    ]);
    assert.ok(draftB.revision);
  });
  const workWriteTx = txSpy.storesUsed.find(x => x.mode === 'readwrite' && x.names.includes('memberWork'));
  assert.ok(workWriteTx, 'expected readwrite memberWork tx');
  assert.ok(!workWriteTx.names.includes('versions'), 'work-only write must not lock versions store');
  assert.ok(!workWriteTx.names.includes('backups'), 'work-only write must not lock backups store');
  tx.close();
});

test('F07: residentAt index cursor evicts 320 blocks without per-block blockMeta.getAll scans', async () => {
  const scope = 's1-f07-' + crypto.randomUUID();
  const folder = makeMockFolder(scope);
  const rawDb = await openIndexTrans(scope);
  const tx = folder.wrapTx(rawDb);
  await folder.mount(tx);
  const model = await createLocalStorageModel(scope, {openTrans: async () => tx});

  // Persist 320 distinct data blobs (via objects referencing blobs)
  for (let i = 0; i < 320; i++) {
    model.stage(`k/${i}`, new Blob([`block-${String(i).padStart(4, '0')}-payload-data`], {type: 'text/plain'}));
  }
  await model.flush();

  const origGetAll = IDBObjectStore.prototype.getAll;
  let blockMetaGetAllCalls = 0;
  IDBObjectStore.prototype.getAll = function(...args) {
    if (this.name === 'blockMeta') blockMetaGetAllCalls++;
    return origGetAll.apply(this, args);
  };
  try {
    const evicted = await tx.evict(1500);
    assert.ok(evicted.moved.length >= 20, `expected multiple evicted blocks, got ${evicted.moved.length}`);
    assert.equal(blockMetaGetAllCalls, 0, `evict() must use residentAt cursor, got ${blockMetaGetAllCalls} blockMeta.getAll calls`);
  } finally {
    IDBObjectStore.prototype.getAll = origGetAll;
  }
  await model.close();
});

test('F08: indexed findBackupsForBlock recovery and historical Fold read via sources without remount', async () => {
  const scope = 's1-f08-' + crypto.randomUUID();
  const folderA = makeMockFolder(scope);
  const folderB = makeMockFolder(scope);
  const rawDb = await openIndexTrans(scope);
  const tx = folderA.wrapTx(rawDb);
  await folderA.mount(tx);
  await folderB.init();
  const model = await createLocalStorageModel(scope, {
    openTrans: async () => ({
      ...rawDb,
      getMount: async () => {
        const m = await rawDb.getMount();
        if (!m) return null;
        return {
          ...m,
          handle: m.id === folderA.id ? folderA.root : folderB.root,
          sources: (m.sources ?? []).map(s => ({...s, handle: s.id === folderA.id ? folderA.root : folderB.root}))
        };
      }
    })
  });
  try {
    model.stage('notes/1', new Blob(['recoverable-historical-content-12345'], {type: 'text/plain'}));
    await model.flush();
    const full = await model.backup.create('FULL');
    assert.equal(full.status, 'VALID');
    assert.ok(Array.isArray(full.localBlockKeys) && full.localBlockKeys.length >= 1);

    const targetKey = full.localBlockKeys[0];
    const indexedMatches = await rawDb.findBackupsForBlock(targetKey);
    assert.equal(indexedMatches.length, 1);
    assert.equal(indexedMatches[0].id, full.id);

    // Rebind active mount to Folder B keeping Folder A in sources (handles injected by wrapper)
    const cur = await rawDb.getMount();
    await rawDb.setMount(cur.id, {
      id: folderB.id, binding: folderB.binding, owner: scope, directory: folderB.name,
      sources: [{id: folderA.id, directory: folderA.name, direct: false}]
    });
    const verifiedHistorical = await model.backup.verify(full.id);
    assert.equal(verifiedHistorical.integrity, 'PASS');
  } finally {
    await model.close();
  }
});

test('F09: hydrateRoomWindow reads 0 blobs for 200-message room with attachments and loads 1 blob on demand', async () => {
  const scope = 's1-f09-' + crypto.randomUUID();
  const chat = await createChatStorage(scope);
  const roomId = 'room-lazy-200';
  chat.agent(roomId, {id: roomId, name: 'Lazy Room', parent: null, workMode: false});
  for (let i = 0; i < 200; i++) {
    const file = new File([`attachment-bytes-${i}-${'x'.repeat(256)}`], `note-${i}.txt`, {type: 'text/plain'});
    chat.room(roomId, `m-${i}`, {id: `m-${i}`, role: 'user', text: `msg ${i}`, persistOrder: i, files: [{id: `f-${i}`, name: `note-${i}.txt`, file}]});
  }
  await chat.flush();
  await chat.close();

  const chat2 = await createChatStorage(scope);
  const origGet = IDBObjectStore.prototype.get;
  let blobReads = 0;
  IDBObjectStore.prototype.get = function(key) {
    if (this.name === 'blobs') blobReads++;
    return origGet.call(this, key);
  };
  let win1, win2;
  try {
    win1 = await chat2.hydrateRoomWindow(roomId, {limit: 50, lazyBlobs: true});
    assert.equal(blobReads, 0, `initial lazy window must read 0 blobs, got ${blobReads}`);
    const page1 = win1.messages.get(roomId);
    assert.equal(page1.length, 50);
    assert.equal(page1[0].persistOrder, 150);
    assert.equal(page1[49].persistOrder, 199);
    assert.equal(win1.hasMore, true);
    assert.equal(win1.oldestCursor, 150);
    assert.equal(win1.totalMessages, 200);
    assert.equal(page1[49].files[0].file, null);
    assert.ok(page1[49].files[0].lazyBlobKey);

    win2 = await chat2.hydrateRoomWindow(roomId, {limit: 50, before: win1.oldestCursor, lazyBlobs: true});
    assert.equal(blobReads, 0, `second lazy window must still read 0 blobs, got ${blobReads}`);
    const page2 = win2.messages.get(roomId);
    assert.equal(page2.length, 50);
    assert.equal(page2[0].persistOrder, 100);
    assert.equal(page2[49].persistOrder, 149);

    const singleFileRef = page1[49].files[0];
    const loadedBlob = await chat2.loadAttachmentBlob(singleFileRef);
    assert.ok(loadedBlob instanceof Blob);
    assert.ok(blobReads >= 1 && blobReads <= 2, `on-demand load must fetch only requested blob, got ${blobReads}`);
    const text = await loadedBlob.text();
    assert.ok(text.startsWith('attachment-bytes-199-'));
  } finally {
    IDBObjectStore.prototype.get = origGet;
    await chat2.close();
  }
});

test('F21: 20MB synthetic backup compares concurrency 1 / 2 / 4 and passes verify()', async () => {
  const scope = 's1-f21-' + crypto.randomUUID();
  const rawDb = await openIndexTrans(scope);
  const folder = makeMockFolder(scope, {delayMs: 2});
  const tx = folder.wrapTx(rawDb);
  await folder.mount(tx);
  let concurrency = 1;
  const model = await createLocalStorageModel(scope, {
    policy: () => ({localFlushMs: 10, localSnapshotEvery: 32, localStorageWarningPercent: 80, localBackupConcurrency: concurrency}),
    openTrans: async () => tx
  });
  // Write 20 x 1MB pseudo-random blocks (20 MB total)
  const payload = new Uint8Array(1_000_000);
  for (let i = 0; i < payload.length; i += 4096) payload[i] = i & 0xff;
  for (let i = 0; i < 20; i++) {
    const copy = new Uint8Array(payload);
    copy[0] = i;
    model.stage(`big/${i}`, new Blob([copy], {type: 'application/octet-stream'}));
  }
  await model.flush();

  const timings = {};
  for (const c of [1, 2, 4]) {
    concurrency = c;
    const t0 = performance.now();
    const res = await model.backup.create('FULL');
    timings[c] = Number((performance.now() - t0).toFixed(1));
    assert.equal(res.status, 'VALID');
    const v = await model.backup.verify(res.id);
    assert.equal(v.integrity, 'PASS');
  }
  console.log('[SYNTHETIC F21 20MB BACKUP CONCURRENCY (ms, 2ms/op mock delay)]:', JSON.stringify(timings));
  await model.close();
});
