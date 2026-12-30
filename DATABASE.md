# Cluster Code Database System — Stage 3 V1

Baseline main 999e90a (PR #10). Local coordinator and managed JSON storage, real Neon HTTP adapter, no new management UI, no business-module migration, no seeded production data.

## Architecture and constraints

- Trusted root composes System API/Reset Registry and modules/database/index.mjs. Database index composes coordinator and adapter registry. Coordinator calls injected adapter APIs and routing child, never imports Neon or modifies another module's private state. Neon is an adapter leaf; cross-layer management uses System registration. Existing shared exported registry helpers are reused. Complete repository-wide physical balanced-binary dependency tree remains a Stage 6 gate.
- Topology (128 nodes, 256 logical shards per DB01/DB02, 128 backup entries) persists by revision CAS and atomic rename under existing local state directory lock. Single-writer store API: synchronous load and compareAndSwap(next, expectedRevision), with an exclusive writer lock owned by the host. CAS uncertainty blocks reads/writes and mutations until an authoritative topology reload or runtime restart. A shared durable topology adapter alone is insufficient for safe distributed migration; distributed lease contracts are declared, not bound.
- DB01: rebuildable records, TTL 1s–24h, explicit bounded cleanup. Existing keys use assigned shard; failure is not silently redirected. DB02: permanent records pinned to a primary; unassigned shards allocated based on eligible-node load, shard-count tie-breaking. DB03: independent logical backup storage only.
- Driver: pinned official Neon HTTP queries/noninteractive transactions; fixed parameterized statements, 15s fetch timeout. A failure can mean unknown commit status; no automatic write retry. Managed records and same-shard batches only, no raw SQL gateway. Put/delete are value-idempotent (TTL recalculated for DB01), no exactly-once ledger.
- Health: validate then admit; adaptive bounded background probes (up to 32 stale nodes per 5s tick). Unknown health or expired health is not eligible. Score based on observed capacity if known, active count, EWMA latency, failure fraction. Missing measurements excluded. Configurable global budget (default 1024) and per-node 1–64 concurrent requests; fail-fast, no backlog. Circuit breaker. No claim of real Neon throughput.
- Providers may expose different capability sets: health, managed-storage, transaction, TTL, snapshot, logical-backup, read-replica, topology-discovery, provider-metrics and incremental-backup. Required cluster capabilities are checked at registration; missing optional features return CAPABILITY_UNAVAILABLE. Neon read-only control-plane client (NEON_API_KEY, project/branch/compute IDs) discovers actual endpoints and compares primary/replica project, branch, compute, host, role and database name. Without verification, replicas fail closed. No automatic promotion. Provider quota, billing transfer, replication lag and backup progress remain unavailable unless supplied by a real adapter.
- DB events use existing structured audit sink; no SQL, record keys, values or secrets in DB event logs. Process-local metrics bounded to 2,000 request samples; no durable time-series store.
- DB02 maintenance quiesces gateway operations locally. Source retained; target with different data rejected. If topology commit fails, unreferenced copy is left for checksum-verified retry. Restore staged by default. Activation requires drained prior primary, explicit -AcceptDataLoss and confirmation. No seamless live migration or automatic replication. External writes to the managed schema unsupported.
- DB03 backup covers one shard or all allocated DB02 shards with topology metadata, max 10,000 rows / 4 MB serialized payload. Larger full backup fails closed; use individual shards. V2 SHA-256 checksum covers both manifest (including topology) and data payload. Index is committed before remote create/delete; pending/ready/deleting/missing/corrupt states survive restart. Explicit reconcile verifies uncertain commits and never blindly retries an unknown write. Retention policy, schedule-due preview and confirmed exact deletion are implemented; deletion re-verifies retained backups before pruning. No automatic scheduler, incremental engine or arbitrary PostgreSQL database dump. Previous V1 payload-only backups are rejected for verify/restore and require offline conversion; no deployed Neon data has been migrated.

## Local deployment

Node 22+, npm ci. Use dedicated Neon databases/branches for separate data/backup storage groups; independent projects/failure domains recommended. Never use the same database as backup; don't reuse an incompatible cluster_code schema. Set DATABASE_URL, DATABASE_URL_2, DATABASE_URL_3, or another DATABASE_URL_* environment reference on server; no URL in Diagnosis.

    npm ci
    node backend/admin.mjs --web 8766

Open the administrator Diagnosis URL and enter /admin "". Configure CLUSTER_ADMIN_HOST and CLUSTER_ADMIN_ORIGIN for remote access on a restricted management network or protected ingress (SYSTEM_API.md). No public passwordless service.

Example placeholders, refresh revision after each topology mutation:

    database topology get
    database topology status
    database provider describe -Id neon
    database node register -Id db-a -Cluster DB02 -Group data-a -Endpoint ep-your-endpoint.region.aws.neon.tech -Credential DATABASE_URL -Revision 0 -Confirm
    database node validate -Id db-a -Revision 1 -Confirm
    database node health -Id db-a
    database cluster list
    database node list -Cluster DB01,DB02
    database routing status
    system api list -Module database -Limit 100
    system api describe -Id database.node.register,database.backup.restore -Full
    system api example -Id database.storage.read,database.storage.write

For later real deployment, set NEON_API_KEY server-side and specify -Project, -Branch, -Compute on registration to use database provider discover -Id db-a. The control-plane interface is implemented but tested only with injected transport; do not paste API keys into commands. Distinct storage group and endpoint per independent node. Pending nodes not admitted. Restart begins with unknown health; wait for probe/check manually. Prefer interactive or web runtime; one-shot CLI processes start with fresh health.

## Service APIs

Trusted host dispatch via system.invokeInternal(id,args). Existing invokeExtension(principal,id,args) checks identity/grants. Only storage.read/write/delete start as mAPI, isolated to authenticated extension namespace. Raw database operations, node/backup/provider management and reset locked sAPI. Trusted provider registration accepts implementation object, not remotely supplied code. Management mutations require independent topology revision and confirmation; existing Reset uses System API identity revision.

- database.query: {cluster:"DB02",namespace:"app",key:"x",consistency:"strong"} → {found:true,value:...} or {found:false}.
- database.execute: {cluster:"DB02",namespace:"app",key:"x",type:"put",value:...} → {committed:true,count:1}.
- database.transaction: {operations:[{namespace:"app",key:"x",type:"put",value:1},...]} → same-shard atomic batch or CROSS_SHARD_TRANSACTION. DB01 put requires ttlMs.
- database.storage.read/write/delete: {key:"x",cluster:"DB02",...} (write adds value); namespace derived from authenticated extension. Caller-supplied namespace/type/operations rejected.
- database.provider.register/unregister: trusted host only, cannot remove provider with nodes.
- Management areas and registered contracts: contracts/public/database-commands.mjs and system api describe. database aliases diagnosis database.

## Migration and backup

    database shard locate -Namespace app -Key x
    database shard list -Cluster DB02
    database shard rebalance plan -Cluster DB02 -Limit 20
    database shard migrate -Cluster DB02 -Shard 7 -Target db-b -Revision <current> -Confirm
    database backup create -Shard 7 -Target archive-a -Revision <current> -Confirm
    database backup create -All -Revision <current> -Confirm
    database backup list
    database backup verify -Id <backup-id>
    database backup restore -Id <backup-id> -Shard 7 -Target db-c -Revision <current> -Confirm

Rebalance plan is a revisioned, bounded shard-count proposal, not an automatic move or a capacity forecast. Apply each selected move via confirmed shard migrate with a fresh topology revision. For a full backup, choose shard for restore. Optional activation switches route only after verification and prior primary drained, using -Activate -AcceptDataLoss -Confirm. Changes since backup may be lost. Retention operator-controlled with backup list and backup delete -Id <backup-id> -Revision <current> -Confirm. Policy defaults: keep at least 2 ready v2 backups per scope (whole cluster or individual shard), maximum age 168 hours, scheduler interval 0 (disabled). Configure policy, preview maintenance and confirm exact retention candidates:

    database backup policy get
    database backup policy configure -Keep 2 -MaxAgeHours 168 -IntervalMinutes 60 -Revision <current> -Confirm
    database backup maintenance plan
    database backup retention apply -Id <id1>,<id2> -Revision <current> -Confirm
    database backup reconcile -Id <backup-id> -Revision <current> -Confirm

Maintenance plan reports due full backups but never starts them. Host scheduling remains a deployment task. Pending/missing/corrupt backups cannot be restored. Old source data deliberately retained. Releasing underlying storage is separate from node removal.

## Metrics and resets

Diagnosis chart axes: database.capacity.used (observed size, not quota), database.capacity.total/remaining (unknown for current adapter → no points), database.request.active/count/latency/failure-rate; time or database.node axes. Recent in-memory measurements use a fixed ring buffer. Provider-dependent replication lag, transfer and connections are registered axes; absent measurements return empty points, not zero. Optional cluster/node filters and capability inspection:
    database metrics describe
    database metrics query -X database.node -Y database.request.count -Range 1h -Cluster DB02

Recent in-memory measurements, not billing telemetry:
    database metrics query -X time -Y database.request.latency -Range 1h

    system reset precise -Target database.metrics -DryRun
    system reset partial -Module database -DryRun
    system reset global -DryRun

Use existing preview and confirmation workflow. No deletion of business data, credentials, backups or durable shard index. Topology-cache reset revalidates memory-resident index.

## Verification and outstanding gates

    npm test
    python -m unittest test_build.py

Test-only adapter exercises routing, mAPI isolated grants, TTL, migration, backup/recovery/checksum, CAS, backpressure and 1,000 record writes/reads. Does not prove actual Neon behavior. Optional explicit disposable integration:

    CLUSTER_NEON_TEST=1 DATABASE_URL_TEST='<disposable Neon URL>' node --test database_test.mjs

Creates managed schema in that disposable DB and inserts/deletes an isolated record. Never falls back to production DATABASE_URL. Code-only tests cover capability isolation, CAS uncertainty/reload, Neon control-plane response contracts, interrupted backup create/delete, manifest corruption, retention safety and metric filtering. 48 registered database APIs: 43 bound, 5 declared (incremental create/restore and distributed lease acquire/renew/release). Actual multi-project Neon E2E, provider quotas, distributed fencing runtime, incremental backup, scalable bulk export, unattended scheduling and persistent telemetry are unverified or deferred. Stage 4 must review before public deployment; do not mark every PRD acceptance gate complete.

Reference: official Neon serverless driver (https://neon.com/docs/serverless/serverless-driver) and replica guide (https://neon.com/docs/guides/read-replica-guide).

## Three-project Neon deployment

The independent `neon-database` GitHub Actions environment allows only main.
Its encrypted server-only values map `DATABASE_URL` → DB01 (stateless),
`DATABASE_URL_2` → DB02 (stateful), and `DATABASE_URL_3` → DB03 (backup).
No connection value is included in Pages or committed to the repository.
The manual **Bind Neon database clusters** workflow pins the expected
three separate endpoints and initializes their managed schemas via the existing
Database System registry. The explicit smoke verifies read/write and DB03
checksum then removes its temporary data. This workflow is for newly
provisioned, empty dedicated databases only, not for production workloads.

On a trusted Node host with the same three secret values supplied as
environment variables, run `node scripts/register-neon.mjs` before starting
`node backend/admin.mjs --web 8766`; use the same durable
`CLUSTER_ADMIN_STATE_DIR` for both. Re-running normal binding revalidates the
existing routes; it refuses conflicting or draining node bindings. The CI
runner's topology is temporary, not a shared production coordinator.
Public Pages remains static; there is no public passwordless admin backend.

Scoped maintenance: shard migration, backup and restore now exclude the affected shard(s), while unrelated data requests continue. See [DCAM_ARCHITECTURE.md](DCAM_ARCHITECTURE.md). A single topology editor remains, with global exclusion for reload/reset.


## DB02 relational IAM identity placement (Diagnosis V2)

The KV coordinator above and relational IAM use the same DCMA fixed-bucket and routing primitives
but distinct transactional capabilities. Identity requests run through `runtime/identity-profile.mjs`;
the default 256 virtual buckets resolve to one existing DB02 authority. Use
`database identity topology` and `database identity shard plan` in edge Diagnosis. The latter is
a read-only plan, not KV migration or SQL relocation. Multi-authority activation requires a real
durable identity directory, global aggregation/cleanup, and fenced relational migration. Replica
read admission requires fresh verified lag and explicit eventual log reads. See DIAGNOSIS_V2.md.

DB02 observations and fenced promotion constraints: see [review V5](ARCHITECTURE_REVIEW_V5.md#supplier-and-db-resilience).
