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
