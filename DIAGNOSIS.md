# Cluster Code Diagnosis V1

## 範圍

回退原 PR #6 的 /log、/supplier 圖形管理頁；統一在 `/diagnosis/`（GitHub Pages: `/ClusterCode/diagnosis/`）運作。一般設定不提供 Diagnosis 入口，保留獨立診斷頁供後續管理員系統接入。現階段隱藏入口不等於存取控制，正式後端身份驗證尚未實作；獨立管理服務提供完整管理員工作階段。本地 /diagnosis 轉址至獨立頁。

- 沒有圖表時終端使用全部工作區。新增 1–9 個圖表後，上方顯示圖表、下方顯示命令終端。中間只有 1px 分隔線與 9px 透明拖曳區，無光效、動畫。支援滑鼠、觸控拖動和鍵盤方向鍵；比例限制 20–80%，只保存比例偏好。
- Auto 依數量使用方格、長方形，Custom 使用 3×3 格線並允許跨格，禁止重疊、越界。窄螢幕自動流式排列，保留桌面位置設定。
- 終端直接在最後一行 CC:\\> 提示符後輸入，不設獨立輸入框或按鈕；Enter 執行，Shift+Enter 換行，多行貼上後按 Enter 逐條執行（最多 100 行、32 KiB）；Tab 補全；↑/↓ 回顧歷史（多行編輯時用 Alt+↑/↓）；執行時 Esc 或 Ctrl+C（未選取文字時）停止後續未執行命令並向在途 adapter 傳送 AbortSignal。IME 組字確認不觸發執行。已完成的操作不回滾；一條失敗時輸出錯誤並繼續。執行紀錄僅本頁記憶體，輸出限 400 筆、140000 字元。
- `help`、`Get-Help`、`?`、`-?`、`-Full`、`-Detailed`、`-Examples`；`Clear-Host`／`cls`。這是 PowerShell 風格的註冊式 CLI，並非任意 PowerShell 或作業系統 Shell，無 eval、管線或原生指令執行。

## 命令範例

```powershell
help diagnosis
help diagnosis chart
help diagnosis chart window
help diagnosis chart window create -Examples
diagnosis data registry list
diagnosis data compatibility list -X time
diagnosis chart window create -Id 1
diagnosis chart axis set -Id 1 -X time -Y database.capacity.remaining
diagnosis chart type set -Id 1 -Type line
diagnosis chart range set -Id 1 -Range 24h
diagnosis chart window create -Id 2
diagnosis chart axis set -Id 2 -X supplier -Y request.latency
diagnosis chart layout set -Mode custom
diagnosis chart window move -Id 2 -Row 2 -Column 1
diagnosis chart window resize -Id 1 -Rows 1 -Columns 3
diagnosis chart window list
diagnosis chart window delete -Id 2
diagnosis chart window clear
```

## 可擴充契約

掛載端 `mountDiagnosis({source,dataDefinitions})`，返回 `registerCommand(definition)` 與 `registerData(definition)`；均回傳解除註冊函式。不需要修改核心來註冊已支援契約的命令及指標。

- 命令：`{path:"diagnosis parent child point", description, params:[{name,type,required,values?}], run(args,context), example?}`。具名參數型別 string/integer/enum/switch，參數與命令不區分大小寫。run 由受信任的已部署程式碼提供，使用者輸入不能註冊可執行程式碼。
- 資料：`{id,label,kind:"time"|"category"|"number",dataset,unit?,grain:[...]} `。Y 為數值，X 可為時間、類別或數值。資料集與共同粒度均相容才允許配對，通用時間使用 dataset "*"。數值對數值預設散點圖、時間對數值折線圖、類別對數值柱狀圖。缺測 null 不重建、不視為零；折線保留缺測斷點。
- Source query: `query({dataset,grain,x,y,range,maxPoints},{signal}) -> {points:[{x,y}]}`。資料時間應為 ISO 8601 或 Unix 毫秒；Y 數值或 null。後端須按共同維度與聚合粒度回傳對齊結果、正確單位、最多 120 點，不允許瀏覽器自行拼接任意資料庫的資料。
- Source session: 管理 transport 提供 `login(password,{signal})`、`logout({signal})`；保留登入命令與擴充命令註冊表隔離，後端強制檢查工作階段。靜態頁不注入這兩個方法。
- Source execute: `execute({path,args},{signal})`。日誌、用戶、供應商、資料庫、系統管理命令由未來後端處理。修改使用者或供應商的命令要求 -Revision、-Confirm；後端仍須驗證管理員身份、權限、版本、冪等、資源狀態與合法切換資格、持久化審計。AbortSignal 不能保證已提交的服務端操作取消。
- 預設 metadata 只是待接入的能力契約，而不是已部署資源或測量值。正式入口 `source=null`，圖表显示來源未接入，遠端命令返回 SOURCE_UNAVAILABLE，沒有虛構資料或成功回應。現有 logger、主頁功能不改變。靜態 CSP 保留 connect-src 'none'；管理服務使用同源 transport，由伺服器強制檢查工作階段。

## 驗證

`node --test test.mjs diagnosis_test.mjs`、`python -m unittest test_build.py`、`python diagnosis_browser_test.py`（Playwright + Chromium）。測試注入資料只存在於測試檔，正式建置不包含測試資產。

## 第二階段：System API / Reset

`system` 是 `diagnosis system` 的簡寫；命令註冊表接受 2–8 層路徑，支援逗號批量參數及 API 篩選。System API／Reset 管理命令透過既有 source.execute 執行，無服務時保持 SOURCE_UNAVAILABLE。管理 WEB CLI 以 `/admin ""`（或 `/admin`）登入，`/logout` 登出；未登入無法執行後端管理命令，空密碼登入適用於已接入的管理服務（本機或配置的遠端 origin），密碼實作前須限制入口存取；公開靜態頁不開放此能力。完整操作、狀態區別及部署限制見 [SYSTEM_API.md](SYSTEM_API.md)。

See [Diagnosis CLI V2](DIAGNOSIS_V2.md) for public edge identity, delegation, MCP and password deployment.
