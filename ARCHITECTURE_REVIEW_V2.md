# R01–R09 architecture optimization

This is a stacked change on #16, not a production deployment. Apply only to the independent ClusterCode infrastructure.

| Review | Implementation | Remaining limitation |
| --- | --- | --- |
| R01 | Edge and admin compose the same Runtime core; provider construction moved to runtime profile; auth transport separated from UI. | The processes still have independent local Fabric counters; no distributed registry/lease for general database routing. |
| R02 | Fabric principal/trace attribution, structured Cloudflare logs, authenticated allowlisted UI telemetry, existing atomic IAM audit. | Cloudflare telemetry is not automatically persisted to the local compressed archive; no global log query or guaranteed telemetry delivery. |
| R03 | Policy reads coalesced, fresh visitor creation avoids extra reads, bounded SQL/network deadlines, concurrent JWKS refresh merged, background cleanup bounded and resumable, provider probes do not hold a global maintenance lock. | No production load test; IAM strong consistency still uses one DB02 authority. |
| R04 | Provider direct-import restriction; explicit API dependency contracts; admin accesses active storage capability through Fabric. | Runtime architecture guard remains static and trusted composition is explicit. |
| R05 | Existing Parameter registry registers IAM and shared DB02 edge policies, including admission, response sizes, cache duration, SQL timeout and cleanup budgets. Inaccessible owner marked unavailable rather than blocking all listings. | Deployment ceilings, UI progress defaults, local admin/log limits remain separate configuration. Edge policies refresh within a 5-second cache boundary while handling requests. Scheduler remains local Node; no guarantee if admin scheduler is offline. |
| R06 | Auth client and view separate; inline real-work progress on ZIP and CLI using one UI component. Visitor activity touches; on identity change reload clears prior in-memory workspace. | Unsaved local data is not migrated across identities. No actual upload or AI provider execution currently wired. |
| R07 | Database provider composition injected, generic OAuth routing and registry; authoritative IAM storage capability available to both profiles. | Google and Neon only; no unsafe automatic redirection of identity writes across unrelated databases. |
| R08 | Independent per-owner admission, policy refresh coalescing, scoped probes, bounded deadlines and progress threshold 500 ms. | No distributed DB topology, fencing for arbitrary mutations, replicated admin session, or verified linear scaling. |
| R09 | Persistent, fenced checkpoint and resumable Worker cron for idempotent expiry cleanup; task status CLI. | No generalized AI/upload/backup resume executor. Cleanup batches count committed checkpoints (not exact rows removed if a crash follows deletion). |

## Deployment and CI
- Run `migrations/001-iam.sql` then `migrations/002-task-checkpoint.sql` against the dedicated DB02 with a migration role, and grant restricted application access. No migration has been applied by this PR.
- Existing Worker/provider configuration remains per NET_IAM.md. No credential change.
- CI installs dependencies in Chromium job and runs adapter SQL against a disposable PostgreSQL service; local Node unit tests use fixtures only, not production data.
- Runtime policy fallback on a failed refresh retains last successfully loaded configuration (initially documented defaults) and emits a failure log. This does not fake availability of the IAM schema.
- Do not use the cleanup runner to replay non-idempotent external actions; task checkpoint CAS fences state updates, not arbitrary provider effects.

## CLI examples
```
parameter list -Module iam
parameter list -Module runtime
parameter get -Id runtime.edge.netConcurrency
parameter set -Id runtime.edge.netConcurrency -Value 48 -Revision 0 -Confirm
task status -Id iam-expiry-cleanup
system api describe -Id iam.oauth.complete,task.cleanup.run -Full
iam audit -Hours 24 -Limit 20
```
Revision values are examples; retrieve the actual revision before mutation.
