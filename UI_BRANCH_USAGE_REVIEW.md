# Scoped R01–R15 review — Markdown branches and local usage
Base: main f0b7499f71d36152f41f08c1a6c6b52e1c3a244e (#58).
No deployment, cloud storage, schema, or version-algorithm changes.

| Rule | Scoped review |
|---|---|
| R01 | Remove footer member selector and ring markup/styles; reuse history row, shared icon button, palette and native modal. |
| R02 | Existing viewer operation failure and document handle logs retained; no filename/content telemetry. Capacity saves retain visible status/error. No new provider or log categories. |
| R03 | Branch list displays member metadata only, not document content. Existing bounded 128 KB window and 22 MB browser regression retained. |
| R04 | UI still calls attachment handle and account-local model; architecture gate. |
| R05 | No new runtime limits; retain storage capacity setting and CLI. 12px track and colors are presentation tokens, not service parameters. |
| R06 | One scale, theme-derived colors, six locales, native dialog focus/Escape, same-card details. Two equal endpoints use a two-color pattern, unknown ratios are omitted. |
| R07–08 | No new provider, service, polling, or central bottleneck. Branch mutations and capacity saves use existing operations and pending UI. |
| R09 | Branch navigation and capacity retain local/offline operation. No cloud execution introduced. |
| R10–11 | No new API/module/provider or server parameter; existing contracts, CLI and reset semantics unchanged. |
| R12 | Viewer dispose closes nested dialog, aborts existing reads, and retains existing subscription/lease cleanup. No additional persistence. |
| R13–14 | Fetch only branch metadata and selected member window via existing API; no file scan or extra data transfer. Rendering only while open. Branch metadata is currently an unpaginated list inherited from info; very large branch-count benchmarking is outside this UI change. |
| R15 | No compatibility adapter or legacy ring widget retained. |

Regression: independent ratios (43/66 and reverse, unknown, zero, equal and above capacity), palette contrast, branch list filtering, selection/creation and identity handoff/dirty SUB, capacity persistence and six locale/theme/viewport combinations. Full repository tests and CI remain required. Local Chromium executable unavailable; browser tests must run on CI.
