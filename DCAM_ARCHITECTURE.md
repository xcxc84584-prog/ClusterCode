# 3L-DCAM Fabric — first runnable migration

This branch integrates PR #13 and #14 on main after #12. It migrates existing
implementations (not duplicate services), preserves public API IDs and existing
Neon schemas/credentials, and retains the existing standalone UI and Diagnosis
URL. Only the administrator host executes server APIs; Pages remains static.

## Physical ownership

- `ui/`: presentation and command parser; `contracts/public/`: inert browser-safe
  command definitions and API descriptions. No backend import of a UI implementation.
- `modules/database/`: domain coordination, requests and management API bindings.
- `dcam/address/`: API logical address resolution, routing and topology store.
- `dcam/data/` and `providers/neon/`: capability registry and real Neon implementation.
- `dcam/control/`: existing parameter, schedule and reset mechanisms.
- `dcam/module/`: API registry and validated balanced binary module tree.
- `fabric/dispatch.mjs`: runtime-local ports, direct-child bridging, per-owner counters
  and optional positive integer admission limits (trusted host options).
- `runtime/`: composition of registry, validated tree, resolver and Fabric.
- `infrastructure/persistence/`: existing local state adapter.
- `backend/admin.mjs` and `backend/admin-web.mjs`: backwards-compatible host entrypoint
  and remote administrator transport. No password behavior changed.

The registry authorizes before dispatch. It passes only its registered handler to
Fabric, which resolves the API ID to its configured owner and recursively traverses
direct child ports. Fabric does not expose a handler, raw network endpoint, credential
or arbitrary dispatch command. Trusted registration of unrelated API namespaces uses
the extension branch; declared-only APIs still cannot execute. Sync calls remain sync.
Trace IDs propagate from management request to its Fabric result without logging
request payloads or credentials. Each instance has independent counters.

The module tree is balanced and validated at startup. `npm run check:architecture`
checks source ownership and literal relative import/export edges; sibling and reverse
edges are rejected except explicit trusted composition wiring and shared pure
contracts. The UI implementation remains one legacy leaf for this gate; this is not
a proof of complete semantic dependency enforcement or a sandbox for trusted code.
The root dispatcher is in-process, not a distributed bus. Existing database internal
coordination and parameter owner callbacks still require subsequent decomposition.

## CLI

    fabric topology
    fabric resolve -Id database.query
    fabric stats
    system api describe -Module fabric -Full
    parameter describe -Id database.routing.globalMaxActive
    database routing configure -GlobalMaxActive 512 -Revision <current> -Confirm

The new globalMaxActive budget replaces the fixed global 128 ceiling. Default 1024,
allowed range 1–8192; existing persisted routing settings without the new field
inherit the default. Use actual measured host capacity to tune; the per-node
limit remains in effect. No automatic load test against production is performed.

## Verification and open work

Tests cover tree validation, direct-child routing, registry permission checks,
trace propagation, per-port isolation, reverse and sibling import rejection and
an isolated 32-node/256-concurrent-read test (128 cap when configured). The
test-only adapter is not a Neon throughput result. Static artifacts contain only
UI and public contract modules; no private runtime or credentials.

Not complete: distributed Fabric/leases/fencing, durable shared topology,
distributed maintenance locking, full provider lifecycle, durable log retention, full UI component decomposition, conditional/adaptive scheduling, live remote
host deployment and multi-provider failover. Audit storage now uses bounded asynchronous batches; topology CAS remains synchronous. No live Neon operation is performed by this migration. The current
implementation still has one coordinator/process per admin service.

## Second migration: scoped maintenance, admission and audit

A single topology editor remains; local data leases now exclude exact shards or
clusters during maintenance. Migration excludes only its shard, shard backup and
restore exclude the affected DB02 shard (full backup excludes DB02), backup-only
verification, reconciliation and deletion exclude DB03, and TTL purge excludes
DB01. Global configuration, topology reload, reset and close still drain globally.
Other shards and clusters can continue data operations and new shard allocation;
topology mutations commit against the latest revision after provider work. Health
probes for unrelated clusters can run during scoped maintenance. This is **not**
distributed fencing; never run multiple writers on the same provider topology.

The administrator's Fabric policy is persisted by local revision CAS in
`fabric.json`. Database and extension admission limits are independent of
control-plane calls. Zero means no additional port-specific cap; the DB coordinator
still enforces its own limits. Lowering a limit only rejects new calls; existing
calls finish. CLI or scheduled parameter updates use the same authoritative owner.

    fabric limit get
    fabric limit configure -Database 256 -Extension 64 -Revision <revision> -Confirm
    parameter list -Module fabric
    parameter set -Id fabric.port.database -Value 256 -Revision <revision> -Confirm
    fabric audit -Limit 30
    fabric audit -Trace <trace-id>
    fabric audit stats
    database routing status

Audit events use a bounded asynchronous serial batch writer (4096 outstanding,
128 per append, 2000 recent accepted events); explicit graceful shutdown awaits
the drain before releasing the state-directory lock. Disk failures or admission
drops are counted, never falsely reported as persisted, and never turn committed
business data into a failed response. The default CLI queries recent in-memory events; accepted but unpersisted entries may appear.
Historical query and hourly archive are provided by the third migration below.
No fsync guarantee or crash-proof queue.
Parameter owner validation rejects health freshness shorter than two nominal
full probe sweeps (40s at the default 5s cadence). Existing persisted settings
are not silently overwritten. Slow providers can still delay health checks.

Tests exercise overlapping independent operations during a migration, failed
migration release, dynamic admission without cancelling running calls,
parameter scheduling/restart, sink overflow/disk error and graceful drain.


## Third migration: historical audit and local fault isolation

See LOGGING.md for the time window, label, cursor, legacy query and compression
contract. Hourly partitions, bounded reverse reads, per-batch exact dictionary
deduplication, adaptive gzip and frame checksums retain each actual occurrence.
Fabric records rejected admissions as well as executed requests and results;
`fabric topology check` reports the validated local tree and mounted ports (one
instance, not distributed). DB read/write audit includes cluster, provider and
shard without recording business keys or values. An eventual DB02 replica read
may retry once against its own pinned primary on a provider/admission failure.
Strong reads and writes never redirect to unrelated storage. New placement
excludes missing or incompatible providers, so a previously mounted provider
that is absent after restart does not block allocation on a healthy provider.
No cross-provider automatic promotion, cross-host fencing, or live deployment
is claimed. Existing shard rebalancing remains revisioned planning/manual
migration; automatic distributed rebalancing requires an authoritative shared
topology store and safe cross-host fencing.
