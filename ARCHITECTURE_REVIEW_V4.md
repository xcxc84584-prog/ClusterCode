# ClusterCode — PR38 後續審查第一批修復

Baseline: main `065da7bd9bd7db9167a8eda7b3fc690819e1dbb8` (#38). This is an incremental correction, not completion of the full R01–R12 agenda.

| Review | Implemented in this batch | Remaining |
|---|---|---|
| R01 | Reuse common icon button, download operation + progress, existing policy contract and audit pipeline. | Broader UI/Model/DCAM ownership and control-plane reconciliation. |
| R02 | Keep allowlisted UI success/failure reports in Workers Logs; group repeats by exact event/outcome/duration within an authenticated batch; drop identifiers and contents at edge sink. | Durable cross-instance query, retention, user-classified aggregate statistics. |
| R03 | Index provider capabilities and group metric samples once; avoid no-op message array rebuild and normal-chat selection membership scan. | Production load and long-session benchmark; further pagination and layout work. |
| R04 | Static relative import existence validation plus existing boundary/cycle checks. | AST-based parsing and computed-import detection remain outstanding. |
| R05 | Register policyCacheMs (5000 ms default; 1000–30000 ms) through existing runtime fields and reset paths. IAM cache invalidation rejects stale in-flight completions. | Additional resource and scheduling parameter governance. |
| R06/R12 | Shared outlined X close control, theme-derived outline branch colors, cancellable attachment archive progress; test narrow and desktop widths. | Actual device/theme verification through CI. |
| R07 | Faster observation indexing and same bounded sample semantics. | Real alternate supplier adapters and deployment observation. |
| R08 | Independent per-request provider probes; cancellation stays with originating request; existing admin limits remain. | DB02 remains the authoritative single point; no failover or replication deployment. |
| R09 | Cancel ZIP operation on modal disposal; prevent stale reopen. | Cloud Agent execution, model routing and durable execution resume are not implemented. |
| R10 | Existing telemetry allowlist, runtime policy registration and existing controls reused. | Full exposed API/version governance and module registration audit. |
| R11 | New policy is included in the existing precise/partial/global reset target catalog; no credentials/business data reset. | Verify distributed authority convergence and fault-injection scenarios. |

No new infrastructure, database migrations, provider credentials or changes to Cluster New-o2. No production deployment in this PR. Browser close-button positions are retained; P2 visual styling is applied through the common component. Complete local verification requires pinned npm dependencies and Chromium; repository CI remains the release gate.
