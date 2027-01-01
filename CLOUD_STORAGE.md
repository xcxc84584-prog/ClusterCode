# Cloud Storage and Three-Bit Sync (PR #44 — M0–M5)

Status: **Draft PR #44 (`feature/cloud-storage-sync-foundation`)** — M0–M5 foundation implemented; second-review remediation and renewed CI verification are in progress. Not approved for merge. **M6 (PR merge, live DB02 migration, live R2/Worker/Railway deployment) is strictly gated on explicit user authorization.**

## Implemented Architecture (UI–MODEL–DCMA)

- **Contracts (`contracts/public/storage-apis.mjs`, `iam-policy.mjs`, `ui-telemetry.mjs`, `diagnosis-policy.mjs`, `task-apis.mjs`)**:
  - Canonical three-bit LCS (`001`, `100`, `010`, `110`, `000`) plus `aggregateSyncState()` for composite manifests (no fourth bit, no ternary digit; any unknown/uncached child prevents `001`).
  - `createVirtualPathResolver()` mapping display paths (`virtual path/chat/<displayName>/...`) to stable internal IDs (`chat/<stableId>/...`) with deterministic `#<shortId>` collision disambiguation and `AMBIGUOUS_PATH` rejection. Renaming never moves blocks.
  - `validateManifest()` for unified domains (`chat`, `agent`, `file`, `draft`).
  - Tunable runtime parameters (`chatWindowSize`, `storageMaxDirectBytes`, `storageOutboxMaxRetries`, `storageOutboxBaseMs`, `storageReplayHorizonHours`, `storagePerPrincipalMaxActive`, `storageLruBatchMs`, `localCacheWarningMB`, plus existing storage/local fields) all registered under module `'storage'` in Admin Diagnosis and exposed safely via `iam.config.get`.
  - All storage contracts registered (`sAPI`/`mAPI` switching for read-safe endpoints, opt-in `storage.read`/`storage.write` delegated scopes for `user`/`member`/`admin`, never `visitor`/`blacklist`, rejecting empty `scopes: []`).
- **Additive DB02 Migration (`migrations/009-cloud-storage-v2.sql`)**:
  - Preserves `008-cloud-storage.sql`.
  - Adds `logical_bytes`, `current_bytes`, `history_bytes`, `physical_bytes`, and `generation` on `cc_storage_account`.
  - Adds `cc_storage_blob` (deduped refcount), `cc_storage_manifest`, `cc_storage_manifest_head`, `cc_storage_device`, `cc_storage_delete_plan`, `cc_storage_tombstone`, `cc_storage_direct_upload`, and `cc_storage_job`.
  - Updates `cc_storage_reserve`/`cc_storage_commit` and adds `cc_storage_manifest_publish`, `cc_storage_lru_touch`, `cc_storage_lru_reclaim` (manifests AND non-head historical blocks), `cc_storage_delete_commit` (durable tombstone FIRST with resurrection fencing while `state = 'pending_devices'`), `cc_storage_delete_ack`, `cc_storage_direct_authorize`/`finalize`, `cc_storage_prune_aborted`, and `cc_control_apply_reset` (resets `storage.objects`/`storage.metadata` while leaving `password.verify` untouched).
- **Backend (`modules/storage/service.mjs`, `providers/neon/storage-store.mjs`, `providers/cloudflare/storage.mjs`, `modules/net/gateway.mjs`, `modules/task/storage-jobs.mjs`, `backend/railway-worker.mjs`, `runtime/iam-runtime.mjs`, `modules/diagnosis/control.mjs`)**:
  - Per-principal bounded fairness (`storagePerPrincipalMaxActive`), batched LRU access-time touching (edge-safe via `waitUntil`, zero cross-request timers in Workers), safe LRU auto-reclaim or explicit pause (`LRU_DISABLED` / `NO_SAFE_LRU_CANDIDATES`).
  - Optional horizontal DB shard router `createShardedStorageStore(shards)`.
  - R2 adapter extended with `head`, bounded `list`, read-only `probe`, and optional `authorizeDirectUpload` signer (fails closed with `DIRECT_UPLOAD_UNCONFIGURED` when unset).
  - Full-system `storage.file.download`, `storage.file.uploadrecover`, `storage.file.delete` (two-step preview/confirm, resurrection fencing, shared blob refcount safety, honest `pending_devices` status, explicit `externalBackupsNotice`), `storage.delete.ack`, `storage.reconcile.orphans`, and durable job endpoints (`/api/storage/*`).
  - Standalone Railway worker entry (`backend/railway-worker.mjs`) using lease-protected `createStorageJobRunner` (no premature message broker).
  - Admin Diagnosis provider switching/disabling/probing for `storage.metadata`/`storage.objects` and `storage` module reset (`precise`, `partial`, `global`); `password.verify` remains strictly read-only observability with switch/disable-when->1 guard.
- **Client & UI (`client/data/index-trans.mjs`, `client/data/backup.mjs`, `client/model/*`, `ui/global-config.mjs`, `ui/room-store.mjs`, `ui/app.mjs`, `ui/account-data.mjs`, `ui/locale.mjs`, `ui/workspace.css`)**:
  - IndexedDB remains schema version `1` (5 object stores); secondary chronological indexes (`idx:msg:...`, `idx:file:...`) and durable outbox (`outbox:...`) live in `metadata` so `counts.objects` stays exact.
  - Chronological room window loading (`hydrateRoomWindow`), background cold-device cloud directory discovery (`syncDirectoryFromCloud`), scroll-up / button `"Load older messages"` with scroll-anchor preservation (zero jump), and honest scope labels (`loadedScopeNotice`, `selectLoaded`).
  - Full-room metadata-indexed `queryLibrary` / `queryFavorites` avoiding eager Blob decoding.
  - Exact single-message/attachment backup planning (`planBackupSelection` with `expansions` reasons), `permanentErase` (including `clearFull` on empty workspace and shared blob preservation), and `trimLocalCache` (only confirmed synced `001` entries, `cloudQuotaReleased: false`).
  - Durable outbox with bounded concurrency, exponential backoff + jitter, `PATH_ERASED` purge/ack, and `110` conflict branch preservation (never last-write-wins).
  - User Diagnosis CLI updated (`storage sync flush`, `storage outbox`, `storage lru [on|off|plan|reclaim]`, `storage download -Scope local|full`, `storage uploadrecover -Scope local|full`, `storage delete`, `storage jobs`).
  - Six-language localization (`zh-TW`, `en`, `fr`, `ja`, `es`, `hi`) passes `localizationIssues() === []`.

## Offline & Background Execution Matrix (R09)

| Capability | Q1 (Online-only?) | Q2 (Cloud exec & resume?) | Class | Status |
|---|---|---|---|---|
| Local editing & viewing cached rooms | F | F -> mitigated via local IDB | FT (local durable) | Cached read/write + local version tree |
| Block / manifest sync & outbox | F | T | FT | Durable IDB pending op + outbox retry/jitter |
| Uncached cold-device block/window fetch | F | T | FT | Explicit `OFFLINE_UNCACHED` when offline; resumes online |
| Google OAuth login / account usage | T | F | TF | Lightweight online-only flow |
| Bulk cloud delete / orphan reconcile / LRU sweep | F | T | FT | Tombstone + lease-protected `cc_storage_job` + Railway worker |
| External backup export/import (`.ccb`) | F | F | Intentional local | Browser-owned file picker; unencrypted local copy note |

## Verification & Synthetic Stress Notes

- `storage_stress_test.mjs` runs synthetic in-memory benchmarks for per-principal fairness, 300-message room chronological windowing (bounded to 30 attachment blob reads per initial window and 1 blob read for indexed library search; measured local run: `p50=3.49ms`, `p95=7.06ms`, `p99=7.06ms`), offline/reconnect outbox drains with injected network drops, and durable job `LEASE_LOST` recovery.
- These are **local synthetic harness measurements**, not live R2/Neon/Railway production capacity claims.
- Real PostgreSQL 16 verification executes migrations `001`–`009`, `tests/cloud-storage.sql`, `tests/cloud-storage-v2.sql`, `optimization_test.mjs`, and `diagnosis_identity_test.mjs`.
- Real Chromium Playwright verification executes `local_storage_browser_test.py` (including 45-message windowing + scroll anchor + indexed queries + exact backup/erase), `browser_test.py`, `diagnosis_browser_test.py`, `markdown_browser_test.py`, and `attachment_browser_test.py`.

## Gated on User Authorization (M6)

- Merging PR #44 into `main`.
- Applying `008-cloud-storage.sql` and `009-cloud-storage-v2.sql` to live DB02 via confirmed deployment workflow.
- Configuring live Cloudflare R2 bucket (`CLUSTER_R2_BUCKET` / `CLOUD_STORAGE`) and optional direct-upload signing credentials.
- Deploying standalone `backend/railway-worker.mjs` to Railway and running live fault-injection checks against real cloud providers.

## Second review remediation — draft, not production-ready

- Literal path selectors, delete-plan path and generation matching, device acknowledgment after local purge. Record-owned chunk paths are included in exact record selections. Erased paths remain fenced; a confirmed backup restore can republish into a completed tombstoned path with new revision IDs. General path recreation outside restore is not implemented.
- LRU does not reclaim blocks still referenced by committed manifests; historical manifest eviction requires explicit replica confirmation. Physical capacity is counted for exclusive blob material, and candidates are bounded. No automatic live-head eviction without proof.
- Portable cloud archive v2 contains complete selected retained block bytes, manifest material and checksums. Restores bind owner, archive digest, generation and expiry to a database plan, stage unique object keys and publish in one database transaction. Version IDs are remapped while ancestry, timestamps and payload hashes are retained. Limited to 4 MiB raw / 8 MiB JSON / 256 records per batch; original unoccupied paths only, no target relocation or historical overwrite. Large streaming archive/export and collision-aware merging remain follow-up work.
- Normal authenticated chat edits journal record pointers in the same IndexedDB transaction; record descriptor sync reuses Block Sync CAS, attachment transfers use immutable chunks, and a cold device restores agent metadata and chronological room windows. Existing local edits win locally on conflict; full conflict resolution UI, all-domain record integration and multi-device production end-to-end verification remain open.
- Railway uses the shared runtime, non-overlapping task ticks and readiness probes. Configure DATABASE_URL_2, R2_ENDPOINT (HTTPS S3 endpoint), R2_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY on Railway. No credentials were configured or deployment performed by this change.
- Direct uploads above 16 MiB fail closed until verified streaming checksums and immutable staging are supported; normal block chunk transfer remains available. No live provider signing configuration is implied.
- New regressions verify exact delete plan binding, archive byte restoration, generation/target mismatch, checksum validation, internal job access and cold-device chronological window restoration with a >1 MiB attachment. PostgreSQL migrations, browser workflows and actual provider fault-injection require CI/live verification before merge.

## File-Level Sync, Version Branches & Device Pointers (40PRD — Branch `feature/file-sync-device-pointer`)

Status: **Draft PR in preparation from `origin/main` (post-PR #51)** — evolves existing PR #44/#51 modules in-place with zero duplicate syncers. **Not merged and not deployed.** M6 (PR merge, live DB02 migration `010`, live R2/Worker/Railway deployment, real cloud A/B/C verification) remains strictly gated on explicit user authorization.

### PRD-01 Blank-Slate vs. Existing Module Review (Zero Duplicate Syncers)

| Layer | Ideal Blank-Slate Component | Existing Repo Module | Action | Rationale |
|---|---|---|---|---|
| Contracts & LCS/CRUD | Unified VP parser, 8-code LCS, 16-CRUD matrix, API contracts | [contracts/public/storage-apis.mjs](contracts/public/storage-apis.mjs) | Refactored | Accepts both `vp/` and `virtual path/` with optional `(t)` annotations; independent `existence`/`pending`/`tombstone`/`erasedFence` fields |
| Policy & Telemetry | Tunable pointer TTL & VP parallelism, event schemas | [contracts/public/iam-policy.mjs](contracts/public/iam-policy.mjs), [contracts/public/ui-telemetry.mjs](contracts/public/ui-telemetry.mjs), [ui/global-config.mjs](ui/global-config.mjs) | Refactored | Added `storagePointerPlanSeconds` (300, 60–1800) and `storageSyncMaxParallelVPs` (4, 1–32) plus pointer/branch/retention telemetry events |
| DB02 Persistence | Immutable file versions, branch heads, sparse Device Pointers, Account intents, retention purge | [migrations/010-file-sync-device-pointers.sql](migrations/010-file-sync-device-pointers.sql), [providers/neon/storage-store.mjs](providers/neon/storage-store.mjs) | Added (additive) / Refactored | Preserves `008`/`009` and PR #51 `cc_storage_purge_due`; adds `cc_storage_file_branch`, `cc_storage_device_pointer`, `cc_storage_account_pointer_intent`, `cc_storage_pointer_op` |
| Backend Service & Routing | File-scoped CAS, device/pointer APIs, bounded retention worker | [modules/storage/service.mjs](modules/storage/service.mjs), [modules/net/gateway.mjs](modules/net/gateway.mjs), [modules/task/storage-jobs.mjs](modules/task/storage-jobs.mjs) | Refactored | No second sync service; reuses existing fairness, sharding, gateway auth, and lease-protected job runner (`retention_purge`) |
| Diagnosis & RBAC | User/Agent/Admin storage pointer/device/branch inspection & control | [contracts/public/control-apis.mjs](contracts/public/control-apis.mjs), [modules/diagnosis/engine.mjs](modules/diagnosis/engine.mjs), [modules/diagnosis/control.mjs](modules/diagnosis/control.mjs), [runtime/iam-runtime.mjs](runtime/iam-runtime.mjs) | Refactored | 8 `diagnosis storage ...` commands; Admin requires explicit `accountId`; agents checked for `storage.read`/`storage.write`; `password.verify` stays read-only |
| Client IDB & Local Model | File-level DAG, sparse Device Pointer store, GC reachability | [client/data/index-trans.mjs](client/data/index-trans.mjs), [client/model/local-storage.mjs](client/model/local-storage.mjs) | Refactored | Keeps IDB schema v1 (5 stores); atomic `fileUpdates`/`eraseFileMeta`; global `branch('select')` rejects with `FILE_SCOPE_REQUIRED` |
| Sync Engine | 8-code LCS convergence, conflict branch dedup, bounded parallel VP flush | [client/model/cloud-storage.mjs](client/model/cloud-storage.mjs), [client/model/block-sync.mjs](client/model/block-sync.mjs), [client/model/record-sync.mjs](client/model/record-sync.mjs) | Refactored | Evolved in-place; zero-GET revisit on `001`; 100× conflict replay dedup by full 64-hex `revisionId`; per-VP serialized / cross-VP bounded parallel |
| CLI | Unified Section 5.1 commands with `-Device` default | [client/model/version-cli.mjs](client/model/version-cli.mjs) | Refactored | Accepts `vp/` and `virtual path/` with `(t)`; `-Account` requires preview + `-Confirm` |

### Core Semantics (PRD-02..37 & PR #52 P0/P1 Remediation)

- **Dual VP Normalization**: `parseVirtualPath` and `canonicalVirtualPath` accept both `vp/...` and `virtual path/...` prefixes plus optional `(t)` version timestamp annotations (`unix`, `t<N>`, ISO-8601).
- **8-Code LCS, Real CRUD Matrix & Automatic Branching (P0-01, P1-02)**: `evaluateFileLcs`, `convergeLcsState`, `validateCrudPrecondition`, and `evaluateCrudMatrix` are wired directly into `record-sync.mjs`. Concurrent identical writes (`W/W`) and duplicate tombstones (`D/D`) converge via `111 -> 001` with zero extra branches and without resetting `deleted_at`. Divergent concurrent writes (`W/W`, `W/D`, `D/W`) preserve the remote head (`cloud-<rev>`) and auto-fork the local edit onto a deterministic secondary cloud branch (`branch-<devTag>-<blockHash12>`), settling DAG, Device Pointer, and conditional outbox ACK atomically so both devices converge to `001`.
- **Global Version Chain Integrity (P0-02)**: `selectFileBranch`, `mergeFileBranch`, and `restoreFileRevision` append proper global version nodes via `appendGlobalChange` so `verify()`, backups (`download`/`uploadrecover`), and history traversal always stay `PASS`.
- **Authoritative Pointer Generations & Atomic ACK (P0-03)**: Client Device Pointers separate monotonic `localSeq` from server-authoritative `cloudGeneration` (`pointer_seq`) and `accountIntentGeneration`, so offline local edits never cause valid Account pointer ops to look stale. Crash-before-ACK replays are idempotent.
- **Device Token Binding, Strict Confirm & Server-Authoritative ACK (P0-04, P1-01)**: `cc_storage_device` binds per-device `token_hash` (minted on registration, delivered via `X-CC-Device-Token` / `__Host-cc_device`). Unregistered devices fail with `DEVICE_UNREGISTERED` (403); missing/mismatched tokens fail with `DEVICE_UNAUTHORIZED` (403; admin explicitly bypasses token check on read/plan). `cc_storage_pointer_commit` re-verifies actor, scope, opKind, path, deviceId, branchId, revision, idempotency metadata, and branch head/latest drift. `cc_storage_pointer_ack` rejects mismatched client `branchId`/`revision` (`INVALID_REQUEST` / `ACK_TARGET_MISMATCH`) and always persists server-authoritative targets. Cloud `find()` never falls back from a missing/archived secondary branch to `main`.
- **GC Pagination & Branch-Aware Retention Purge (P0-05, P0-06, P0-07, P1-05)**: Local GC (`planCheckpoint` / `permanentErase`) paginates `fileDagList` and `devicePointerList` via cursor without the 2,000-entry cap. Migration `010` idempotently backfills pre-existing `cc_storage_head` rows into `cc_storage_file_branch`, and `cc_storage_restore_archive` populates `'main'` branch rows. Both `cc_storage_purge_expired_deleted` and scheduled `cc_storage_purge_due` inspect all active secondary branches (plus child `chat/<room>/` branches for `agents/<room>`) and apply `GROUP BY ... HAVING` **before** `LIMIT`, preventing live side-branch loss and alphabetical starvation.
- **Per-VP Error Isolation & Unified CLI (P1-03, P1-04)**: Per-VP retryable faults (`TIMEOUT`, `OUTCOME_UNKNOWN`, `OPERATION_PENDING`, `OPERATION_EXPIRED`, `STORAGE_UNAVAILABLE`, `SERVICE_UNAVAILABLE`) pause only the failing VP queue so sibling VPs finish in the same flush; only global faults (`BACKPRESSURE`, `QUOTA_EXCEEDED`, `DEVICE_REVOKED`, `CAPABILITY_UNAVAILABLE`) stop the batch. `version-cli.mjs` unifies cloud+local state for `version branch archive|recover`, cloud-first `version branch select -Device`, and `version pointer reset -Device`.

### Section 5.1 CLI & Server Diagnosis Reference

- Local/User CLI (`version-cli.mjs`, defaults to `-Device` when scope flag omitted):
  - `version branch list [<vp>] [-Archived]`
  - `version branch select <vp> <branchId> [-Device|-Account] [-Plan <id>] [-Revision <hash>] [-Confirm]`
  - `version branch archive|recover|merge [<vp>] <branchId> [-Confirm]`
  - `version pointer <vp> [-Device|-Account]`
  - `version pointer reset <vp> [-Device|-Account] [-Plan <id>] [-Confirm]`
  - `version pointer status|cancel <opId>`
  - `storage device list|revoke <deviceId> [-Confirm]`
- Server Diagnosis CLI (`diagnosis storage ...`):
  - `diagnosis storage branch list`, `pointer get|select|reset|status|cancel`, `device list|revoke` (agents require `storage.read`/`storage.write`; admins must pass explicit `accountId`).
- New tunable runtime parameters (module `'storage'`): `storagePointerPlanSeconds` (default `300`, range `60–1800`) and `storageSyncMaxParallelVPs` (default `4`, range `1–32`).

### Local Synthetic Verification & Stress Metrics (Not Production Claims)

- **`storage_stress_test.mjs` — T37 (local in-memory harness driving real `createRecordSync`, `24` independent VPs, `storageSyncMaxParallelVPs=4`, injected `vp-0` conflict auto-fork + `vp-1` `TIMEOUT` isolation)**:
  - Observed `peakParallel=4`, concurrent gateway `/api/storage/usage` latency `iamMs=1.2ms`, `p50=16.52ms`, `p95=28.16ms`, `p99=56.34ms`, `throughput=88.5ops/s`, `peakRss=56.2MB`.
  - `300`-message chronological windowing: `p50=2.95ms`, `p95=8.04ms`, `p99=8.04ms`.
  - Explicitly **local synthetic harness measurements** on Node.js v22, not live Neon/R2/Railway production capacity claims.
- **Test Suites Added/Extended**:
  - [tests/cloud-storage-v3-pointers.sql](tests/cloud-storage-v3-pointers.sql) (PostgreSQL 16 integration for migration `010`, P0-07 backfill & `restore_archive`, P0-04 device token & confirm/ACK contract, P0-05/P1-05 branch-aware purge before `LIMIT`, P1-01 strict branch lookup, T33 LRU reachability, T34 24h retention purge).
  - [file_sync_pointer_test.mjs](file_sync_pointer_test.mjs) (11 suites covering T01–T36/T39, real A/B/C auto-fork, W/W & D/D dedup, W/D & D/W conflicts, offline-5 Account switch, crash-before-ACK idempotency, P0-02 chain integrity & backup roundtrip, P0-04/P1-01 auth & strict branch lookup, P0-06 >2,100 DAG/pointer GC pagination, P1-03 CLI parity, P1-04 per-VP `TIMEOUT` isolation).
  - [local_storage_browser_test.py](local_storage_browser_test.py) (3-profile isolated Chromium A/B/C E2E driving **100% real normal-user APIs** with zero manual `X-CC-Branch` or `setFilePointer` calls: auto-fork on `m1`, `111->001` dedup on `m3`, cold C `pullRecord` + sparse `m2` + revisit `GET=0`, 5 offline edits on A + rejected mismatched confirm + valid Account confirm preserving edit #5 in `local-*` with empty outbox and `verify().integrity === 'PASS'`).

### Gated on Explicit User Authorization (M6 / Live Cloud)

- Merging Draft PR #52 into `main`.
- Applying `migrations/010-file-sync-device-pointers.sql` to live DB02.
- Live Cloudflare R2 / Worker / Railway deployment and live cloud multi-device A/B/C fault-injection verification.


## PR #52 follow-up: Storage & Backup (PRD 41–65)

This is an **incremental draft**, not the complete 65PRD acceptance. No deployment
or production mutation is authorized by this commit.

- Account Access > Storage & Backup is a collapsed details card. Automatic cloud
  sync reuses the existing cleanup switch class. Force sync is below it; Folder
  mount is last. Six locales; no extra workspace loading bar.
- An account-scoped IndexedDB preference keeps the device cloud switch and
  structured-clone Folder handle. A same-account BroadcastChannel propagates
  settings across tabs. Turning off automatic cloud sync stops its coordinator
  but keeps the durable record outbox. Folder remains independent.
- The selected Folder contains a dedicated ClusterCode-storage directory,
  an owner and storage ID marker, per-VP revision manifests, content-addressed
  values and binary blobs. Restore validates the account and remembered storage
  ID. A lost grant prompts once per model lifetime; the browser picker or
  requestPermission requires an actual user gesture. Unmount never deletes
  data. Moving the Folder to a different account is rejected by the app.
- Folder metadata is compared per VP; no whole-chat branching. A cold device
  imports the directory, then the requested room only. IndexedDB wins conflicts;
  Folder revisions retain a separate folder-branch namespace and do not set
  cloud revision IDs. Restore through the existing local merge operation;
  Account selection of a Folder-local branch is not supported.
- Folder files are user-owned plaintext filesystem data, like exported backups.
  The account marker is an application-level check, **not cryptographic access
  protection against someone with OS access**. Account-bound portable encryption
  and key recovery require a separately reviewed key-management design.
- Confirmed local permanent erasures store durable exact/prefix fences and
  remove corresponding mounted Folder manifests; the Folder garbage collection
  sweep retains shared blobs and resumes after interruption. An offline or
  detached external copy is outside the system's control.
- The read-only Force Sync comparison checks IndexedDB and cloud index generations.
  An unloaded remote VP is neither a local deletion nor eligible for deletion.
  Migration 011 adds an account/device-bound force plan, immutable invisible
  reservations, object verification, atomic head publication and side-branch
  invalidation, account pointer intents, and a durable bulk-delete checkpoint.
  Equal canonical hashes skip record transfer; changed records stage attachment
  chunks before descriptors. Confirmation is explicit and checks both local
  generation and server generation/pointer sequence. Unloaded remote main
  records remain untouched; unloaded side branches and referenced side blocks
  block the operation rather than destroy unverified data. Abort expires staged
  reservations; commit replay returns the original outcome. Physical cleanup
  is asynchronous and uses replay tombstones until the job and retention
  horizon finish. Independent VPs stage using the existing parallelism and
  per-account admission limits. The current transaction is bounded to the Diagnosis-managed
  `storageForceMaxFiles` (1024 default, 1–4096 adjustable) and bounded request size; larger accounts
  fail closed rather than silently partially prune. Immutable chunk histories
  that cannot be proved exclusively owned by a removed branch are retained.
  Existing Folder copies and local conflict history are not deleted.
- Diagnosis (current device): `storage backup status` reports the cloud preference,
  Folder memory and permission status without leaking a handle, token or filename.
  User-level browser capability only; admin CLI cannot grant OS permissions.
  Folder sync is registered in the local API and telemetry catalogs.
- Automated proof: portable binary values, mismatched account/ID rejection,
  folder GC, device-local conflict and deduplication, permission prompt,
  cold-directory/room-on-demand, cloud pause journal durability, and read-only
  force comparison are covered in file_sync_pointer_test.mjs. The browser suite
  includes card order and shared switch geometry assertions. Real OS picker
  grant persistence and rendering remain browser acceptance gates, not implied
  by the in-memory test double.

R01–R15 review: reuses IDB, canonical value encoding and per-file conflict
preservation, uses no network for Folder sync, serializes Folder work with Web
Locks when supported and does not queue whole-file payloads in memory. Full
Folder large-volume benchmark, account-bound encryption, PostgreSQL 011 CI,
large-account streaming force plans, and real multi-device/OS permission
verification remain acceptance gates. No live migration or deployment is authorized.
