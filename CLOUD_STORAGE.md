# Cloud Storage and Three-Bit Sync (PR #44 — M0–M5)

Status: **Draft PR #44 (`feature/cloud-storage-sync-foundation`)** — implementation complete through M5 (code, tests, SQL migration 009, stress/fault-injection harness, real PostgreSQL 16 + Chromium verification). **M6 (PR merge, live DB02 migration, live R2/Worker/Railway deployment) is strictly gated on explicit user authorization.**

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
