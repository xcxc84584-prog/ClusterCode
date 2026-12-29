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

## 管理頁面（基礎 UI）

- `/ClusterCode/log/`：用戶名單、用戶篩選、日誌查詢、等級及時間區間、游標分頁。
- `/ClusterCode/supplier/`：服務與供應商映射、已註冊供應商、供應商候選切換、檢驗項目／類型／柱狀或折線圖／時間區間、最近一分鐘平均值列表。
- 既有設定選單提供兩個入口。介面沿用既有六語系與著色盤偏好。
- 本階段僅建立 UI 與資料來源契約；尚無登入／後端管理 API，正式入口不接入服務、不生成模擬資料且不執行管理變更。見 [ADMIN_UI.md](ADMIN_UI.md)。
- 在已安裝 Playwright/Chromium 的環境執行 `python admin_browser_test.py`。
