# Local storage V1 — API expansion and implementation

Browser-only; no Cloud Trans, Cloud Sync, R2, Railway or new database migration.
The browser composition boundary is UI -> client/model -> client/data. The
existing room/agent stores remain UI projections; mutation notifications are
converted to independently addressable records, including attachments. The
browser build and import checker explicitly include those public modules.

## Contract
- Each verified principal has a separate IndexedDB database. Static preview
  has its own scope. UUIDs are used for newly persisted rooms/messages/files.
- A staged edit is DIRTY, a write in progress is WRITING, and only IndexedDB
  transaction completion means SAVED. Failed writes remain pending. A sudden
  browser kill before commit can lose staged edits; IndexedDB is not a backup.
- The data plane uses native Web Streams, bounded block digests and pull-based
  reading. Blob digest v1 is SHA-256 over fixed 1 MiB block hashes plus size,
  not the conventional raw-file SHA-256. ZIP reuses the shared reader.
- Object refs, immutable values, content-addressed Blobs, revisions and
  metadata share a short IndexedDB transaction with generation CAS. Reversible
  record-level deltas preserve old content. The newest FULL checkpoint is a
  manifest of content-addressed records; old full manifests are replaced,
  while retained history is still reconstructible. Branch conflicts preserve
  both heads; archive only prunes unreachable history at a successful checkpoint.
- Restores create a new revision. TIME selects the retained FULL checkpoint
  (currently one per local workspace); HASH supports a unique prefix or full ID.
  When restoring a message, relevant file refs accompany it. Use workspace
  restore for broader dependencies. Individual removal of an owned attachment
  through restore is rejected; restore its owning message instead.
- Versions are batched at the configured flush interval; drafts may coalesce.
  Physical storage size is browser-estimated; SIZE is encoded version metadata
  bytes, not a billing measurement. No user files are automatically deleted
  just because the browser quota is low.

## User Diagnosis (plain text)
```
version list 100
version files HASH abcd1234
version files TIME "2026-12-31 14:30:00"
version restore HASH "chat/<room>/files/<file>" abcd1234
version restore HASH "chat/<room>/files/<file>" abcd1234 -Confirm
version restore TIME "*" "2026-12-31 14:30:00"
version restore TIME "*" "2026-12-31 14:30:00" -Confirm
version branch list
version branch select <id> -Confirm
version branch archive <id> -Confirm
version branch recover <id> -Confirm
version verify
storage status
storage usage
storage verify
```
The CLI works with the current verified User identity, not admin/agent mode.
A new authenticated page requires online identity verification; open verified
pages can continue local writes offline. The static preview has no auth server.
The CLI status is for its own local connection; it cannot read another tab's
uncommitted in-memory queue.

Parameters are registered in the existing runtime policy: localFlushMs (100),
localSnapshotEvery (32), localStorageWarningPercent (80). Config updates are
received on reconnect through existing public policy polling. Reset applies to
configuration, not local user data.

## Verification and open work
Node tests cover reversible branches, canonical values, Blob integrity and
native stream cancellation. Chromium regression covers real IndexedDB,
cross-connection CAS branches, restore, reopening, principal isolation and
production chat reload. Browser binary is unavailable in the local executor;
the Chromium CI job must verify it. Full historical verification/compaction
currently scans retained metadata; startup hydrates existing chat projections.
Large-history paging/hydration, resource tuning and R01–R12 full audit remain
subject to the later review/optimization phases. No merge/deployment requested.

Restore confirmation is tied to the exact preview HASH and storage generation; a concurrent commit requires a fresh preview. Agent presence changes require workspace restore. Unsupported/cyclic values fail before staging. Temporary transaction failures retry up to three times; quota/integrity failures retain pending changes and expose a manual retry. Other tabs receive a HEAD-change notification, not an automatic overwrite. Unsaved RAM is not guaranteed after browser termination.

### Round 2
- A verified HttpOnly server session remains the only authentication authority. The device stores a non-secret current-principal hint (ID/type); it is cleared or replaced on verified expiry, logout and identity changes. It cannot authorize opening another principal's IndexedDB. Temporary transport failures do not rotate accounts. Active blacklist identities are not converted into guests.
- Same-HEAD ordinary commits read only modified object keys. Conflict/checkpoint paths still read the complete reference tree and use the generation CAS. Revision traversal stops at a common ancestor; full integrity verification remains explicit.
- Chat bootstrap reads agent records and a lightweight room index, then the active room only. Unvisited room payloads are read on navigation; saved inactive rooms are evicted from memory using the centrally configurable localRoomCacheLimit (default 4), except for active, busy and still-loading rooms. A single selected room is still loaded in full. A changed external HEAD requires reload rather than combining incompatible projections.
- Checkpoint GC traverses reachable revision/value hashes without loading every payload into an array. The archived branch tree is pruned only at a completed checkpoint, and reachable values/blobs remain intact.
- `storage status` reports committed HEAD/generation/counts and live responses from other same-account tabs. No response is unknown, not proof that all queues are empty. `storage usage` separately reports logical blob/value bytes and the browser-origin quota estimate; it does not claim exact physical database size.
- Cancellation is checked during version reads, reconstruction, verify and before the final atomic restore/branch write. Once a write is submitted, its result is not cancelled or rolled back by the CLI. Binary Data Stream accepts only ArrayBuffer and ArrayBuffer views (normalized to Uint8Array), plus Blob sources.

Batch room deletion plans from owned path indexes only; pending loads are invalidated before deleting the projection. The CLI can cancel while waiting for identity resolution and still reports a restore/branch commit that finishes after cancellation.


### Round 3
- The latest FULL manifest now occupies a dedicated metadata key. Ordinary
  commits read/write a compact descriptor; preexisting inline manifests are
  read compatibly and relocated atomically on the next successful mutation.
- Checkpoints do not traverse retained history unless archived branches are
  retired. The explicit verify command still checks payloads and the main
  revision chain back to its empty root. Retired branches trigger reachability
  GC, retaining all values still needed by surviving versions.
- Content-addressed values and blobs are inserted only when absent. Reads
  fetch encoded values in bounded batches; a selected room still materializes
  its entire payload.
- `version list 50 -Before <HASH>` continues after a version (unique prefix
  or full hash), ordered by TIME and HASH descending, including tied times.
  If the cursor was garbage-collected, obtain a fresh first page.
