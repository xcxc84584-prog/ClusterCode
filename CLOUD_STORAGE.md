# Cloud storage — staged implementation A (PR)

This PR extends the existing storage and API layers. It is intentionally **not** a complete synchronized workspace release. No live database or R2 bucket is provisioned by this change.

## Active capabilities
- Authenticated same-origin endpoints `GET /api/storage/usage`, `POST /api/storage/index`, `POST /api/storage/head`, `POST /api/storage/lru`, `GET/POST /api/storage/block`.
- Cookie-authenticated identity; no caller-supplied owner ID. Principal-scoped virtual paths, immutable per-path block revisions, expected-head CAS and idempotent operation IDs. Per-account transaction reserves quota before bounded R2 write and converts reserved bytes to committed bytes only after verified publication. Existing history counts toward quota.
- Registered users 5 decimal GB, level-one members 10 decimal GB, visitors 0; higher levels unconfigured. Registered identities with reduced quotas can still read their previously committed data. Quota fields are in the existing runtime policy and reset registry; SQL reads authoritative values, not stale policy cache. Persisted LRU preference does **not** authorize automatic cloud removal in this phase.
- Binary blocks <=1 MiB through a bounded Worker ingress route; no Base64; client verifies SHA-256. This is a primitive for future file manifest/multipart/direct-to-R2 authorization, not a full large-file transport. Stale reservations are fenced before deletion; expired IDs are retained as compact tombstones to prevent replay. A lost commit response never authorizes deletion of committed data.
- Browser cursor-based local record paging and generation checks; `storage page "virtual path/chat/" [cursor]` is a metadata-only local Diagnosis command. The existing active-room hydration is not yet switched to chronological message paging.
- Account usage page reads authoritative quota/usage only on the usage tab; unsupported deployment or higher membership quota remains unknown, not a fabricated zero. Token data untouched. Three-code derivation distinguishes unknown/uncached local state from a real local edit; durable per-device baselines not yet implemented.

## API and deployment
Storage API owner registered to existing Storage Fabric port. The port has a default four concurrent calls per Worker instance; policy can be adjusted, distinct ingress rate limiting uses an infrastructure-level 240 POST/min per IP. These are initial limits, not throughput measurements. Logs go through Fabric/provider observation. No active mAPI identity switches for cloud block operations until authenticated extension delegation semantics are implemented.
Apply additive migration 008 to DB02 via the existing confirmed deployment workflow. Configure the existing private R2 bucket name in repository variable `CLUSTER_R2_BUCKET` to emit the `CLOUD_STORAGE` binding when deploying. No bucket is guessed or automatically created. Without it storage endpoints fail closed. Local history remains untouched. Railway is not needed for this bounded primitive; persistent worker jobs, actual Railway deployment, and independently authorized direct transfers are a later required stage.
No secrets/passwords are made writable.

## Explicitly pending before release
- File/room version domains, stable Virtual Path name-to-ID resolution, full file manifest, chunk reuse/deduplication and on-demand historical message windows; never infer deletion from missing cache.
- Persistent sync baselines, conflict merge, durable outbox, and cold-start offline policy.
- Full-scope download/delete/uploadrecover: contracts declared **without handlers**; no destructive fallback to local tombstoning. Backup format, version-chain projection, batch plans, cross-device erasure acknowledgements and safe GC must be implemented before enabling them.
- Safe cloud LRU/eviction and UI/CLI preference toggle; currently over-limit writes pause with QUOTA_EXCEEDED regardless of preference to avoid loss.
- Direct signed R2 transfer and Railway durable task executor, higher membership quota policies, provider switching/disable policy and full remote Diagnosis commands.
- Expired staging cleanup retries; compact aborted operation tombstone retention must be designed with a replay horizon; orphan reconciliation after a late/uncertain object write and physical bucket accounting need operational verification before production.
- Pressure/fault injection and live provider validation under R01–R14. Per-instance port limits and SQL per-account locking do not establish aggregate throughput.

## Verification
`npm test`, `npm run check:architecture`, `python -m unittest test_build.py` and local IndexedDB Chromium test in CI. Local Chromium wrapper lacked its executable. Disposable PostgreSQL CI runs migration 008 and transactional fixture in `tests/cloud-storage.sql`; local development machine has no PostgreSQL server.
