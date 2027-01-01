# ClusterCode P0 BACKPRESSURE incident / repair review

Baseline: main at `f6c046490d544db70a4e186f4de3ed89796c3522`. Scope: repair PR only, no merge, no deployment, no production SQL changes or destructive command replay.

## Observed evidence (production, read only)

At 2027-01-01 08:47:54.607 Asia/Taipei, the given trace `6d434767-3a98-46b7-810b-e9aa30d02199` returned five Cloudflare Observability events:

| Order (inner → outer) | Observed event |
|---|---|
| 1 | provider.operation: neon / database.identity / BACKPRESSURE / rejected / 0 ms |
| 2 | fabric.result: database.control.get / database / BACKPRESSURE / failed / 0 ms |
| 3 | fabric.result: iam.oauth.begin / iam / BACKPRESSURE / failed / 0 ms |
| 4 | iam.request.failed: DISPATCH / BACKPRESSURE / HTTP 429 |
| 5 | provider.operation: cloudflare / edge.runtime / rejected |

Request was POST /api/auth/google/start, production version 17c365bf-2148-4eb5-8a01-c2e7a04f1f11. This establishes rejection in the shared identity provider/routing path, rather than ingress rate-limit rejection, a Google API request, or invalid login credentials. Existing logs did not distinguish node saturation, open circuit, or half-open drain. Therefore the **exact preceding trigger of the circuit is not proved**. The dashboard showed 526 error events within one hour, not 526 distinct failed requests.

## Code-confirmed defects and corrections

- Long-lived Worker runtime counters in Fabric, identity routing, supplier observation, Diagnosis ingress, and storage fairness previously relied on finally. Interrupted edge invocations can strand accounting. Edge logical permits now have bounded lifetime, identity-safe release and expiry; retiring the permit never asserts database rollback, object deletion, or task completion. Late outcomes are fenced and unresolved writes remain unknown. Non-edge operations retain ordinary settlement-based admission.
- Nested same-owner Fabric calls no longer acquire the same root slot again. A private live capability can be borrowed by one child at a time; parallel sibling calls acquire additional permits and independent requests cannot bypass admission using the same Trace ID.
- Core identity receives a reserved fraction of the existing IAM/DB admission budget; storage job/usage/delete control calls retain slots at the storage port. No overall configured concurrency limit is increased. Background observation/storage-control failure cannot poison the edge identity circuit. Recovery is single-probe, finite, read-only before an edge mutation, without retrying prior unknown mutations.
- A storage operation consults one current authority snapshot, including concurrent R2 metadata/object work. No global stale authorization cache or cross-invocation I/O promise. Provider observations are tagged with the actual selected registered provider ID.
- Confirmed deletion commits existing DB tombstones, exact plan, metadata and durable job; the edge does not replay object deletes in the request. It reports pending_objects truthfully. Existing lease-protected jobs perform bounded object cleanup (edge fallback small batches; Railway full batches). Failed/unknown object operations retain checkpoint and back off; job claims honor next retry time. A job whose device acknowledgments arrived early is not falsely stuck in pending_devices.
- Storage Neon requests honor the caller deadline and signal per SQL statement, as IAM already does. Timeout/unknown outcome cannot be treated as successful or grounds to blindly repeat the write. No database connection/transaction is shared across Worker invocations.
- Client 429 cooldown is scoped to account and bulk/control lane; Retry-After and trace remain visible. Record outbox attempt state is durably attached to the journal token with CAS, never overwrites newer edits or ACKs unsent data. Retry cap preserves the pending record; explicit sync flush can retry after the cooldown. Block operations retry the same persisted operation ID only. Deletion plan is preserved across a rejected/unknown confirmation; local erasure occurs only after authoritative cloud commit response.
- IAM transient pressure does not invalidate a blacklist fence or create a guest without authoritative null. Session read retries are bounded; stale prior verified identity can locate the same document's local **read-only** Diagnosis records after a transient failure, not authorize cloud operations. Cold boot still requires confirmed identity before opening any account store. Existing mounted local workspace continues to function; cloud failures are separate.
- Log cause, active/limit, Retry-After and trace distinguish ingress rate, Fabric saturation, node admission, circuit open/half-open/recovery drain, and per-account storage pressure. No cookies, credentials, SQL contents or principal IDs added to edge error logs.

## R01–R14 verification

| Rule | Review / acceptance |
|---|---|
| R01 | Reuse existing Fabric, router, gateway and durable storage job runner; one shared logical admission primitive and per-operation control snapshot. |
| R02 | Five historical trace events verified; safe new cause and capacity metadata, trace propagation and CLI display. |
| R03 | Tests for saturated ordinary lane, reserved IAM slot, expired edge lease, durable retry and parallel sibling admission; synthetic only, no production load test. |
| R04 | Architecture check, exact dependency tree, no bypass of Registry or authority adapter. |
| R05 | Existing runtime policy remains authoritative; safety horizon and edge batch ceiling are named internal constants, no new unregistered user-tunable parameter. |
| R06 | No layout redesign; existing notices and CLI report pressure/trace, local read scope only after current-document verification. |
| R07 | Existing Neon and R2 adapters and registered provider IDs retained; no external service added; Railway maintenance remains compatible. |
| R08 | Shared node admission/circuit isolated from background side effects; physical DB02 still one authoritative node; no unsafe replica or write failover. |
| R09 | Durable pending local journal and read-only same-document scope preserved, unknown writes reconciled by ID; no cold unverified account access. |
| R10 | No new public API, no new commands. Existing error/log contract fields and command tree remain; actual selected provider ID observed. |
| R11 | Existing reset and policy authority unchanged; fresh control snapshot per operation and no global stale grants. |
| R12 | Idempotent logical permit release and expired permit accounting, bounded edge cleanup, durable job lease fence, no force delete or production cleanup. |
| R13 | Preserve explicit delete confirmation, exact paths, account isolation, tombstone/reference safety, quarantine unknown outcomes. |
| R14 | Bounded actual concurrent workers and small edge fallback chunks; no increased global cap or unverified throughput claims. |

## Verification and remaining limits

Regression tests cover actual HTTP IAM entry, nested Fabric and independent admission, reserved traffic, abandoned half-open recovery, 429 Retry-After, durable outbox caps, edge delete deferral, retry checkpoint, and disposable PostgreSQL job claim/save fences. Run npm test, architecture check and build. Existing browser and PostgreSQL CI still required; real device, provider saturation, cross-device deletion outcomes and production trace after rollout cannot be validated before authorized deployment. The original failed delete is not replayed; inspect its job/tombstones before deciding whether another operation is needed.

No schema migration is required; job retry timestamps are optional JSON checkpoint fields and claim/save queries use existing tables. No secrets/configuration changes. Do not merge/deploy automatically.
