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
fine-grained maintenance locking, full provider lifecycle, log query and asynchronous
sink, full UI component decomposition, conditional/adaptive scheduling, live remote
host deployment and multi-provider failover. Existing synchronous audit storage is
retained. No live Neon operation is performed by this migration. The current
implementation still has one coordinator/process per admin service.
