# Cluster Code 管理 UI · V1

## 範圍與封裝

`/log/` 與 `/supplier/` 是獨立靜態頁。GitHub Pages 使用 `/ClusterCode/log/`、`/ClusterCode/supplier/`；本地預覽亦可從 /log 或 /supplier 轉入。主頁只增加導航入口，不載入管理頁面執行器。

管理頁以 `admin-main.mjs → admin.mjs` 掛載；父模組統一協調查詢、控制項及回應，資料契約輔助函式與圖表渲染各自封裝。語言由既有 locale 父模組接入，色階直接複用既有 palette。未加入圖表框架及外部依賴。

## 管理服務資料接口

`mountAdmin({page, source})` 接受父層注入的 adapter，正式部署預設 `source=null`。以下是未來管理 API 實作契約，非現有後端接口：

| 方法 | 請求 | 回應 |
|---|---|---|
| `list(kind,query,{signal})` | kind: users/logs/services/providers；cursor、limit；用戶/日誌 search；日誌 level、userId、ISO from/to | {rows,nextCursor} |
| `catalog({signal})` | 當前管理權限 | {items:[{id,label,metrics:[{id,label}]}]} |
| `metrics(request,{signal})` | itemId、metricId、ISO from/to、maxPoints | {unit,points:[{ts,value}]} |
| `summary(request,{signal})` | itemId、windowSeconds | {rows:[{label,unit,average,latest,sampleCount,observedAt}]} |
| `switchSupplier(request)` | serviceId、providerId、expectedRevision | {applied:true} 僅在服務端完成操作後 |
| `setUserEnabled(request)` | userId、enabled、expectedRevision | {applied:true} 僅在服務端完成操作後 |

欄位：
- users：id、name、role、enabled、updatedAt、revision。
- logs：ts、level、userId、userName、module、event、summary（後端已去識別敏感資料的摘要）。
- services：id、label、activeProviderId、activeProviderName、status、strategy、revision、candidates [{id,label,eligible}]。
- providers：id、label、status、region、capabilities。
- 指標使用空值表示缺失，拒絕非有限數據；時間以 ISO 8601/UTC 傳輸，顯示使用瀏覽器時區。單位由後端提供。指標定義由 catalog 動態提供，而非固定為四家供應商。
- 平均視窗暫定最近 60 秒，已接入時每 15 秒更新（頁面可見時）。後端應持續採集、聚合，不依賴頁面更新。未提供樣本、平均值或最近值時顯示 —；不可用零取代缺失。
- 請求列表最多 50 筆，系統支援游標切頁；時間序列最多 120 點，應由服務端選擇合適聚合桶。新查詢取消過時請求、忽略晚到資料。目錄最多 200 個檢驗項目、每項最多 50 種指標，候選供應商最多 100 個，摘要最多 50 個指標。更大規模的管理服務需擴充目錄搜尋／分頁契約。
- 不以瀏覽器內的狀態判定節點實際可用、寫入資格、租約或故障轉移。服務端必須核驗供應商能力、健康狀態、資源所有權、合法主庫與一致性，處理版本衝突、冪等和審計。用戶狀態操作須檢查管理員權限，不得停用最後一名有效管理員或繞過權限政策。
- 正式 UI 不開放網路、沒有測試資料、不保留管理敏感資料或憑證。連接後端時由服務端強制管理員身份驗證及授權，修改頁面 CSP 和 adapter 需另行審查。僅有前端頁面或隱藏入口並不代表安全邊界。
- 既有 `logger.mjs` 為本地 UI 日誌輸出接口，保留原行為；此處讀取的業務日誌來自未來後端，必要時接入既有事件契約，不將用戶資料寫入 UI logger。管理操作審計由服務端持久化。
