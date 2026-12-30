# Cluster Code

獨立純 UI。原自 Cluster-New-o2 的 `cluster-code/` 遷移（main `85b9b4f`，包含 PR #179 的測試修正）；無須安裝套件或啟動主站。

執行 `python3 serve.py` 後開啟 http://127.0.0.1:8765/ClusterCode/ 。本機預覽另支援 /cluster%20code 轉址。靜態部署只需 index.html 與 ui/，以 HTTP 提供並將 .mjs 設為 JavaScript。獨立建置：`python3 build.py`，輸出至 `dist/`；GitHub Pages 使用本倉庫的獨立工作流程。
正式入口：[Cluster Code](https://xcxc84584-prog.github.io/ClusterCode/)。
原始開發歷史保留在 [Cluster-New-o2](https://github.com/xcxc84584-prog/Cluster-New-o2)。

- app 管理畫面狀態，layout 與 components 封裝版面和控制項，locale、theme、starlight、bindings 分別管理語言、著色盤、星空及本地綁定配置。composer 封裝緊湊輸入區，motion.css 封裝控制項動效。
- 首次開啟時 Agent、聊天歷史及綁定皆為空。使用者可提交本地訊息及新增綁定名稱與類型，重載後重設。附件保留於當前頁面記憶體，能在聊天室圖片／文件庫內瀏覽名稱、圖片及下載；不會上傳。訊息編輯、刪除、收藏與工作模式僅影響本頁會話。綁定表單只接收配置名稱與類型。介面偏好可留在瀏覽器。
- 沒有登入、資料庫、模型、工具執行或上傳服務。文件和擴充工作區保留空白。

使用 Node.js 22 執行 `node --test test.mjs` 檢查依賴與模擬 DOM 互動。

## UI 設計參考與測試

- Cluster 的星空實作採用色階角色、獨立 Canvas 星點及色盤相容的光暈。Cluster Code 自行實作相關能力，依照自身的畫面大小、DPR、可見性與減少動畫偏好調整。
- [tsParticles](https://github.com/tsparticles/tsparticles) 的密度、獨立粒子閃爍概念。
- [Animate UI](https://github.com/imskyleen/animate-ui) 的切換組選取指示與 [Radix Primitives](https://www.radix-ui.com/primitives/docs/guides/animation) 的掛載／離場動畫概念。
- [Shadcn chat input](https://github.com/RussPalms/chat-input_dev) 的自動高度與工具控制概念。

以上作為設計參考，沒有安裝或引入其程式套件。
`node --test test.mjs` 檢查色階對比、Canvas 生命週期、控制狀態和 UI 依賴。
如已安裝 Playwright 與 Chromium，可執行 `python3 browser_test.py` 驗證 1280、390、320 px 工作區、工具列占位、收合及星空。

正式入口由 ui/main.mjs 掛載空白工作區。Node 與瀏覽器測試可由 tests/fixture.mjs 注入 Agent、訊息和執行狀態。建置與本地預覽僅提供正式資產。

結構化日誌的介接方式見 [LOGGING.md](LOGGING.md)。PRD V1.1 的實作與驗收進度見 [UI_REFINEMENT.md](UI_REFINEMENT.md)。

## Diagnosis

統一 Web CLI：`/ClusterCode/diagnosis/`（本地 `/diagnosis` 可轉址）。一般設定不提供入口，待管理員身份驗證與授權系統接入；目前獨立頁仍可直接開啟。支援多行命令、逐級 Help、可擴充數據註冊表及 1–9 個可配置圖表；初次開啟只顯示命令終端。尚未接入後端，不產生虛構資料。命令與資料來源契約見 [DIAGNOSIS.md](DIAGNOSIS.md)。

## System API / 管理後端

第二階段的 API Registry、sAPI/mAPI 動態身份、批量契約查詢與三級重製已接入 Diagnosis 命令。Node.js 22+ 可執行 `node backend/admin.mjs --web 8766` 啟動管理 WEB CLI（預設本機，支援配置遠端 origin）（命令窗口輸入 `/admin ""` 登入，密碼驗證尚未實作），也可執行 `node backend/admin.mjs` 使用本地終端。參見 [SYSTEM_API.md](SYSTEM_API.md)。設定 CLUSTER_ADMIN_HOST 與 CLUSTER_ADMIN_ORIGIN 可由受限遠端入口使用完整管理員權限。Pages 仍為靜態；密碼尚未實作，請勿裸露管理服務。

第三階段 Database System V1：Neon Adapter、DB01/02/03、分片路由、負載均衡、受控遷移與備份、API / Reset / Diagnosis 接入。使用 Node 22+ 與 npm ci；部署步驟、資料安全限制及未完成驗收項目見 [DATABASE.md](DATABASE.md)。

## Stage 5 Parameter System

See [PARAMETER_SYSTEM.md](PARAMETER_SYSTEM.md) for registered parameters, CLI, scheduling and scope limits.

## 3L-DCAM Fabric

See [DCAM_ARCHITECTURE.md](DCAM_ARCHITECTURE.md) for the runnable migration, CLI and outstanding gates.

- [NET / IAM deployment candidate](NET_IAM.md)

- [R01–R09 architecture optimization](ARCHITECTURE_REVIEW_V2.md)

- [Diagnosis CLI V2: User, Admin, Agent and MCP](DIAGNOSIS_V2.md)
