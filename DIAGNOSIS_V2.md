# Diagnosis CLI V2 — Edge Identity and Agent Access

## Scope / architecture

The Cloudflare Worker is the public runtime; GitHub Actions is the release mechanism. Existing
dedicated Neon DB02 is authoritative for IAM, admin session and delegated credentials; it is not
a newly provisioned provider. The same browser-compatible command grammar serves the legacy UI
and the edge command executor. Web, MCP and the internal terminal client use one edge executor.
The older Node administrator runtime remains a compatibility profile for its local topology/state
functions; it does not silently become an edge API.

- UI: existing terminal, hidden admin password prompt, credential redaction, scope-aware catalogue
  and shared batch progress; settings links to Diagnosis on the real Worker.
- MODEL: Diagnosis command engine; IAM credential authority; NET HTTP and MCP gateway.
- DCMA: registered capability contracts, shared fabric, persistent policy revision CAS and DB02
  credential/audit adapter. No browser-to-provider direct calls.
- All caller role/scope information is resolved server-side. User and agent calls never invoke
  unrestricted sAPI/mAPI or raw database SQL. An administrator can inspect registered contracts,
  including internal contract metadata, but only the explicit command bindings can execute.

## Commands

```text
user
admin
/admin
agent "TOKEN"
whoami
help diagnosis
api list
api describe -Id iam.agent.token.create
agent token create -Name CodeAgent -TTL 12h
agent token create -Name Monitor -TTL 6h -Scope identity.read,log.read
agent token list -Limit 20
agent token describe -Id UUID
agent token revoke -Id UUID
agent token revoke -All
agent token history -Id UUID -Hours 24
log event list -Self -Window 12h
log event list -ActorType agent -Agent UUID -Transport mcp -Window 1d
parameter list -Module runtime
parameter get -Id runtime.edge.agentTokenMaxSeconds
parameter set -Id runtime.edge.agentTokenMaxSeconds -Value 21600 -Revision 0 -Confirm
iam policy get
iam audit -Hours 12
net provider list
system health check
task status -Id iam-expiry-cleanup
task cleanup run -Confirm
logout
```

The token scope names available to human visitors/users are identity.read and log.read; human
token management also requires agent.manage. Administrators can delegate system.read,
parameter.read, parameter.write, iam.manage, net.read, task.read and task.run. Agent identities
cannot mint/revoke tokens. They receive no implicit extra capability. User/visitor permissions
are fixed by the current IAM role, not a fabricated account RBAC directory; future account-specific
grants must be intersected before new capabilities are exposed.

- Web: `/diagnosis/`; public Pages remains offline/static with no admin capability.
- Admin: password supplied once through hidden prompt; session cookie is HttpOnly, Secure and
  SameSite=Strict. Only explicit admin mode selects that credential; normal web account remains
  independent. User/agent/admin switches clear terminal output and chart state.
- Agent: 256-bit random opaque token, DB02 stores only SHA-256 digest, metadata, owner, expiry and
  scopes. Max lifetime 24h is enforced in service and database. Visitor lifetime is an additional
  bound; admin password rotation invalidates old sessions and admin delegations. Per-owner/generation transaction locking bounds active issuances across Worker isolates, even after a lower capacity policy. New password generations have independent credential slots.
  Credential metadata slots may be reused after expiry/revocation. Audit history remains queryable
  by owned token ID for the audit retention period. Tokens are shown once on creation, never listed
  in cleartext. Browser delegation tokens are memory-only and CLI input history redacts credentials.
- Internal agent CLI: `node scripts/diagnosis-cli.mjs https://<worker-origin>`; provide
  `agent "TOKEN"` on stdin or inject CC_AGENT_TOKEN using a trusted secret mechanism. No token
  on a process command line. CLI uses the same HTTP executable commands as Web.
- MCP: `POST /mcp/diagnosis` with Authorization: Bearer TOKEN, JSON-RPC 2.0, stateless Streamable
  HTTP JSON responses. Supports initialize, notifications/initialized, ping, tools/list, tools/call,
  versions 2025-03-26, 2025-06-18, 2025-11-25; no server-initiated SSE or OAuth discovery flow.
  The six tools are diagnosis.execute, diagnosis.help, diagnosis.complete, diagnosis.describe,
  diagnosis.status and diagnosis.task. Tool invocation is subject to the same scope gate.

## Deploy a real administrator password

Requires the owner to set an independent password and supply a **versioned hash**, not plaintext.
Generate locally with the edge script; for example in Bash:

```bash
read -rs -p "Administrator password: " CC_PASSWORD; printf '\n' >&2
printf '%s' "$CC_PASSWORD" | node scripts/edge-admin-password.mjs
unset CC_PASSWORD
```

Paste only the output into the existing protected GitHub environment `neon-database` as
`CLUSTER_ADMIN_PASSWORD_HASH`. Hosted Cloudflare Workers cap PBKDF2 at 100,000 rounds,
so this exact profile uses PBKDF2-SHA256, 90,000 rounds, a fresh random 128-bit salt
and a 256-bit derived key (`pbkdf2-sha256-v1$90000$...`). The former 600,000-round
configuration is rejected and must be regenerated; no old-format fallback is
allowed. This work factor is below contemporary 600,000-round PBKDF2-SHA256
guidance, so generate a unique high-entropy password with a password manager
or random generator (at least 20 bytes; length alone does not guarantee entropy).
Existing Node administrator scrypt secrets are not interchangeable. Do not paste
the password or hash into repository code or chat. Rotation invalidates old
administrator sessions and delegations through the existing generation fence.
Password changes are intentional deployments, not an unauthenticated password change API.

The existing manual `deploy-identity.yml` workflow (main branch only) now applies 001, 002, 003 and
004 to the pinned DB02 endpoint; it checks eight tables, then optionally deploys the Worker with
the dedicated Google/Cloudflare variables and encrypted admin hash. Missing/malformed hash stops
Worker deployment. The Worker remains fail-closed for admin login if no hash is configured.
Cloudflare platform rate limit bindings are 5/min for admin login and 120/min for Diagnosis, keyed
per IP; these are per-location limits, not a distributed account lockout. Per-instance admission,
lifetime, timeout and token capacity use the existing DB02 runtime policy. The 24h hard cap is
non-adjustable upward. The current deployment requires no new server or other compute provider.

Deployment verification checks Worker Diagnosis HTML, identity endpoint, Google provider and the
unauthenticated admin gate; a single random synthetic incorrect password must also return 401 /
INVALID_CREDENTIALS (no session cookie) from the hosted cryptographic path. The owner still tests
their real administrator login and token/MCP path privately. No production credentials are created
by tests. A local WebCrypto test is not evidence of hosted execution capacity.

## Review R01–R09 and remaining limits

| Item | Result and limit |
|---|---|
| R01 | Shared grammar and edge executor; existing Node-only coordinator remains as compatibility profile. |
| R02 | Existing IAM audit extended with principal, actor, token, transport, operation and trace; started and completed/rejected events, no raw credentials. Persistent audit failure before dispatch blocks execution. After mutation, audit completion failure cannot cause automatic replay. |
| R03 | Edge admission, request size, bounded output/log pages, per-IP rate limit, bounded slots; no distributed load/performance benchmark. |
| R04 | Contracts, owner mapping, Fabric dispatch, exact host assembly; no direct cross-module private imports. |
| R05 | Shared DB02 runtime CAS policy; provider binding and cryptographic parameters are deploy-time constants. |
| R06 | UI terminal/client separation, credential redaction and common progress; API visibility comes from server. |
| R07 | Cloudflare/GitHub provider boundary; actual alternate runtime not implemented. |
| R08 | Stateless edge sessions and credentials in DB02; current single DB02 authority remains. Existing Cloudflare limits are region/instance scoped. |
| R09 | Existing cleanup task checkpoint is exposed; no general long-task executor, resumable log export or arbitrary agent jobs in this release. |

The edge does not yet host Node-only DB01/DB02/DB03 topology mutations, local audit archives, global
reset or arbitrary scheduled parameter changes; they are not advertised as executable remote
commands. Their persistence requires a future shared coordinator adapter, not local files in
Workers. The original Node CLI remains intact. Do not claim full management parity.


## Review optimization and DB02 scaling interface

The relational IAM/Diagnosis store now uses the shared DCMA identity profile in both Worker
and Node. The existing managed-KV coordinator is not reused as a fake relational migration engine.
A fixed 256-bucket Address map uses the existing hash primitive, and provider-neutral Data routing
uses the existing node admission, latency, failure and health observations. All deployed buckets
currently map to the existing **db02-main** authority; the real URL is injected by the host only.

```text
database identity topology
database identity shard plan -Shard 5 -Target db02-other -Revision 0
log event list -Self -Window 12h -At "2026-12-10T12:00:00+08:00"
log event list -Self -Trace UUID -Window 12h
log event list -Self -Window 12h -Consistency eventual
parameter get -Id runtime.edge.identityNodeMaxActive
parameter get -Id runtime.edge.identityReplicaMaxLagMs
```

- Strong is the default. Only explicit eventual log queries can use same-group, host-verified
  replicas with fresh lag observations within policy. No credential validation, revocation or
  write can be sent to a replica. No cross-authority retry. An eventual read can fall back to
  the same primary. Provider adapters are injected; replica registration and observations are
  trusted-host capabilities, not browser assertions.
- A multi-authority host must supply a durable credential directory and a global maintenance/
  aggregation adapter. The directory must reserve/bind route keys BEFORE issuance (an orphan
  reservation is harmless), preserve owner/opaque-session/OAuth/credential mappings, resolve
  at the topology revision, and fence writes while moving a bucket. An owner route must match
  the fixed bucket mapping. Unknown/stale routes fail closed, no fanout lookup. Admin authorities
  and global policies remain on the control group. A plan is read-only and explicitly
  non-executable; no public activation or real data relocation is implemented here.
- Migration 004 adds per-owner/generation serialized issuance and generation-specific slots,
  atomic session replacement, target and trace indexes. Lowered quotas block further issuance
  while old valid credentials expire/revoke. Old password generations no longer consume current
  capacity. Rotation is enforced by the current Worker secret; overlapping old Worker versions
  must be retired before claiming global rotation completion. No production migration was run.
- MCP is assigned its own services port (`mcp.dispatch`) and configurable admission, separate from
  NET provider requests. Tool discovery is scope-filtered. Web mode switching reuses a single
  verified session/catalog response; compiled command registries are bounded and shared by
  permission profile, never capture actor credentials.
- SQL gets the caller's cancellation signal and remaining deadline. Cancelled requests cannot
  acknowledge late success. Uncertain mutations return OUTCOME_UNKNOWN and trace ID; do not
  automatically replay. The command audit has a bounded completion grace. Target token,
  trace, user, event time, paging and optional consistent/as-of read are queryable.
- Formal Neon replicas, durable directory, fenced migration execution, global aggregation,
  durable audit outbox/compression and high-load/HA deployment benchmarks remain next-stage
  requirements; the current code does not claim active multi-project write sharding.

## R10/R11: deployed global control (migration 005)

The Worker and remote Diagnosis transport use the DB02 control authority. Legacy
Node local admin remains a separate **local maintenance profile**, not an
alternative global authority. Use the deployed Diagnosis page or remote MCP/CLI
for shared operations; global writes require a human administrator. The remote
terminal script supports visitor, masked administrator login and agent modes;
its credentials exist only in process memory.

- `system config status`: desired configuration revision vector and local runtime
  revision. `system module list` derives API binding, command, event and reset
  registrations from the actual runtime. The safe provider discovery contract
  `iam.provider.list` is mAPI by default; only its explicitly allowed identity
  can be switched via `api identity set/reset` with CAS. Extension access still
  requires authenticated grants. Secret and mutation contracts are locked sAPI.
- `supplier provider list` separates configuration from measured health; GitHub
  deployment and Cloudflare secret binding do not constitute independent
  password verifiers. Currently only Google OAuth supports dynamic
  enable/disable. The single password verifier cannot be disabled or replaced
  through the CLI; secret values, digests and registration are not exposed.
- Persisted provider audit counts are available via `supplier metrics query
  -Minutes 60`. In Diagnosis create a chart, then set X=`provider.audit.id`,
  Y=`provider.audit.count` or `provider.audit.failed`. Counts are labelled audit
  events, not total provider traffic; unavailable observations are not invented.
- `system reset precise -Target parameter.runtime.edge.agentTokenMaxActive -DryRun`
  (IDs case insensitive), `system reset partial -Module net -DryRun`, or
  `system reset global -DryRun`. Confirm using the same selectors with
  `-Plan <uuid> -Revision <revision> -Confirm` (global additionally
  `-ConfirmGlobal`). The plan includes all three authority revisions; any
  intervening change invalidates it. Committed plans are idempotently readable
  from any runtime. The reset transaction changes only registered runtime/IAM
  defaults, API identity defaults, and Google OAuth enablement. It does not
  touch credentials, account data, backups, or audit history.
- A committed reset is not a code deployment or an acknowledgment from every
  browser. The server reads authority on subsequent Diagnosis requests and
  provider operations; public UI configuration is refreshed every 15 seconds
  while visible and on focus/reconnect. Offline clients reconcile when online.
  No fabricated fleet-wide ACK count or distributed execution status.
- Credential issuance is fenced with the authoritative runtime policy row in
  the same PostgreSQL transaction. Existing issued credentials are not
  retroactively revoked by a limit reduction. Multi-shard visitor placement
  rejects directory mismatches; OAuth multi-authority additionally requires a durable subject-to-principal reservation before a session write. A mismatched reservation cannot revoke an existing session. Cross-authority session replacement is rejected
  until a real migration coordinator exists. No live sharding is enabled.
- Gateway admission has separate bounded admin/user lanes and deadline includes
  policy refresh. The DB/Fabric resources are still shared; a full production
  load or failover benchmark and independent password provider are not included.

Apply migrations 001–005 only to the dedicated DB02 through the existing protected
deployment workflow. The PR CI uses disposable PostgreSQL. No live credentials
or production configuration are changed by these code changes.

Durable observations, provider selection, and current-instance status: see [review V5](ARCHITECTURE_REVIEW_V5.md).
