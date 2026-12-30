# ClusterCode R01–R11 — Markdown, identity and supplier observations

Baseline: main `1407f34` (#29). Reference renderer: BVnote-v4 main `0602147`, using its Marked GFM, DOMPurify allowlist, protected TeX, isolated SVG image, syntax-token and document-index approach. The URL query v=009 is not a Git ref. This PR uses the available main source rather than claiming an exact historical edition. Marked 14.1.0 is shared; DOMPurify and KaTeX upgraded following package audit. No external CDN requests are required at runtime; only explicit pinned browser assets and licenses enter build output.

## Implementation audit

| Review | Finding and treatment | Residual limitation |
|---|---|---|
| R01 architecture accumulation | Reuse existing virtual list, room store, message action UI, control contracts, IAM DB02 store, registry and chart system. One browser renderer, one new membership registry, one provider observation collector. No duplicated chat or document parser. | File viewer uses BVnote indexed blocks with pagination rather than transplanting its complete editor and virtualized workspace. |
| R02 logs | Added source-independent markdown event names, IAM level/identity audit in the same SQL transaction, structured provider operation logs with trace, duration and outcome; credential contents never logged. Existing DB02 persisted provider audit query remains separate. | Worker structured operations and current-runtime samples are not globally aggregated; existing audit counts are not total provider requests. |
| R03 high pressure | Lazy vendor loading, bounded rendered HTML cache (128 entries, 2 Mi characters), 2 MiB document preview limit, virtual chat row resize observation, stream snapshots coalesced with existing animation frame, bounded 2,048-sample provider ring; no synchronous new DB write per observed operation. | No production load test, no verified scaling curve; one very large Markdown block is bounded, not asynchronously parsed in a worker. |
| R04 dependency | Preserve existing UI/Model/DCAM contract boundaries; add static cycle check and exact generated vendor allowlist. Runtime composes adapters. | Existing runtime composition remains the explicit trusted exception. |
| R05 parameters | Health observation age and probe deadline registered in shared runtime policy, CLI and reset targets. Security ceilings remain fixed. | Existing browser resource ceilings remain build-time limits. |
| R06 UI | Same theme and modal motion, document viewer from chat documents, six locale labels, horizontal overflow for tables, code and math; lossless originals for copy/edit/download. | Mermaid diagrams remain code fences; no new full editor. |
| R07 suppliers | Google, Cloudflare password/edge, Neon DB02, GitHub deployment listed individually by capability; actual observed status separate from configuration. Existing local DB01/02/03 coordinator metrics continue through its own local admin commands. | GitHub deployment is not a live runtime adapter, so state remains unknown; no alternate password provider or independent edge switch. |
| R08 isolation | Probe coalescing, deadline, existing admission, no credential probes; failure telemetry cannot block application; missing samples return null. | DB02 remains authoritative for IAM and configuration; database failure can prevent remote Diagnosis commands. No HA/replication claim. |
| R09 offline/continuity | Markdown local/offline (FF justified); Google authentication TF; existing checkpoint cleanup FT. Stable streamId updates a single message; UI does not invent execution or background jobs. | Cloud background AI executor is not yet connected; this PR doesn't pretend to provide resumed AI streams. |
| R10 registration | Markdown browser API descriptions, identity/level DB sAPIs, human admin Diagnosis commands, supplier query/probe commands, log event allowlist, chart axes and runtime parameters. Existing APIs preserve s/m policy; sensitive mutations remain locked sAPI. | Local parser is a browser-only declaration, not an externally callable cloud mAPI. |
| R11 reset | New runtime probe parameters are covered by existing precise/partial/global shared CAS reset plans; member levels and principal state are durable business data, never erased by config reset. Existing provider capability and password restrictions preserved. | Provider metrics are transient per-runtime observations, not synchronized resettable business configuration. |

## Identity contract and migration

- `kind` is stable login kind (visitor or registered user). `blocked` overrides access; `member_level` is nullable FK to integer-to-string registry, not an implicit privilege ranking.
- Public identity: blacklist, member, user, visitor. Admin is an independently verified management actor; member receives ordinary-user scopes until a separate entitlement policy is adopted.
- Member levels 1:plus, 2:pro, 3:ultra; registry can append arbitrary positive int IDs and unique stable names. Admin approval and CAS identity revision prevent lost updates. Blacklisting revokes existing agent credentials and prevents cookie/agent protected operations. A blocked account may still see its identity and sign out. This is account/visitor-ticket blocking, not device/IP tracking; cleared guest cookies cannot be linked to a blocked account.
- Apply migration 006 **only to the dedicated ClusterCode DB02**, and then deploy Worker. Prior DB schemas must be migrated first. No production data changed by this branch. DB01/DB03 untouched. Single DB02 authority only; multi-authority profile rejects membership mutations without a coordinator.

## Diagnosis examples

```
iam level list
iam level register -Id 4 -Name enterprise -Confirm
iam identity get -Id <principal-uuid>
iam identity set -Id <principal-uuid> -Type member -Level 1 -Revision <actual-revision> -Confirm
iam identity set -Id <principal-uuid> -Type blacklist -Revision <actual-revision> -Confirm
supplier provider list
supplier provider probe -Capability google.oauth
supplier provider probe -Capability database.identity
supplier observations query -Minutes 60
supplier metrics query -Minutes 60
chart window create -Id 1
chart axis set -Id 1 -X provider.observation.capability -Y provider.observation.p95ms
parameter get -Id runtime.edge.providerProbeTimeoutMs
```

Provider observations measure completed operations at the capability boundary; edge runtime indicates handled requests rather than application HTTP success; password verification runs only for real auth requests, invalid credentials are a successful verifier result, and separately recorded in IAM audit. Google route counters include received bytes. Health is stale after the configured age; unsupported metrics are unavailable. No arbitrary outbound requests are exposed. Active probes are read-only, expected-provider endpoints only, and require human admin. Graph results describe a bounded current-runtime sample, not guaranteed complete window, with truncation reported in the command result. The pre-existing persisted `provider.audit.*` chart is unchanged.

## Validation

- Node checks (existing and new), build allowlist, static architecture and cycle checks.
- Added browser regression for Markdown semantics, TeX, SVG isolation, malicious controls, syntax and actual chat.
- Added PostgreSQL regression for the additive schema, level registry, membership CAS and credential revocation; exercised the migration and real SQL against disposable PGlite PostgreSQL WASM locally. GitHub Actions runs disposable PostgreSQL 16.
- No production migration, CI workflow deployment, or PR merge performed here.
