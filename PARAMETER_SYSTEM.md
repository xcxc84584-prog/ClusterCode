# Parameter System V1 — Stage 5 foundation

The existing Diagnosis terminal exposes `parameter` (alias `diagnosis parameter`) and the system API catalogue exposes twelve sAPI contracts. All runtime values belong to their owning modules. Parameter System holds declarations, job state and change history, not a duplicate effective configuration store. It is installed by the trusted admin composition root, which injects the registration interface into service modules; remote commands cannot register code.

## Registered owner groups

- database.routing: maxActive, globalMaxActive, healthMaxAge, breakerMs, maxFailures, weights.
- fabric.port: database, extension (0 disables the additional port-specific cap).
- database.backup: keep, maxAgeHours, intervalMinutes.

Owner definitions share validation and defaults with the existing Coordinator. The existing routing/configure and backup policy APIs remain authoritative. Parameters are effective immediately after an accepted owner revision CAS. The backup interval is a due-plan setting; it does not create automatic database backups.

## CLI

```powershell
/admin ""
parameter list -Module database
parameter describe -Id database.routing.*
parameter get -Id database.routing.maxActive,database.routing.maxFailures
parameter set -Id database.routing.maxActive -Value 32 -Revision 0 -Confirm
parameter validate -Value '{"database.routing.maxActive":16,"database.routing.maxFailures":5}'
parameter import -Value '{"database.routing.maxActive":16,"database.routing.maxFailures":5}' -Revision 1 -Confirm
parameter export -Module database
parameter reset -Id database.routing.maxActive -Revision 2 -Confirm
system api describe -Module parameter -Full
system reset precise -Target parameter.database.routing.maxactive -DryRun
system reset partial -Module database -DryRun
```

Use returned owner revisions, not the illustrative numbers. Query supports wildcard and comma filters; mutations require exact IDs. A batch is atomic only within one owner group, cross-owner batches are rejected before application. The system reset registry owns precise parameter resets, while the existing database balancer and new backup-policy reset handlers cover module/global resets. Existing CLI commands and static UI remain unchanged.

```powershell
parameter schedule -Id database.routing.maxActive -Value 16 -At 2030-01-01T08:00:00+08:00 -Revision 0 -Confirm
parameter schedule list
parameter schedule cancel -Id <job-id> -Revision <schedule-revision> -Confirm
parameter history
```

Schedule mutation revision is **scheduleRevision**, separate from the owner revision. Schedule time must be a future ISO-8601 timestamp with offset or Z. Long-running admin web runtime polls every second; a one-shot CLI can create jobs but does not execute scheduled work. Jobs persist in parameters.json under the existing state-directory lock; scheduler claims a job before applying it against the owner's current revision. Interrupted running jobs become uncertain after restart, and are not automatically replayed. Known pre-commit busy errors are retried with bounded backoff (at most five attempts); other failures or uncertain outcomes are shown for operator review. Job and history scope is deliberately bounded. No credentials may be registered as ordinary values.

## First optimization changes

- System API operations share validation/handler dispatch with CLI; trusted internal reset receives an explicit internal actor. Management request/result audit events carry a common traceId, actor, duration and outcome; database events now contain timestamps. Persistent audit storage is still synchronous; full unified log sink and real log query remain future work.
- Adaptive health batch scales with online node count and freshness, bounded to 32 probes per tick. 128 simulated healthy nodes remain eligible at default settings. Slow provider calls and too-short freshness intervals may still exceed probe budget; this is not a throughput guarantee. Full-capacity nodes accept delete-only operations.
- Real Neon data, connection credentials, public Pages, password login and deployment unchanged.

## Outstanding scope

Register remaining tunable parameters (UI, logger, admin session, transport, scheduling and database limits), unified log sink/history, strict physical module dependency tree, persistent shared topology with fencing, fine-grained locks, streamed backup, UI lifecycle and high-volume optimization. Recurring, conditional and adaptive parameter policies are not implemented; fixed-time one-shot execution is active. Fixed protocol constants and shard-layout migration are not hot parameters. Parameter schedule history is local, not multi-instance; owner state and history are separate CAS stores, so a crash after owner commit may leave a pending history intent. Inspect effective owner values before retrying.

The 3L-DCAM migration branch incorporates the administrator changes of PR #13.

Runtime observation and breaker policy, and owner-revision boundaries: see [review V5](ARCHITECTURE_REVIEW_V5.md#authority-and-observability).
