# Cluster Code System API V1 — 第二階段

基於 PR #9 / `f2bdaa4`。第二階段新增 Node.js 管理核心；第三階段已接入 DB01、DB02、DB03 與 Neon。GitHub Pages 保持靜態，管理服務獨立運行。

## 操作

Node.js 22+。本機 WEB CLI：
```sh
node backend/admin.mjs --web 8766
```
在自己的電腦開啟終端顯示的 `http://127.0.0.1:8766/ClusterCode/diagnosis/`。直接在命令窗口輸入：
```powershell
/admin ""
system api list -Limit 10
/logout
```
也接受無參數的 `/admin`，以及 `/admin ''`。目前不實作密碼驗證，非空密碼會拒絕且不回顯／保存到命令歷史；不再使用瀏覽器 HTTP Basic 登入彈窗或 CLUSTER_ADMIN_PASSWORD（若舊環境仍設定此變數，啟動會拒絕，需先移除）。登入成功後由後端建立 1 小時有效的完整管理員工作階段（role: admin），透過 HttpOnly、SameSite=Strict Cookie 連接；重新登入撤銷原工作階段，登出或服務重啟後失效。未登入或到期直接呼叫管理 API 返回 ADMIN_LOGIN_REQUIRED。密碼驗證未實作，任何能接觸此管理服務的人都能登入。預設綁定 loopback；遠端部署時需由私有網路或已限制存取的 HTTPS 入口保護，不可直接公開無驗證的管理服務。

遠端管理服務（在受限的管理網路或 HTTPS 反向代理後執行）：
```sh
CLUSTER_ADMIN_HOST=0.0.0.0 CLUSTER_ADMIN_ORIGIN=https://admin.example.com node backend/admin.mjs --web 8766
```
反向代理保留外部 Host，僅允許受信任的管理員網路進入。瀏覽器開啟 `https://admin.example.com/admin` 或 `/ClusterCode/diagnosis/`，執行同一個 `/admin ""` 命令，不需要本機身份。HTTPS origin 使用 Secure Cookie；私有 HTTP 網路也可配置實際 HTTP origin。此接口是完整系統管理權限，不會另建一套本地管理角色。使用持久卷保存 CLUSTER_ADMIN_STATE_DIR，並在該宿主注入 Neon 環境變數、初始化拓撲（參見 DATABASE.md）。

也可以使用同一套命令的本機終端：
```sh
node backend/admin.mjs
node backend/admin.mjs system api list -Module system -Limit 10
```
預設以 OS 使用者控制本機程序的管理權限。配置與管理操作紀錄保留在 `.cluster-code-admin/`（Git 忽略），可以以 CLUSTER_ADMIN_STATE_DIR 指定。一次只允許一個程序持有目錄鎖。異常終止後如果確定沒有管理程序仍持有目錄，才可手動移除該目錄下的 .lock。API 身份使用版本比較及原子檔案替換；這不是多實例資料庫、一致性服務或防竄改審計儲存。

管理 transport 契約（僅同源 JSON POST）：

| 路徑 | 請求 | 回應 |
| --- | --- | --- |
| /admin/login | `{"password":""}` | `{"status":"authenticated","mode":"administrator","role":"admin","expiresInSeconds":3600}` + 工作階段 Cookie |
| /admin/logout | `{}` | `{"status":"signed-out"}` + 清除 Cookie |
| /admin/execute | `{"path":"diagnosis system api list","args":{"limit":10}}` | 已登入的管理命令回應；未登入 HTTP 401 |

這些是管理 transport 的保留端點，不是可切換為 mAPI 的擴充模組接口。

正式靜態 Diagnosis 保留 `connect-src 'none'`，登入與遠端管理命令回 SOURCE_UNAVAILABLE。由獨立管理服務提供專用 transport 與 `connect-src 'self'`，其伺服器程式、工作階段及狀態檔不進入 Pages 建置。

## API 命令

```powershell
help system api
system api list -Module system,logger -Type sapi -Limit 20
system api describe -Id logger.*,agent.get -Full -Limit 5
system api example -Id agent.get,system.api.list
system api status -Id system.*
system api dependency -Module system
system api validate -Id *
system api identity get -Id system.api.available
system api identity set -Id system.api.available -Type mapi -Revision 0 -Confirm
system api identity reset -Id system.api.available -Revision 1 -Confirm
```

`system` 是 `diagnosis system` 的簡寫；既有的 Diagnosis 命令正常運作。篩選支援 comma lists，ID 支援 * / ?，同欄位 OR、不同欄位 AND。讀取可分頁，nextCursor 必須用原條件傳回；過期游標須重新查看。身份修改只接受精確 ID（最多 100 個），所有目標先驗證再一次更新；無法切換的 API 拒絕整批。Revision 從當前結果取得，範例數字僅示範初始狀態。

sAPI 是系統內部接口，mAPI 是可授權給外部擴充模組的接口；API ID 不隨身份變更。後台身份更新只改可見／可調用資格，沒有任意執行 API 的 CLI。可信宿主提供已驗證的擴充主體及授權清單再呼叫 invokeExtension，Registry 每次重新檢查目前身份和 grants。核心敏感 API（如身份修改、原始 logger emit、註冊及 Reset）鎖定 sAPI；`system.api.available` 是一個可切換的實際 API，僅可列出該擴充模組授權的 mAPI。

## Reset

先預覽，再根據回傳計畫 ID、revision 執行；兩步在同一個管理程序內完成。收斂至共用的 Reset Registry，而非三套清除引擎。

```powershell
system reset list
system reset describe -Target system.api.identity
system reset precise -Target system.api.identity -DryRun
system reset precise -Target system.api.identity -Plan <plan-id> -Revision <revision> -Confirm
system reset partial -Module system -DryRun
system reset partial -Module system -Plan <plan-id> -Revision <revision> -Confirm
system reset global -DryRun
system reset global -Plan <plan-id> -Revision <revision> -Confirm -ConfirmGlobal
system reset status -Id <plan-id>
system reset history
```

計畫 5 分鐘有效、限原管理身份使用、一次性。重製中阻止另一重製與身份變更。依宣告的依賴先重製底層，失敗的依賴會阻止相依目標，不假設跨模組原子回滾。各模組自身的 reset handler 負責排空及資源安全，Registry 不直接刪除其私有資料。全域只執行已綁定、允許此範圍的目標，不刪業務資料、憑證或備份；跳過的未接入目標明確列出。初期實際後端目標為 system.api.identity；UI reset target 為宣告、尚無遠端瀏覽器實例綁定。任務紀錄和重製計畫保存在當前程序，操作摘要另外輸出至 audit sink；不保證跨重啟的任務接續。

## 模組契約與狀態

`contracts/public/api-contract.mjs` 提供純資料契約 helper，公開接口的 API 描述集中於 contracts/public。runtime/ui-catalog.mjs 匯入這些宣告，不複製第二份完整 API 定義。

- `active`：本管理 runtime 已綁定可信 handler。
- `declared`：存在契約，但目前 runtime 沒有執行 handler，例如獨立靜態瀏覽器實例。不得當作成功或可遠端調用。
- UI Agent 和 Room Store 經過明確狀態寫入方法，取得的是唯讀紀錄或讀取視圖，不返回內部索引 Map。保留同模組的渲染熱路徑與批次更新；本地分頁 cursor 為暫存位置，資料變更時不保證穩定快照。
- Theme、Layout、Locale、Bindings、Logger、Diagnosis 擴寫已有接口，子模組保留私有演算法。Layout、星空及 Diagnosis 提供資源清理能力；不宣稱整個主 App 可熱卸載重新掛載。
- `registerApi`、`bindApi`、`registerReset`、`bindReset` 由可信宿主使用；返回實例專屬解除租約，防止舊租約解除新資源。一般外部擴充不能從遠端命令註冊函式。Registry 不作為所有 UI 請求的中央轉發器。
- API 依賴實作檢查宣告缺失／循環；原 UI 內部共用函式 import 保留。正式所有模組的物理平衡二叉依賴樹與外部模組隔離 runtime 尚未建立，不把靜態 JavaScript import 當成遠端授權。
- 管理員角色已統一，密碼驗證未實作；公開部署前須接入正式身份驗證。

## 測試

```sh
node --test test.mjs diagnosis_test.mjs system_test.mjs
python -m unittest test_build.py
python diagnosis_browser_test.py
python browser_test.py
```

新測試涵蓋批量查詢、游標、契約詳情、身份原子性／過期版本／權限重查、生命週期綁定、重製計畫確認及依賴失敗、元件資料所有權、事件欄位限制、本機配置鎖及 HTTP 登入、工作階段輪替／過期／登出、同源限制與公開頁隔離。現有 Chromium CI 保留。
