# Attachment and viewer UI

Reference implementation: Cluster New-o2 commit `85b9b4f`,
`modules/chat/attachment-cards.mjs`, `image-viewer.mjs`, `markdown-viewer.mjs`
and `docs/VIEWER-MODULE-API.md`. ClusterCode retains its existing local File/Blob
room store, modal manager, Markdown renderer and native ZIP exporter instead
of introducing a base64 store or duplicate parser.

- A single file shows a type badge, filename and size; multiple files collapse
  into a collection. Draft collections can add/remove files; sent attachments
  remain immutable and can be individually downloaded or exported as a ZIP.
- Native file picker, paste and drop share the same count and byte limit
  (64 files, 100 MiB per draft by default). No automatic send.
- PNG/JPEG preview uses a bounded header check (20 MiB, 24 million pixels,
  maximum dimension 16384), navigation, wheel/pinch zoom, pan and reset.
  Other formats remain download-only; existing small SVG library thumbnails
  remain isolated image resources. Viewer object URLs are revoked on replacement
  and close. The gallery retains its bounded URL cache.
- Markdown uses the existing sanitized BVnote renderer, outline and page index,
  adds search, read-only source, zoom, download and return to collection.
  It is a read-only attachment viewer, not a mounted-file editor.
- Local contracts registered through the existing UI catalog:
  `ui.attachment.add`, `ui.attachment.collection`, `ui.attachment.open`.
  These resolve current-room File handles only; no server-side file access,
  cloud storage, or cross-room access is introduced. Browser handles still
  follow the existing page lifecycle.
- Collection and image-view events use existing local logger and telemetry
  schemas. File names and contents do not cross telemetry.


## PR38 後續改善

- Markdown、圖片、設定、帳號及綁定等標題列關閉鍵共用單一 X glyph、明確圓角描邊與主題文字色；不改關閉動作及檢視器既有按鈕位置。
- Markdown 目錄展開狀態僅改箭頭方向，操作時使用主題低階背景，保留 44px 高度及焦點提示。展開不再套用工具列高階 pressed 色塊。
- 檔案集合 ZIP 與訊息批量下載共用進度與取消事件。集合下載期間保持原彈窗並暫停其他操作；取消或關閉中止後續 ZIP 工作，避免已離開的彈窗重新出現。已直接交付瀏覽器的單檔下載不可回收。
