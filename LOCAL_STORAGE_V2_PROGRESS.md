# Local Storage V2 — implementation checkpoint 1

Base: `dd5bb9348bd780f03c00fff270b519a5afb73570` (main, PR #55).
Target: ClusterCode_Local_Storage_V2_50PRD.md (V2.1, A01–A50).
This is a **draft engineering checkpoint**, not a release or completion of the 50PRD.

## Decision and boundaries

- A07 clarification (2027-01-02): switching MAIN/SUB requires the identities of **all members of that logical file only**. Do not require unrelated sibling files. Ordinary Folder editing and permanent deletion retain their separate A09/A14 scopes.
- The new account permission disclosure follows the supplied local-device row. It contains no cloud synchronization or forced cloud synchronization controls. Existing unrelated account views are retained.
- New operations are entirely browser-local. No cloud provider, cloud sync, remote identity or remote job is added. The existing account/auth/backend infrastructure is not reset or removed.
- A storage capability must not be advertised until it works; local quota limits, backup jobs, and editor identity prompts are not exposed as nonfunctional UI.

## Storage changes

- Reuse the per-principal `cluster-code.local.v1.<scope>` IndexedDB database, upgrading schema from 1 to 2 in place. Add only `blockData`. Existing `objects`, `values`, `blobs`, `versions`, and `metadata` are retained.
- New immutable canonical encoded values and Blob/File payloads are stored as a red-black bulk-built Piece Tree manifest with binary Data stored independently. For text MIME types, cut at 512,000 bytes while preserving valid UTF-8 boundaries; binary ranges use up to 1,000,000 bytes. Each Head includes a unique UUID, SHA-256 Data Hash, SHA-256 HeadHash, valid/dirty, resume, parserIndex and extension. Tree nodes carry subtree byte lengths and recursively hashed child identities.
- Original V1 object hashes and version chains are unchanged. V1 records already on disk remain readable; new content is written in the new format without duplicating the original payload. The existing DB generation CAS atomically publishes the new payload/data/tree and version references. Unreachable immutable trees and their data are removed by the existing checkpoint GC, not by a standalone deletion mechanism.
- `readBlobRange` reads only intersecting physical blocks. The current verifier validates the entire metadata tree first, so partial reads are **not** claimed to be O(log n) overall. Current canonical JSON record reads still assemble the full selected record. Dynamic insert/delete/rebalance and fixed-version logical member trees remain S1/S2 follow-up work.
- V2 schema is forward-upgrade only: do not run the old V1 application against a V2 upgraded database. Do not delete/recreate the user's database to roll back; a downgrade/export procedure has not yet been implemented.

## Mount and UI

- The authorized directory handle is persisted under account-scoped metadata. Mount creates a dedicated `ClusterCode-<UUID>/mount.json` marker, verifies it before publication, and validates it on every reopen or recovery. It does not overwrite existing files or adopt arbitrary directories. A concurrent first mount uses an IndexedDB CAS; an abandoned dedicated marker directory may remain if the commit fails.
- Startup/focus checks `queryPermission`. An atomic metadata claim gives at most one permission-recovery prompt across same-principal tabs per permission-loss episode; successful verified recovery clears the claim. Actual permission requests require a user's click. Permission loss/unsupported browsers do not prevent ordinary IndexedDB operations.
- Account Data → Access → Storage & backup: collapsible card with local folder, mount status, and real mount/recovery action, no new cloud control. Account Data → Usage: existing logical payload measurement and separate browser-origin quota estimate, not a false exact physical-account measurement. A configured/enforced capacity remains pending LRF implementation.
- New labels cover all six existing locales. Existing theme tokens, account routing and responsive layout are reused.

## Implemented CLI

```
storage local status
storage local usage
storage local verify
storage local list "cluster/local/chat/"
storage local mount status
```

Existing `storage status|usage|verify` remain aliases to the same business path. `list` returns existing committed logical record paths under the virtual namespace without loading file payloads. New `file`, `identity`, `chain`, `backup`, and `recover` subcommands are not stubbed or represented as available.

## PRD coverage and next steps

| PRD | Actual checkpoint status |
|---|---|
| 01–05, 20, 21, 23 | Partial: immutable block protocol, initial red-black tree, decimal splitting, both hashes, subtree lengths/hash, transactional publication, partial binary read; no dynamic Piece Tree edits/Head mutation yet. |
| 06–09, 12 | Pending S2: persistent per-member identity, fixed reference SUB files, scoped A07, long lock, 10-second freeze/deny/handoff UI, conflict Dirty protection. |
| 10–19, 22, 24–29 | Pending new version/member/commit/Delta Meter/retention/recovery/parser contracts. Existing V1 historical versions continue to work; they are not A10–29 implementation. |
| 30–42, 44–49 | Pending physical Full/Diff, metering, backup retention, restore/tasks, strict chronological LRF and independent eviction pool. No data is evicted by this checkpoint. |
| 43, 50 | Partial: IndexedDB remains authority; persistent verified mount, permission prompt claim, local-only UI. Backup and LRF dependency-specific recovery require the actual future Data pools. |

Next implementation sequence: dynamic Piece Tree editing and stable logical member references; S2 identities and handoff UI (A07 scope as decided); atomic member version chain and persistent pending commits; backups/LRF/recovery; all remaining CLI/parser and tests. Do not merge this draft as a completed V2 delivery.

## Verification

- Node tests: block sizes, UTF-8, subtree balance, corrupt Head/Data rejection, missing data, range read, path validation, and fake Folder permission lifecycle.
- Fake IndexedDB local smoke: in-place V1 schema upgrade, legacy/new mixed reads, block Data ranges, commit, full integrity verification and GC. This mock is not a substitute for browser persistence and OS permissions; no product dependency was introduced.
- Browser regression source: migration, range/GC, OPFS handle structured cloning, prompt CAS, responsive account disclosure. Actual Chromium binary is missing in the executor and Playwright CDN download is denied (403); GitHub CI is required to execute browser tests. Real native folder picker and denied/recovery flow still need an interactive supported desktop browser.

## Checkpoint 2 — managed local editor and member identities

- Schema 3 adds `managedFiles`, `memberVersions`, `memberWork` and an account-local persistent browser device ID; schema 1/2 data is not removed. All document metadata and MAIN projection transitions share the existing IndexedDB generation CAS. Legacy bulk restore, branch selection and writes cannot change a managed projection without the member path; stale legacy branch commits carry forward the current managed MAIN.
- In the existing Editor workspace, standalone UTF-8 text documents under `cluster/local/documents/` (2 MiB per candidate) have an independent MAIN and creation-ordered SUB list, persistent private Dirty work, and explicit commit. SUB creation pins the exact source version without copying Data. Each member has a hash-verified sequence of before/after value references; history reads do not move the HEAD. Restore appends a new version. A07 requires all members of that one logical document; neighboring documents are excluded. If the new holder advances the old base, the former holder's persisted conflicting work is converted atomically to a separate SUB with its original source reference.
- Ordinary handoff: persistent 10-second deadline, current holder may reject; requester may advance only after deadline, with a durable TRANSFERRING state and authenticated content validation before granting a newer epoch. Both selected editor windows display a centered freeze overlay; unrelated application navigation stays available. Browser Web Locks plus sessionStorage preserve the editor's session across normal reload and avoid reuse by cloned live tabs. Without Web Locks the safer fallback creates a fresh session; no cross-browser/profile/device lock guarantee. If requester disappears during the pending/transfer phase, the request may expire after a further 60 seconds (explicit implementation default, not a PRD-confirmed retention setting). A 24-hour maximum long lock is available through the user Diagnosis CLI, bound to the current account-local browser device; other sessions cannot acquire while locked, and the same device may explicitly unlock. No automatic renewal.
- Text updates now splice immutable physical Data slices and preserve unchanged Block keys, with a UTF-8-aware prefix/suffix byte comparison. The red-black tree metadata is rebuilt in O(piece count); this is not a fully logarithmic dynamic insertion/deletion tree. The bounded standalone text editor currently compares full input bytes, not a streaming large-file editor. GC considers all retained tree references and member versions/work before removing shared Data.
- Additional implemented User Diagnosis CLI commands (in addition to the preceding checkpoint):
  - `storage local document create <path>` (standalone text document); `info <path>`, `read <path> [-Sub ID] [-Version ID]`, `write <path> -Input "text" -Base ID [-Sub ID]`, `pending <path> [-Sub ID]`, `commit <path> [-Sub ID]`.
  - `storage local file list|info|create <path> [-Sub ID]`, `file switch <path> <MemberID>`; `storage local identity [path] [-Sub ID]`, `identity device`, `identity acquire|release|unlock <path> [-Sub ID]`, `identity requests|locks`, `identity reject|cancel|advance <RequestID>`, `identity lock <path> -Device ID -Hours N [-Sub ID]`, `identity folder <path>` (query only).
  - `storage local version list <path> [-Sub ID]`, `version show|restore <path> <VersionID> [-Sub ID]`. Legacy root `version` retains original V1 history semantics. CLI maintains a stable session for its terminal lifetime; a pending CLI request is completed with explicit `identity advance` after the countdown. No external or cloud commands.
- Coverage: A05, A06–08 and A12–13 substantial managed-document implementation; A09 only derived Folder access query (no structural mutation/atomic Folder acquire). A11 manual commit and persisted Dirty working buffers implemented, but not 1 MB aggregate auto-commit or Delta Meter. Remaining A10, A14–19, A21–29, A30–49, and the dependency-aware recovery portion of A50 are not complete. Existing chat/source/attachment editors have not yet migrated to member-aware storage; they keep functioning under the V1 compatible projection. No cloud implementation, no merge, no deployment.
- Regression: deterministic fake IndexedDB tests exercise exact A07 boundary with unrelated file held by another window, 10-second rejection/handoff, persistent deadline on reconnect, stale epoch, fixed-source COW and reference-aware GC, Dirty recovery, independent history/restore, long lock and CLI. Chromium tests exercise production editor via two same-principal tabs, reload during countdown, actual freeze controls, SUB recovery; CI must execute these because executor Chromium launcher lacks its executable.

## Checkpoint 3 — large-file windows and unified logical delta meter

- UTF-8 documents can be imported from a browser File without the previous 2 MiB document restriction. Validation and initial splitting use bounded byte chunks. The browser editor displays a 128,000-byte window, supports preceding/next window, direct byte-offset navigation, import and export, and preserves UTF-8 code-point/CRLF boundaries. Browser text input is normalized only for display; an edit maps the minimal changed text back to the original byte range, preserving unrelated CRLF/BOM/UTF-8. A window may grow to at most 512,000 bytes; navigate before editing additional ranges. No hard 20 MB file cap; actual browser quota and import transaction resources determine the maximum.
- New managed documents store a `tree-blob` value pointing to an immutable tree identifier authenticated by its type, length and root hash. Existing schema-3 legacy blob digests remain readable; a range modification writes a new tree-blob without rehashing all old Data. Range read and stage never load the entire document. New Data is verified before publication; inherited immutable Block availability and metadata are checked, and accessed Data is hash-verified. Full integrity verification explicitly scans all referenced Data. Red-black metadata is still bulk rebuilt in O(piece count), and metadata verification walks the tree; this is not claimed to implement fully logarithmic mutation.
- The editor saves each working range (using an exact immutable value token and member identity), commits whole candidate roots atomically, and supports local export via writable stream / browser download fallback. A stale range rejects rather than applying edits to unrelated bytes. Explicit whole-text CLI replacement remains limited to 2 MiB; large content uses range commands.
- A11/A25/A46: unified Delta Meter counts forward/reverse Data intervals, shallow tree descriptors and persistent Head descriptors, excluding unchanged shared slice bytes and duplicate physical writes. Persisted per-member and account committed counters are decimal strings (BigInt arithmetic); pending derives from net work manifests. After aggregate device/account **managed-document** Pending exceeds 1,000,000 bytes, eligible working revisions are committed through the existing identity/CAS path; unavailable or stale work remains pending. Any other-window automatic commit preserves the immutable value token for a subsequent edit. On startup, eligible persisted pending work is checked. The meter excludes still-unmigrated V1 chat storage and pre-checkpoint historical totals, and does not attempt to represent role-only or SUB-reference-only creation as a full payload change.
- A24/A26: the same meter creates a member jump snapshot at the 256,000,000-byte boundary. Snapshot records pin the version/value/manifest/root reference and move the baseline in the same successful transaction; no duplicate Data. The 128/512 MB backup threshold decision is available but physical backup jobs are a separate implementation.
- New CLI: `storage local read <path> -Start <byte> -Bytes <n> [-Version ID] [-Sub ID]`, `storage local write <path> -Start <byte> -Bytes <n> -Input "text" -Base <version> [-Sub ID]`, `storage local pending`, `storage local commit` (current terminal's identities), `storage local meter`, `storage local threshold`, `storage local snapshot list <path> [-Sub ID]`. Range reads show actual aligned byte range; a large default read returns the first window rather than flooding the terminal. Export never silently downloads only a page.
- Verified deterministic IndexedDB regression: real 22+ MB UTF-8 input, two distant edits, fixed SUB, exact byte export, bounded physical reads (128,006 bytes per range request), persisted Dirty reopen, 400/350/300 kB aggregate threshold, once-only committed counters, simulated just-below-threshold snapshot and actual increment. Browser regression imports a 22 MB text file, changes two windows, commits and reloads. Real browser CI required; executor browser binary unavailable.
- A10/A22 remains partial: independent member commits succeed separately and errors retain durable work, but per-Block partially successful mixed-root retry is not yet a feature. History boundary truncation, true deletion, all-source File Parser, complete backup/restore/LRF system and chat migration still need implementation.

## Checkpoint 4 — physical local maintenance

- IndexedDB schema 4 adds a Block residency/access ledger and backup catalog. Upgrade reconstructs ledger metadata from existing tree references in place; old unknown access time is zero with stable UUID tie-break, never an invented historical timestamp. Legacy V1 unsplit blobs remain readable. Normal accessed Data records persist recency, and LRF orders eligible resident Blob Data by **time only**; no frequency/size weights. The canonical encoded-value metadata pool remains resident so version pointers and encoded references can still resolve with Folder unavailable.
- A19/A47–50: Account Data → Usage has separately labeled local logical data, split-block resident bytes, decimal MB configured cap, evicted bytes, valid backup size and browser-origin estimate. CLI `storage local cache status|capacity [auto|bytes|MB|GB]`, `cache lrf status`, `cache clean <N>day [-Confirm]` (preview by default). Hit-rate condition/AND cleanup is not implemented. Configured split-block capacity and browser estimate run preflight; actual quota errors trigger a safe LRF retry. The pool is `blocks/` under the verified mount, with immutable Block key file names. Write, close and independently read/hash-verify before atomically relocating a Block in IDB. Recheck exact oldest candidate, access count and immutable data identity at publication. Missing permission or failed write/verification leaves the resident Data untouched. On-demand reads verify Folder Data and do not force recaching or another eviction.
- Metadata overhead and legacy unsplit records are not included in the exact split-block capacity; the browser quota estimate is displayed separately. If a single import's new write bytes exceed the configured cap, it currently fails safely rather than performing an unbounded streaming spill transaction. External orphaned Block files from interrupted publication or retired references are retained pending safe pool sweep. OPFS and native mounted Folder share the same data path, but native OS permission prompts depend on actual browser support.
- A30–36, A44–46: independent verified local `backups/full/<id>/` and `backups/diff/<id>/` pools, separate from evicted `blocks/`. Backup capture uses one IndexedDB transaction to fix the managed-file/member set, version references and optional Dirty work; these refs remain pinned while copying. Physical backup manifests contain independently verifiable tree metadata, fixed source-version references, checksums and Data blocks. Diff contains all required differences against its latest valid Full, not the preceding Diff; verify uses only the physical target and Full, not live Data. Full publication advances both baselines; Diff advances only its baseline to the captured counter. Failed/incomplete work does not advance baselines. Automatic backup checks committed logical delta thresholds (128/512 MB, Full priority) on commit and valid mount/reopen; no time-triggered backups.
- Retention defaults to 500 MB of valid backup bytes, supports days and group count, removes old groups together with dependent Diffs and old Diffs of latest group, protects latest valid Full plus latest valid Diff even over cap. Verify uses persisted expiring read pins; deletion rejects active readers and Full dependencies of active backup captures. Failed deletions remain DELETING, retry explicitly. Before deleting an old Full, verify the newest recoverable set. A physical backup is not encrypted; current implementation uses the authorized mounted Folder only, and does not yet implement alternate destinations or after-IDB-loss catalog import.
- CLI: `storage local backup full|diff [-IncludeDirty]`, `backup list|status|info <ID>|verify <ID>`, `backup retention [500MB 30day 3group]`, `backup clean [-Confirm]`, `backup delete <ID> -Confirm`. Manual backup defaults to effective managed-document versions; Dirty is included as separate work with its base. Legacy chat backup/meter migration, exact-set restore/job resume, five-level recovery, true deletion and boundary history pruning are still pending. No cloud provider, sync or remote data transfer was added.
- New tests: strict oldest order, physical corruption/disk failure/permission loss fencing, real Folder pool contract, independent Full/Diff relative to the original Full, capture during concurrent update, optional Dirty, failed baseline, retention protection. GitHub Chromium now also tests actual OPFS physical pools + IndexedDB (permission state injected rather than native dialog), and the preceding 22 MB editor regression already passed CI.

### Non-destructive recovery follow-up

- `storage local backup restore <ID>` now returns a verified, read-only comparison of the current managed-file set and backup target (added/missing, extra, changed, unchanged); it intentionally does not accept a destructive `-Confirm` yet.
- `storage local backup extract <ID> <sourcePath> -To <newPath> [-Sub ID]` recovers one independently validated backup member into a **new** managed UTF-8 document. The selected fixed Piece Tree and every required physical Data block are checked; the source may be Full or Diff+Full, including where the original IDB Data was evicted. No active file is overwritten, no old identity or source history is impersonated, and imported Data is split into new immutable blocks. This is safer extraction, not the exact-set, history-preserving incremental restore/task system of A37–41.
- A follow-up automatic backup threshold check occurs after a successful backup, to account for commits made during its capture. Candidate tree publication additionally checks inherited Block ledger key/hash/size and physical availability before advancing HEAD.

## Integrated follow-up — dynamic tree, account-local migration, restore and maintenance

This checkpoint supersedes the corresponding limitations listed above; it remains exclusively local storage. Existing IAM, Pages and Worker deployment infrastructure is unchanged; no SQL migration or cloud storage resource is required.

- **Piece Tree:** red-black split/join rebalances by path copying, preserves immutable pieces and prior tree hashes, and authenticates keyed range-read paths and the sibling descriptors used for offsets. In a 2,048-piece fixture one interior edit recomputed 71 node hashes and retained 30 new nodes; one-byte range read checked 23 descriptors and read one physical block. 300 deterministic randomized edits were checked against exact bytes and independent full red-black validation. Old schema-2 manifests remain readable. This improves tree mutation and range validation, not the entire persistence transaction: fresh manifests are fully audited before edits, structured-clone serialization and some reference/meter checks still walk O(n) metadata.
- **Existing chat:** the original per-account global version graph remains authoritative for existing chat/agent/attachment records; record-by-record migration converts legacy immutable values/Blobs into V2 blocks while retaining hashes, room/message IDs, MIME, File metadata and history. Migration is bounded, asynchronous after hydration and does not require clearing IndexedDB. New chat changes enter the unified committed logical-delta meter and backup threshold logic. Historical pre-upgrade usage is not fabricated. Existing chat branches remain separate from managed document member/identity semantics.
- **Restore:** new backup manifests are independently SHA-256-verified, include effective file history and necessary fixed source versions, current legacy chat projections and retained legacy DAG. Full/Diff retains independent physical data with the original Full as base. Confirmed restore compares the exact file set, appends a version for changed existing managed members and retains earlier history; additional documents are tombstoned, not immediately physically removed. Legacy projection restore preserves old and imported revision DAGs. Each managed-file publication and task progress update is one transaction; stale plan/identity/long lock failures do not repeat successful items or overwrite intervening confirmed edits. Durable per-item progress and retry/cancel commands are available; browser execution resumes while the application is open, not when completely closed.
- **Maintenance:** verified boundary snapshots permit precise retained-history pruning without deleting pinned source references. Permanent deletion requires all affected file identities; orphan collection rechecks live, retained-history, pending, fixed and backup pins and races in the publish transaction. External deletion reservations prevent a new block publication from racing deletion. Recovered/adopted old Folder physical cleanup requires separate explicit authorization. Expiry processing is single-flight on startup/focus with backoff and defers unavailable identities. Transient physical I/O failures retry only the failing block, rather than blindly retrying permanent permission/hash errors. Independent anchor-delimited changes may publish only a fully deep-verified legal mixed root; failed gaps remain Dirty and retry against that new base without double counting. If a mixed root is not safe, the original HEAD and pending work remain unchanged.
- **Disaster recovery:** new mount markers and physical backup manifests bind to the local account scope. From Account Data → Access → Storage & backup, use the second (history/rebuild) icon to select the existing dedicated ClusterCode folder after IndexedDB loss. Valid Full/Diff manifests are scanned and the catalog rebuilt; invalid entries are reported and do not become valid backups or authorize cleanup. Use the restore preview and confirmation commands to recover the actual dataset. An older ownerless checkpoint directory cannot be adopted after total IDB loss without proof of scope. Data not captured in a valid surviving backup cannot be reconstructed automatically.
- **Multi-level recovery:** L1 validates/repairs exact existing immutable data and ledger; L2 searches verified same-key LRF or exact-hash local data; L3 may retrieve exact version records, encoded values, manifests and Data from valid physical backups. Recovery verifies expected identity/digests, preserves corrupt originals in local evidence records, and fences replacements with a generation CAS. L4 requires an explicit confirmed historical restore through the normal document editing identity. L5 retains forensic evidence and reports manual review; there is no automatic AI corruption repair or guessed replacement bytes.

### Added CLI examples (run in the existing Diagnosis terminal)

```powershell
storage local backup list
storage local backup catalog rebuild
storage local backup restore <id>
storage local backup restore <id> -Confirm
storage local backup tasks
storage local backup retry <taskId>
storage local backup cancel <taskId> -Confirm
storage local recover -List
storage local recover "cluster/local/documents/a.txt" -Auto
storage local recover "cluster/local/documents/a.txt" -Node <blockKey>
storage local recover "cluster/local/documents/a.txt" -Version <versionId> -Confirm
storage local history clean "cluster/local/documents/a.txt" <retainedVersion>
storage local history clean "cluster/local/documents/a.txt" <retainedVersion> -Confirm
storage local trash list
storage local trash mark "cluster/local/documents/a.txt" -Confirm
storage local trash restore "cluster/local/documents/a.txt" -Confirm
storage local delete "cluster/local/documents/a.txt" -All -Confirm
storage local gc
storage local gc -Confirm
```

The historical and permanent delete commands still require appropriate editing identities. GC does not erase independent physical backups. Native OS permission dialogs require supported devices and explicit user interaction. Tests use deterministic fake-IDB, Chromium IndexedDB/OPFS integration, and existing GitHub CI; device-native OS prompts and catastrophic disk/media loss are not simulated as successful real-device tests.

The original 50PRD also describes further parser/content-format capabilities, Folder identity arbitration, hit-rate-based cache policy and arbitrary format-dependent mixed-root partial publication. Do not interpret this follow-up as proof that every unrelated A01–A50 edge case is implemented or all system-wide transaction costs are logarithmic.

## Four logical responsibilities — Fold rebinding

IndexedDB remains the only authority for live document heads and the account's
committed increment counter. Existing Piece Tree and document identity code is
not replaced. The responsibilities are:

- Data: immutable Block and version/manifest identities.
- Location: resident IndexedDB, verified LRF primary and alternate physical
  locations, then exact independently verified backup Data. The binding token
  fences writes; persisted physical locations are indexed by stable mount ID.
- Work: Dirty pointers, existing incremental commits, pending recovery. A
  failure to load a block is not an empty document or a version rollback.
- Backup: a fixed capture, independent per-Fold catalog and committed counter
  baseline; partial records never qualify as a Full/Diff base.

New/rebound Fold backups default to `account-latest` (manifest schema 3).
The fixed capture includes the latest member checkpoints, current legacy
projection, and Dirty work. Historical Data beyond this scope are not read.
Fixed SUB source version identity can be retained as metadata when its old
Data are not in the latest capture. Restoring from this checkpoint after IDB
loss creates a truthful history boundary; it cannot recreate omitted history.
Re-selecting a previously authorized Fold does not move any live head. Choose
its existing dedicated directory to reattach after an explicit detach.

A missing source block contributes to the manifest's `missing` list with
Key, Hash, size and available source/error details. Other blocks are written
and reread independently. A verified `PARTIAL` archive can provide exact
blocks or extract a fully readable member; account-wide restore is refused.
Physical write/manifest verification failure is still FAILED, with no baseline
advance. Transfer only evicts/rehomes covered Data after a VALID backup.
Previously committed history and old Fold archives are not removed on rebind.
Partial records are kept outside normal Full/Diff rotation and count toward
the active Fold's physical usage. Inspect and retry through Diagnosis.

```
storage local backup full
storage local backup full -Latest
storage local backup full -History -IncludeDirty
storage local backup status
storage local backup list
storage local backup info <id>
storage local backup verify <id>
```

`-History` is an explicit request for retained history; it can be incomplete
if historical sources are unavailable. The 128/256/512 MB thresholds remain;
only the Full and Diff baselines are derived per Fold. The UI folder verification reports backup coverage. The global live/history
audit remains a separate Diagnosis operation. If a legacy pending flush fails,
the durable IndexedDB checkpoint can still be backed up, but the operation
reports unsaved work and does not evict any data.
