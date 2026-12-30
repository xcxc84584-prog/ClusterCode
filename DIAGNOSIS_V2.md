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
  bound; admin password rotation invalidates old sessions and admin delegations. Slot uniqueness
  bounds active issuances across Worker isolates; a concurrent slot collision returns BACKPRESSURE.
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
`CLUSTER_ADMIN_PASSWORD_HASH`. This format uses PBKDF2-SHA256, 600000 rounds, a random 128-bit salt
and a 256-bit derived key. Existing Node administrator scrypt secrets are not interchangeable.
Use a unique high-entropy password. Do not paste the actual password or hash into repository code
or chat. Password changes are intentional deployments, not an unauthenticated password change API.

The existing manual `deploy-identity.yml` workflow (main branch only) now applies 001, 002 and
003 to the pinned DB02 endpoint; it checks eight tables, then optionally deploys the Worker with
the dedicated Google/Cloudflare variables and encrypted admin hash. Missing/malformed hash stops
Worker deployment. The Worker remains fail-closed for admin login if no hash is configured.
Cloudflare platform rate limit bindings are 5/min for admin login and 120/min for Diagnosis, keyed
per IP; these are per-location limits, not a distributed account lockout. Per-instance admission,
lifetime, timeout and token capacity use the existing DB02 runtime policy. The 24h hard cap is
non-adjustable upward. The current deployment requires no new server or other compute provider.

Deployment verification checks Worker Diagnosis HTML, identity endpoint, Google provider and the
unauthenticated admin gate; a real administrator login and token/MCP live test must be conducted
with actual credentials after deployment. No production credentials are created by tests.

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
