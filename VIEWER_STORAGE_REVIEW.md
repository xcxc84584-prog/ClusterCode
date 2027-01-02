# Viewer / local Storage follow-up (R01–R15)
Base: main 3a04cbdf4475b8d6ded9426d8e1887a9b20d289c (#57). No deployment or cloud change.

## Design
The Chat/Code/module toolbar remains. Code returns to the original empty workspace;
the independent editor renderer and CSS are removed. The existing Markdown Viewer
uses a scoped attachment-document handle from the Chat model, not the IDB,
Piece Tree, or lease implementation. All member transitions call the same
managed document API as the Diagnosis CLI. The stable document path uses the
attachment UUID rather than a mutable filename/room. No editing before a grant;
the backend fences stale identity epochs and stale immutable windows. On
close, drain staged work and release a normal lease; long locks remain explicit.
Pending requests use the existing ten-second persisted handoff and scoped overlay.
On denial, the user can request again or create a fixed-reference SUB.
Initial import uses the existing bounded UTF-8 split. Existing attached bytes remain
in legacy history; after a successful save, the live attachment record stores the
managed document reference, size and name, not another Blob. Hydration resolves
metadata without reading managed file bytes. Download/ZIP/copy explicitly resolve
the authoritative Blob; viewer uses range reads. Large Markdown preview/outline/
search is page-local rather than a full-document parser. Existing legacy room
hydration still loads legacy attachment blobs until adopted.

## R01–R15 scope review
| Item | Finding / change / remaining limitation |
|---|---|
| R01 | Removed separate editor markup, state and style; reused managed document API. One adapter binds Chat attachment metadata to member storage. Initial adoption retains old legacy history, not a new duplicate every commit. |
| R02 | Viewer open/commit/close and failed/unavailable operations emit outcome-only events through existing Log; no raw filename or content. Additional identity transition metrics remain a future instrumentation task. |
| R03 | 22 MB ranged attachment test (two sessions, distant tail edit, metadata-only reopen); existing large-file tree tests. No claimed 100/512 MB browser benchmark. |
| R04 | Architecture gate; UI -> client-model -> client-data; no direct UI IDB access. Existing legacy long lines outside touched scope remain. |
| R05 | Reuse existing identity and window defaults, account setting and UI progress policy; no new global control plane. Existing format/lease constants not all configurable through admin CLI. |
| R06 | Shared Viewer UI, theme roles, existing dual ring with same-card details; preserve capacity input focus; browser responsive fixtures. |
| R07 | Existing folder/IDB adapters retained; no new provider or cloud service. |
| R08 | No global polling; pending overlay uses a scoped countdown and change events. Long operations show status. Full exports still assemble Blob parts when native download fallback used. |
| R09 | Pure local operations; no cloud dependency. Dirty data is persisted by existing managed API. |
| R10 | Add stat and identity/stream API declarations, re-use existing CLI routes. Local-only sAPI; no new mAPI/provider switching. |
| R11 | Existing admin reset policy untouched: account-local data/capacity deliberately not reset by remote admin. No new global reset controls. |
| R12 | Abort range reads, release subscription/timer/normal lease; preserve Dirty work. Deleted attachment's managed history intentionally retained and visible to CLI; automatic attachment orphan retirement requires a separate reference/identity-safe policy. |
| R13 | Managed attached file reload resolves only metadata; read window at a time. Original unadopted attachment remains legacy; large Markdown outline/search page-local. |
| R14 | Reuse tree splicing and existing data flow, bounded windows and sequential stage queue; no speculative supplier parallelism. |
| R15 | No new compatibility schema or duplicate UI; original legacy attachment record accepted until adopted. |
