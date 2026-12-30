# Cluster Code 結構化日誌

正式入口以無 sink 的方式掛載。整合端可由父層呼叫 `mountApp({logger})` 注入 `ui/logger.mjs` 的 logger。UI 子模組只接收父層提供的事件回呼。

```js
import { createLogger } from './ui/logger.mjs';

const logger = createLogger();
const records = [];
const detach = logger.setSink({ write: batch => records.push(...batch) });
logger.emit('ui.sidebar.toggled', { opened: true });
const result = await logger.flush();
detach();
logger.dispose();
```

測試範例使用記憶體陣列收集一次輸出。正式預設不啟用輸出器，也不儲存或傳送日誌。

## 事件與欄位

每筆包含 `schemaVersion`（目前為 1）、UTC ISO 8601 `ts`、頁面內隨機 `sessionId`、同頁遞增 `seq`、`level`、固定 `module` 與 `event`。目錄與逐事件欄位定義在 `ui/logger.mjs`，可藉由 `logEvents` 取得事件名稱。

- 版面與語言事件只允許固定視圖、語言、開關、數字高度。
- Agent 事件只允許受控狀態、布林值與計數。
- 聊天、綁定與附件事件只允許計數、位元組數與固定綁定類型。
- 執行期錯誤只包含瀏覽器事件種類。

未列出的欄位、無效枚舉及非有限數值會被忽略。禁止在事件目錄中加入聊天、名稱、憑證、路徑、網址、指令、搜索內容、例外訊息或堆疊。全域錯誤監聽只產生安全摘要，保留瀏覽器原有行為。

## 批次、背壓與結束

預設最多保留 1,024 筆，含在途批次。每筆由固定欄位限制於 512 bytes 以下。每批最多 100 筆，每 250 ms 嘗試輸出。滿載先拒絕一般事件，錯誤事件可淘汰等候中的低優先事件。依 `seq` 排序，丟棄可能造成跳號。

每個 logger 同時至多有一批在途。替換或解除 sink 時丟棄舊的待送佇列，已開始的一批在期限內結束。過期的 sink 物件會隔離。sink 丟例外或逾時皆計數，且不重試。預設單批逾時為 1,500 ms。過期的 Promise 無法由核心取消，sink 應負責停止自己的工作。舊的解除函式只解除自己建立的掛載。

`flush()` 處理呼叫時已進入佇列的資料。傳回本次交付、丟棄、sink 錯誤及剩餘筆數。並行呼叫共用同一次輸出。 `stats()` 傳回累計 `emitted`、`delivered`、`dropped`、`sinkErrors`，以及目前 `queued` 與 `inFlight`。無 sink 時合法事件直接計為丟棄。 `dispose()` 停止排程並丟棄等待項目。此接口供本地最佳努力觀測使用。

## 第二階段擴寫

可信模組可用 `registerEvent({id,module,level,fields})` 註冊自有命名空間內的事件，欄位只接受 count／boolean，設有事件數與欄位上限。返回的解除函式只解除自己的註冊。 `resetBuffer()` 丟棄等待中的記錄但保留單調累計計數及已在途的輸出，不刪除持久化審計。

## 後台持久化審計（DCAM Fabric）

以下為後端 administrator 的實際日誌，與上述瀏覽器本地 logger 不同；不將聊天內容或憑證自動上傳。
`fabric audit`（別名 `log event list`、`log system list`）沒有時間參數時查近期記憶體；帶時間參數時查已寫入磁碟的紀錄，而非先載入所有日誌。

```text
fabric audit -At 12m10d -Window 12h -Limit 20
log event list -At 12m10dT18:00 -Window 12h -Model model-id -Tag outcome=ok,owner=extension -Limit 20
fabric audit -From 2026-12-09T12:00:00+08:00 -To 2026-12-10T00:00:00+08:00 -Trace trace-id
fabric audit -At 12m10d -Window 12h -Limit 20 -Cursor <nextCursor>
fabric audit -Window 24h -Legacy
fabric audit stats
fabric topology check
```

- 短日期使用伺服器當前年份（依指定時區）、預設 UTC+08:00、未指定時間時為當日 00:00；可用 `-Timezone +00:00` 或含時區的 ISO 8601 完整日期。時間範圍為起點含、終點不含，`-Window` 支援 m/h/d，最多 31 日。省略基準則以第一次查詢時間為準。
- `-Id`、`-Model`、`-Trace`、`-Event`、`-Api`、`-Owner`、`-Outcome`、`-User`、`-Level` 及逗號分隔 `-Tag key=value,key2=value2` 都是精確 AND 篩選。Search 僅搜尋事件、API、模型、ID、trace、owner 等標籤。缺失欄位不匹配；系統不捏造 model 或其他標籤。
- 每頁 1–100 筆，使用同樣條件及 `nextCursor` 續查；Limit 可以改。依 UTC 小時由新至舊、同一小時依實際 append 順序反向讀取。每頁限制最多 48 小時分割區、256 個非空批次及約 4 MiB 讀取預算（可超過一個有界 frame）；即使空頁也可能帶游標。取消訊號在掃描迴圈檢查。最多 4 個並行歷史讀取者。
- 新格式在 state directory 的 `audit-v2/YYYY-MM-DDTHH.jsonl` 按 UTC 小時分割。每個批次以內容字典去重，保留每筆時間、ID、trace、duration 等原值，再視大小選擇 gzip 或純字典 JSON。SHA-256 檢查 frame 內容。這不是計數合併：逐筆無損還原，同一事件多次發生仍有多筆紀錄。
- 新寫入不再追加舊 `audit.jsonl`；舊檔案保持不變，`-Legacy` 使用有界反向掃描原始檔，單獨檢索。新舊結果不自動混排。損壞 frame 計入 `scan.corruptFrames`；讀取超大或截短檔案可能明確失敗。
- 統計從程序啟動起累計，包括 originalBytes、storedBytes、uniqueBodies（各批次字典項目的總和）、occurrences、activeQueries，並非整個歷史目錄的大小統計。壓縮率取決於實際內容。
- 游標凍結時間窗口及已讀檔案偏移，使用批次時間水位避免一般後續寫入進入結果；不是跨檔案交易快照，重啟、延遲舊時間事件、並行 append 或手工修改檔案不保證快照一致。無自動刪除、保存期限、fsync 保證、跨主機共用日誌及完整倒排標籤索引。查詢預算為保護程序的上限，尚未接入動態參數策略。


## Cloudflare Worker UI 遙測

已驗證的訪客、使用者或會員可送出最多 100 筆 allowlist 事件。服務端依事件名稱、結果、耗時精確分組，在單次批次內以 count 保存重複次數。Worker Logs 收錄安全的 UI 成功、一般回報、取消及失敗摘要；一般後端事件仍僅輸出安全錯誤摘要。UI 回報是 clientReported，不可視為 IAM 審計或可信的後端用量。Workers Logs 不包含 principalId、檔名、聊天內容、Cookie、憑證及自由文字。此修改不引入新的網路 sink，亦不承諾跨節點查詢、永久留存、逐筆時序重建或無遺失交付。DB02 持久化 IAM 審計及原有 Diagnosis 查詢不變。

Operational events and retention: see [review V5](ARCHITECTURE_REVIEW_V5.md#authority-and-observability).
