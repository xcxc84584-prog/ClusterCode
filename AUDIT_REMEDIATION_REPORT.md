# ClusterCode S0–S3 稽核修復報告（F01–F21）

- **分支**：`fix/audit-s0-s3-remediation`
- **基準 commit**：`origin/main` (`69cfaefb3ccebdb22edcc9909e0b8d27573f2776`, PR #64)
- **修復範圍**：完整 S0–S3（`F01–F21`），依 `UI–MODEL–DCMA V2.0` 規範執行
- **交付方式**：4 個獨立里程碑 commits（S0 / S1 / S2 / S3）→ 1 個 Draft PR（不合併、不部署正式站）

## 守護邊界（Non-Negotiable Guardrails）

- 正式版 `index.html` 的 CSP（`connect-src 'none'`）完全未修改（`git diff origin/main -- index.html` 為空）。
- Diagnosis CLI 的 `password.verify` 維持唯讀。
- 未恢復已撤銷的雲端儲存實作、未虛構多 shard DB02 節點或 Agent 執行引擎。
- 未以清空 IndexedDB 作為修復手段；既有用戶資料透過 IDB v5 升級游標無損遷移。
- 所有數據皆區分為「本機合成基準（`fake-indexeddb` + Node.js / Linux devbox）」與「尚未實測之正式環境目標」。

---

## F01–F21 修復對照表

| 編號 | 里程碑 | 問題摘要 | 主要修改檔案 | 驗證方式 |
| --- | --- | --- | --- | --- |
| F01 | S0 | 聊天室並發寫入覆寫或卡住重試 | `client/model/local-storage.mjs`, `ui/storage-bridge.mjs`, `ui/app.mjs` | `audit_s0_data_safety_test.mjs`, `local_storage_browser_test.py` (Chromium) |
| F02 | S0 | 單一損毀文件/版本中斷整體備份 | `client/data/index-trans.mjs`, `client/model/local-backup.mjs` | `audit_s0_data_safety_test.mjs` |
| F03 | S0 | `FAILED` / 過期 `WRITING` / 孤兒備份目錄未計量與清理 | `client/data/index-trans.mjs`, `client/model/local-folder.mjs`, `client/model/local-backup.mjs` | `audit_s0_data_safety_test.mjs` |
| F04 | S2 | 離線身份僅依賴不可信 `localStorage` | `ui/auth-client.mjs`, `ui/auth.mjs`, `ui/app.mjs` | `audit_s2_s3_governance_test.mjs`, `local_storage_browser_test.py` (Chromium) |
| F05 | S1 | 無關文件修改造成全域 `generation` 鎖衝突與過度 store 鎖定 | `client/data/index-trans.mjs`, `client/model/local-files.mjs` | `audit_s1_perf_benchmark_test.mjs` |
| F06 | S1 | 大型 Piece Tree 每次編輯全量序列化與 `O(N)` `measureDelta` | `client/data/block-tree.mjs`, `client/data/delta-meter.mjs`, `client/data/index-trans.mjs` | `audit_s1_perf_benchmark_test.mjs`（100 次 fuzz + 100/1k/10k 基準） |
| F07 | S1 | LRF 驅逐反覆 `blockMeta.getAll()` 與目錄重複 hash | `client/data/index-trans.mjs`, `client/model/local-folder.mjs` | `audit_s1_perf_benchmark_test.mjs` |
| F08 | S1 | 區塊還原線性掃描所有備份、切換 Fold 後無法讀舊 `sources` | `client/data/index-trans.mjs`, `client/model/local-backup.mjs`, `client/model/local-folder.mjs` | `audit_s1_perf_benchmark_test.mjs` |
| F09 | S1 | 開啟大型聊天室一次解碼所有歷史訊息與附件 Blobs | `client/data/index-trans.mjs`, `client/model/local-storage.mjs`, `client/model/chat-storage.mjs`, `ui/attachment.mjs`, `ui/room-store.mjs`, `ui/storage-bridge.mjs` | `audit_s1_perf_benchmark_test.mjs`（200 訊息視窗 0 blob 讀取） |
| F10 | S2 | 單一進度槽導致後結束工作隱藏進行中工作 | `ui/progress.mjs`, `ui/attachment-controller.mjs`, `ui/account-data.mjs` | `audit_s2_s3_governance_test.mjs`, `local_storage_browser_test.py` (Chromium) |
| F11 | S2 | 事件清單雙軌維護與錯誤缺少安全 `code`/`stage` 統計 | `contracts/public/ui-telemetry.mjs`, `ui/logger.mjs`, `ui/telemetry-client.mjs`, `modules/iam/telemetry.mjs` | `audit_s2_s3_governance_test.mjs` |
| F12 | S3 | 拓撲回報未明示單一權威與水平擴展狀態 | `dcam/data/identity-router.mjs`, `runtime/iam-runtime.mjs`, `modules/diagnosis/control.mjs` | `audit_s2_s3_governance_test.mjs` |
| F13 | S2 | 觀測寫入暴量可能擠壓 auth/admin/session 容量 | `dcam/data/identity-router.mjs`, `runtime/iam-runtime.mjs` | `audit_s2_s3_governance_test.mjs` |
| F14 | S2 | 政策 `owner` 分散（`localRoomCacheLimit` 誤落 `runtime`）與協定常數分散 | `contracts/public/iam-policy.mjs`, `contracts/public/runtime-policy-apis.mjs`, `contracts/public/local-storage-apis.mjs`, `modules/diagnosis/control.mjs`, `runtime/iam-runtime.mjs`, `client/data/delta-meter.mjs`, `client/data/document-range.mjs`, `client/data/block-tree.mjs`, `ui/native-zip.mjs` | `audit_s2_s3_governance_test.mjs` |
| F15 | S2 | 客戶端政策輪詢間隔與同步狀態不透明 | `ui/global-config.mjs`, `modules/diagnosis/control.mjs` | `audit_s2_s3_governance_test.mjs` |
| F16 | S2 | `recovery-evidence:*` 缺乏保留期清理與還原重試無上限 | `client/data/index-trans.mjs`, `client/model/local-restore.mjs`, `client/model/local-storage.mjs` | `audit_s2_s3_governance_test.mjs` |
| F17 | S3 | 架構檢查器將整個 `ui/` 視為單一平層 | `scripts/check-architecture.mjs` | `npm run check:architecture`, `audit_s2_s3_governance_test.mjs` |
| F18 | S2 | 瀏覽器本機 API 與 CLI 未明示執行位置 | `contracts/public/api-contract.mjs`, `contracts/public/local-storage-apis.mjs`, `client/model/version-cli.mjs` | `audit_s2_s3_governance_test.mjs` |
| F19 | S3 | `ui/app.mjs` 超過 1,100 行混合附件與儲存協調 | `ui/attachment-controller.mjs`, `ui/storage-bridge.mjs`, `ui/app.mjs` (733 行) | `npm test`, 5 套 Chromium 測試 |
| F20 | S3 | 未接線執行能力需保持誠實提示 | `ui/bindings.mjs`（維持 `executionUnavailable`） | `audit_s2_s3_governance_test.mjs` |
| F21 | S1 | 大型備份寫入與驗證全序列執行 | `client/model/local-backup.mjs`, `client/model/local-storage.mjs` | `audit_s1_perf_benchmark_test.mjs` |

---

## S1 合成基準測試結果（Synthetically Measured）

> **環境聲明**：以下數字皆在 Linux devbox 使用 `Node.js v22` + `fake-indexeddb` + 記憶體 mock Fold 測得（**合成基準**），**非**實體 Android 裝置、正式 Neon PostgreSQL 或 Cloudflare Worker 負載數據。

### F06 大型 Piece Tree 單字節 Splice 與 Delta 基準

| Pieces | `spliceMs` | `deltaP50Ms` | `deltaP95Ms` | `persistedNewNodes` | `stubBytes` | `lazyRangeReadMs` | `idbTxCount` |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 3.25 | 0.128 | 0.236 | 14 | 147 | 7.00 | 8 |
| 1,000 | 10.45 | 0.227 | 0.278 | 20 | 148 | 10.69 | 8 |
| 10,000 | 17.49 | 0.469 | 0.495 | 38 | 149 | 48.33 | 8 |

### F21 20 MB 合成備份並發比較（Mock I/O 2 ms/op 延遲）

| Concurrency | 耗時 (ms) | `verify().integrity` |
| ---: | ---: | --- |
| 1 | 461.5 | `PASS` |
| 2 | 264.5 | `PASS` |
| 4 | 152.7 | `PASS` |

---

## UI–MODEL–DCMA V2.0 §20.1 規範矩陣（R01–R15）

| 規則 | 狀態 | 證據與說明 |
| --- | --- | --- |
| R01 架構堆積 | PASS | 拆出 `ui/attachment-controller.mjs` 與 `ui/storage-bridge.mjs`，`ui/app.mjs` 降至 733 行；未堆疊多餘雲端或未要求模組。 |
| R02 日誌完整 | PASS | `uiEventRegistry` 單一來源驅動 `uiTelemetryEvents` 與 `ui/logger.mjs`，補齊 `unregistered`、`missingCode` 與安全 `code`/`stage`。 |
| R03 高壓擴展 | PASS | IDB v5 `treeNodes`、`O(log N)` Merkle delta、`scopedCAS` 縮小鎖、`residentAt` 游標驅逐、觀測寫入 25% 隔離上限。 |
| R04 依賴樹規範 | PASS | `scripts/check-architecture.mjs` 區分 server binary tree (80) 與 client layered DAG (73, `ui-entry → ui-controller → ui-view → ui-shared`)。 |
| R05 參數統一管理 | PASS | `runtimePolicyFields` 直接承載 `owner` 與 `public`，移除硬編碼 `runtimeOwners`，協定常數集中於 `storageProtocolConstants`。 |
| R06 UI 統一與適應性 | PASS | DOM IDs、`data-act`、ARIA、6 語系字串與響應式佈局完整保留，通過 5 套 Chromium 測試。 |
| R07 供應商與可擴展性 | PARTIAL（誠實揭露） | 觀測與政策具動態隔離；DB02 仍為單一權威主節點，`authorityTopology.horizontalScalingReady: false`。 |
| R08 單點故障與 >500ms 進度 | PASS | 觀測飽和不再阻斷 auth；`createInlineProgress` 改為 `Map` 並發管理，覆蓋單檔下載與本機用量讀取。 |
| R09 離線能力 | PASS | `ui/auth-client.mjs` 使用 IDB non-extractable WebCrypto `HMAC-SHA256` 簽章快照支援顯式 `unlockOffline()`；離線期間停用 telemetry。 |
| R10 註冊審查 | PASS | 所有本機契約標註 `executionLocation: 'browser-local'`，並匯出 `localCliCatalog`；`password.verify` 維持唯讀。 |
| R11 Diagnosis 重置系統 | PASS | `localRoomCacheLimit` 歸屬修正為 `'storage'`，`diagnosis.system.config.status` 誠實回報 `clientSyncMode`、`nonResettable` 與 `authorityTopology`。 |
| R12 資源/記憶體清理 | PASS | 補齊 `FAILED`/過期 `WRITING`/孤兒目錄計量與清理、`recovery-evidence:*` 期限清理、還原自動重試上限 12 次。 |
| R13 按需載入同步 | PASS | `hydrateRoomWindow` 分頁載入最近視窗（200 訊息室初載 0 `blobs` 讀取），圖片與下載按需讀取單一附件。 |
| R14 平行化資料流控制 | PASS | `localBackupConcurrency` 支援 1–8 有界並發；`local-folder.mjs` 採有界並發 4 與 stat cache。 |
| R15 未發布版本原則 | PASS | 未過度設計向後相容防禦，同時保留 IDB v5 無損升級游標與既有契約。 |

---

## V2.0 §20.3 結構化稽核條目

```yaml
audit_entries:
  - id: F01
    severity: P0
    status: fixed
    scope: client/model/local-storage.mjs
    verification: [audit_s0_data_safety_test.mjs, local_storage_browser_test.py]
    notes: Disjoint room writes rebase cleanly on MAIN; same-room conflicts isolate into ACTIVE conflict-* branch and emit ROOM_CONFLICT.
  - id: F04
    severity: P1
    status: fixed
    scope: ui/auth-client.mjs
    verification: [audit_s2_s3_governance_test.mjs, local_storage_browser_test.py]
    notes: Non-extractable WebCrypto HMAC-SHA256 snapshot in IndexedDB; rejects spoofed localStorage and tampers; wipes on logout/blacklist/mismatch; telemetry stays disabled in offline-unlocked phase.
  - id: F06
    severity: P1
    status: fixed
    scope: [client/data/block-tree.mjs, client/data/delta-meter.mjs, client/data/index-trans.mjs]
    verification: [audit_s1_perf_benchmark_test.mjs]
    notes: Dehydrated treeNodes stubs and O(log N) Merkle subtree cancellation verified across 100 random splices and 100/1k/10k synthetic trees.
  - id: F12
    severity: P2
    status: documented_honestly
    scope: [dcam/data/identity-router.mjs, modules/diagnosis/control.mjs]
    verification: [audit_s2_s3_governance_test.mjs]
    notes: Single-authority DB02 topology reported honestly (horizontalScalingReady: false); multi-shard DB02 not fabricated.
  - id: F17
    severity: P2
    status: fixed
    scope: scripts/check-architecture.mjs
    verification: [npm run check:architecture, audit_s2_s3_governance_test.mjs]
    notes: Server balanced binary tree (80 files) and client layered DAG (73 files) validated separately with reverse-edge enforcement.
  - id: F19
    severity: P2
    status: fixed
    scope: [ui/app.mjs, ui/attachment-controller.mjs, ui/storage-bridge.mjs]
    verification: [npm test, 5 Playwright Chromium suites]
    notes: ui/app.mjs reduced to 733 lines while preserving DOM IDs, data-act, ARIA, 6-locale strings, focus and keyboard handling.
```

---

## 尚未實測之正式環境目標

- **實體 Android 裝置**（Android Chrome / WebView IndexedDB 與 File System Access API 實際效能與記憶體壓力）
- **正式 Neon PostgreSQL** 線上延遲、連線池與併發負載（本機僅以拋棄式 Docker `postgres:16` 執行 `migrations/001–007` 與 SQL 測試）
- **正式 Cloudflare Worker** 邊緣實例部署與跨區 `iam.config.get` 輪詢收斂
