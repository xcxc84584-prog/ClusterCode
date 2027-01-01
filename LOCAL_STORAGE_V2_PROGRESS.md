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
