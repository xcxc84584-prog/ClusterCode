const keys = ["agent","files","extensions","chat","editor","module","pending","working","settings","language","palette","custom","reset","active","waiting","error","idle","authorize","retry","config","model","send","placeholder","attach","noPending","save","saved","workspace","mount","guide","stateless","stateful","backup","nodes","branch","clean","task","resolve","cancel","external","externalMsg","empty","authorization","connection","local","online","agentConfig","level","close","fileAdded","noModule"];
const pack = (a, names=keys) => Object.fromEntries(names.map((k, i) => [k, a[i]]));
const langs = {
  "zh-TW": pack(["Agent","文件","擴充","聊天","編輯","模組","待處理","正在工作","設定","語言","著色盤","自訂顏色","還原","執行中","等待中","異常","閒置","授權","重試","配置","模型","發送","向此 Agent 發送訊息…","附件","沒有待處理事項","儲存","已儲存","工作區","掛載模組","開發者指南","無狀態集群","有狀態集群","備份集群","節點","分支","工作樹乾淨","開發任務","處理","取消","外部 Agent","外部 Agent 未提供聊天工作區。","尚無訊息","等待授權","連線異常","本地工作區","正常","Agent 配置","能力等級","關閉","附件已加入","尚未選擇模組"]),
  "en": pack(["Agent","Files","Extensions","Chat","Editor","Module","Needs attention","Working","Settings","Language","Color palette","Custom color","Reset","Running","Waiting","Error","Idle","Authorize","Retry","Configuration","Model","Send","Message this agent…","Attachment","Nothing needs attention","Save","Saved","Workspace","Mount extension","Developer guide","Stateless cluster","Stateful cluster","Backup cluster","Nodes","Branch","Working tree clean","Development task","Resolve","Cancel","External agent","External agent has no chat workspace.","No messages yet","Authorization needed","Connection error","Local workspace","Online","Agent configuration","Capability level","Close","Attachment added","No module selected"]),
  "fr": pack(["Agent","Fichiers","Extensions","Chat","Éditeur","Module","À traiter","En cours","Paramètres","Langue","Palette","Couleur personnalisée","Réinitialiser","Actif","En attente","Erreur","Inactif","Autoriser","Réessayer","Configuration","Modèle","Envoyer","Écrire à cet agent…","Pièce jointe","Aucune action requise","Enregistrer","Enregistré","Espace de travail","Monter un module","Guide développeur","Cluster sans état","Cluster avec état","Cluster de sauvegarde","Nœuds","Branche","Arbre de travail propre","Tâche de développement","Résoudre","Annuler","Agent externe","Aucun espace de chat externe.","Aucun message","Autorisation requise","Erreur de connexion","Espace local","En ligne","Configuration agent","Niveau de capacité","Fermer","Pièce jointe ajoutée","Aucun module sélectionné"]),
  "ja": pack(["Agent","ファイル","拡張","チャット","編集","モジュール","要対応","作業中","設定","言語","カラーパレット","カスタム色","リセット","実行中","待機中","エラー","待機","許可","再試行","構成","モデル","送信","エージェントに送信…","添付","対応事項なし","保存","保存済み","作業領域","拡張を追加","開発者ガイド","ステートレス","ステートフル","バックアップ","ノード","ブランチ","変更なし","開発タスク","対応","キャンセル","外部 Agent","外部 Agent にチャットはありません。","メッセージなし","許可待ち","接続エラー","ローカル作業領域","オンライン","Agent 設定","能力レベル","閉じる","添付を追加しました","モジュール未選択"]),
  "es": pack(["Agente","Archivos","Extensiones","Chat","Editor","Módulo","Pendientes","En curso","Ajustes","Idioma","Paleta","Color personalizado","Restablecer","Ejecutando","En espera","Error","Inactivo","Autorizar","Reintentar","Configuración","Modelo","Enviar","Escribir a este agente…","Adjunto","Sin pendientes","Guardar","Guardado","Espacio de trabajo","Montar módulo","Guía de desarrollo","Clúster sin estado","Clúster con estado","Clúster de respaldo","Nodos","Rama","Árbol de trabajo limpio","Tarea de desarrollo","Resolver","Cancelar","Agente externo","No hay chat para el agente externo.","Sin mensajes","Autorización necesaria","Error de conexión","Espacio local","En línea","Configuración del agente","Nivel de capacidad","Cerrar","Adjunto añadido","Ningún módulo seleccionado"]),
  "hi": pack(["एजेंट","फ़ाइलें","एक्सटेंशन","चैट","संपादक","मॉड्यूल","लंबित","कार्यरत","सेटिंग्स","भाषा","रंग पैलेट","कस्टम रंग","रीसेट","चल रहा","प्रतीक्षा","त्रुटि","निष्क्रिय","अनुमति","पुनः प्रयास","कॉन्फ़िगरेशन","मॉडल","भेजें","एजेंट को संदेश दें…","अटैचमेंट","कोई लंबित कार्य नहीं","सहेजें","सहेजा गया","कार्यस्थल","मॉड्यूल जोड़ें","डेवलपर गाइड","स्टेटलेस क्लस्टर","स्टेटफुल क्लस्टर","बैकअप क्लस्टर","नोड","ब्रांच","कोई बदलाव नहीं","विकास कार्य","हल करें","रद्द करें","बाहरी एजेंट","बाहरी एजेंट का चैट नहीं है।","कोई संदेश नहीं","अनुमति चाहिए","कनेक्शन त्रुटि","स्थानीय कार्यस्थल","ऑनलाइन","एजेंट सेटिंग्स","क्षमता स्तर","बंद करें","अटैचमेंट जोड़ा गया","कोई मॉड्यूल नहीं चुना"])
};
const bwords = {
  'zh-TW': ['綁定', '綁定操作', '綁定管理', '名稱', '連線資訊', '新增綁定', '尚無綁定', '移除', '模擬綁定，不會連線或執行命令', '請輸入名稱與連線資訊'],
  'en': ['Bind', 'Bind connection', 'Manage bindings', 'Name', 'Connection details', 'Add binding', 'No bindings', 'Remove', 'Simulation only; no connection or execution', 'Enter name and connection details'],
  'fr': ['Lier', 'Connexion', 'Gestion', 'Nom', 'Connexion', 'Ajouter', 'Aucune liaison', 'Supprimer', 'Simulation uniquement', 'Saisir le nom et la connexion'],
  'ja': ['連携', '連携操作', '連携管理', '名前', '接続情報', '追加', '連携なし', '削除', 'シミュレーションのみ', '名前と接続情報を入力'],
  'es': ['Vincular', 'Vinculación', 'Gestionar', 'Nombre', 'Conexión', 'Añadir', 'Sin vínculos', 'Eliminar', 'Solo simulación', 'Introduce nombre y conexión'],
  'hi': ['जोड़ें', 'कनेक्शन जोड़ें', 'प्रबंधन', 'नाम', 'कनेक्शन विवरण', 'जोड़ें', 'कोई कनेक्शन नहीं', 'हटाएँ', 'केवल सिमुलेशन', 'नाम और विवरण दर्ज करें']
};
const layoutLabels = {
  'zh-TW': ['收合工具欄', '展開工具欄', '拉伸側邊欄寬度', '關閉側邊欄', '開啟側邊欄'],
  'en': ['Collapse toolbar', 'Expand toolbar', 'Resize sidebar', 'Close sidebar', 'Open sidebar'],
  'fr': ['Réduire la barre', 'Afficher la barre', 'Redimensionner', 'Fermer le panneau', 'Ouvrir le panneau'],
  'ja': ['ツールバーを閉じる', 'ツールバーを開く', 'サイドバーの幅を変更', 'サイドバーを閉じる', 'サイドバーを開く'],
  'es': ['Contraer barra', 'Expandir barra', 'Redimensionar panel', 'Cerrar panel', 'Abrir panel'],
  'hi': ['टूलबार समेटें', 'टूलबार खोलें', 'साइडबार का आकार बदलें', 'साइडबार बंद करें', 'साइडबार खोलें']
};
const lex = ['聊天歷史|新聊天|聊天室|Enter 換行|Enter 發送|開放完全權限|登出|介面配色|自訂配色|自訂風格|無風格|星空風格|風格設定|基準色相|基準明度|飽和度|色階間距|光暈強度|返回預設配色|搜尋聊天|輸入文字…|已完成模擬任務|停止|已登出模擬帳號|返回工作區|模擬輸出|黑|白|晨霧灰|霧霾藍|抹茶綠|薰衣草|暖米色|珊瑚粉|極夜紫', 'History|New chat|Chat room|Enter for newline|Enter to send|Full access|Sign out|Appearance|Colors|Styles|None|Starry sky|Style settings|Hue|Lightness|Saturation|Step|Glow|Back to presets|Search chats|Type a message…|Demo task completed|Stop|Demo signed out|Return to workspace|Demo output|Black|White|Mist|Blue|Matcha|Lavender|Beige|Coral|Night', 'Historique|Nouveau chat|Discussion|Entrée : ligne|Entrée : envoi|Accès complet|Déconnexion|Apparence|Couleurs|Styles|Aucun|Étoiles|Réglages|Teinte|Luminosité|Saturation|Écart|Éclat|Retour|Rechercher|Votre message…|Démo terminée|Arrêter|Déconnecté|Retour|Démo|Noir|Blanc|Brume|Bleu|Matcha|Lavande|Beige|Corail|Nuit', '履歴|新しいチャット|チャット|Enter 改行|Enter 送信|フルアクセス|ログアウト|外観|配色|スタイル|なし|星空|スタイル設定|色相|明度|彩度|間隔|光量|戻る|検索|メッセージ…|デモ完了|停止|ログアウト済み|戻る|デモ出力|黒|白|霧|青|抹茶|ラベンダー|ベージュ|コーラル|夜', 'Historial|Nuevo chat|Chat|Enter nueva línea|Enter enviar|Acceso total|Salir|Apariencia|Colores|Estilos|Ninguno|Estrellas|Ajustes|Tono|Luminosidad|Saturación|Intervalo|Brillo|Volver|Buscar|Mensaje…|Demo finalizada|Detener|Sesión cerrada|Volver|Demo|Negro|Blanco|Niebla|Azul|Matcha|Lavanda|Beige|Coral|Noche', 'इतिहास|नई चैट|चैट|Enter नई पंक्ति|Enter भेजें|पूर्ण पहुँच|लॉग आउट|रूप|रंग|शैली|कोई नहीं|तारे|शैली सेटिंग|रंग|प्रकाश|संतृप्ति|अंतर|चमक|वापस|चैट खोजें|संदेश…|डेमो पूर्ण|रोकें|लॉग आउट|वापस|डेमो|काला|सफेद|धुंध|नीला|हरा|लैवेंडर|बेज|गुलाबी|रात'].map(s => s.split('|'));
const historyWords = {
  'zh-TW': ['聊天管理', '刪除', '取消選取', '全選', '取消全選', '已選取 {n} 項', '確認刪除', '確定刪除 {n} 個聊天室？此操作無法復原。', '已刪除聊天室', '短按開啟 · 長按管理'],
  en: ['Manage chats', 'Delete', 'Cancel selection', 'Select all', 'Deselect all', '{n} selected', 'Confirm deletion', 'Delete {n} chats? This cannot be undone.', 'Chats deleted', 'Tap to open · Hold to manage'],
  fr: ['Gérer les chats', 'Supprimer', 'Annuler la sélection', 'Tout sélectionner', 'Tout désélectionner', '{n} sélectionnés', 'Confirmer la suppression', 'Supprimer {n} chats ? Cette action est irréversible.', 'Chats supprimés', 'Appuyer pour ouvrir · Appui long pour gérer'],
  ja: ['チャット管理', '削除', '選択を解除', 'すべて選択', '全選択解除', '{n} 件選択中', '削除の確認', '{n} 件を削除しますか？復元できません。', 'チャットを削除しました', 'タップで開く · 長押しで管理'],
  es: ['Gestionar chats', 'Eliminar', 'Cancelar selección', 'Seleccionar todo', 'Deseleccionar todo', '{n} seleccionados', 'Confirmar eliminación', '¿Eliminar {n} chats? No se puede deshacer.', 'Chats eliminados', 'Toca para abrir · Mantén pulsado para gestionar'],
  hi: ['चैट प्रबंधन', 'हटाएँ', 'चयन रद्द करें', 'सभी चुनें', 'सभी का चयन हटाएँ', '{n} चयनित', 'हटाने की पुष्टि', '{n} चैट हटाएँ? यह वापस नहीं लिया जा सकता।', 'चैट हटाई गईं', 'खोलने के लिए टैप करें · प्रबंधन के लिए दबाए रखें']
};
const removeAttachment = {
  'zh-TW':'移除附件', en:'Remove attachment', fr:'Retirer la pièce jointe',
  ja:'添付を削除', es:'Quitar adjunto', hi:'अटैचमेंट हटाएँ'
};
const agentNameWords = {
  'zh-TW':['重新命名 Agent','Agent 名稱'], en:['Rename Agent','Agent name'],
  fr:['Renommer l’agent','Nom de l’agent'], ja:['エージェント名を変更','エージェント名'],
  es:['Renombrar agente','Nombre del agente'], hi:['एजेंट का नाम बदलें','एजेंट का नाम']
};
const chatToolKeys=['toolBack','imageLibrary','documentLibrary','favoritesLibrary','referenceChat','workMode','generalMode','agentId','messageActions','editMessage','downloadMessage','favorite','copyMessage','deleteMessageConfirm','copiedMessage','copyFailed','searchKeyword','noSearchResults','batchFailed'];
const chatToolWords={
 'zh-TW':['返回','圖片庫','文件庫','收藏庫','引用','工作模式','一般模式','ID','訊息操作','編輯','下載','收藏','複製','確定刪除此訊息？','已複製訊息','複製失敗','搜尋關鍵字','沒有符合的搜尋結果','批量操作失敗'],
 en:['Back','Images','Files','Favorites','Reference','Work','General','ID','Message actions','Edit','Download','Favorite','Copy','Delete this message?','Message copied','Copy failed','Search keywords','No matching results','Batch operation failed'],
 fr:['Retour','Images','Fichiers','Favoris','Référencer','Travail','Général','ID','Actions du message','Modifier','Télécharger','Favori','Copier','Supprimer ce message ?','Message copié','Échec de copie','Rechercher','Aucun résultat','Échec de l’opération groupée'],
 ja:['戻る','画像庫','文書庫','お気に入り','参照','作業モード','通常モード','ID','メッセージ操作','編集','ダウンロード','お気に入り','コピー','このメッセージを削除しますか？','コピーしました','コピー失敗','キーワード検索','該当する結果なし','一括操作に失敗しました'],
 es:['Volver','Imágenes','Archivos','Favoritos','Referencia','Trabajo','General','ID','Acciones del mensaje','Editar','Descargar','Favorito','Copiar','¿Eliminar este mensaje?','Mensaje copiado','Error de copia','Buscar palabras clave','Sin resultados','Error en la operación por lotes'],
 hi:['वापस','चित्र','फ़ाइलें','पसंदीदा','संदर्भ','कार्य मोड','सामान्य','ID','संदेश क्रियाएँ','संपादित','डाउनलोड','पसंदीदा','कॉपी','यह संदेश हटाएँ?','संदेश कॉपी हुआ','कॉपी विफल','कीवर्ड खोजें','कोई मिलान नहीं','बैच कार्रवाई विफल']
};
const historyKeys = ['historyManage','historyDelete','historyCancelSelection','historySelectAll','historyDeselectAll','historyCount','historyConfirm','historyDeleteText','historyDeleted','historyHint'];
const cardKeys = ['waitingTasks','noWaitingTasks','toGeneral','deleteAgentConfirm'];
const cardWords = {
 'zh-TW':['等待指示','沒有等待中的 Agent','移出工作區','確定刪除此 Agent 與其聊天室？下屬 Agent 將保留。'],
 en:['Awaiting instructions','No agents waiting','Remove from workspace','Delete this agent and its chat? Subagents will be kept.'],
 fr:['En attente d’instructions','Aucun agent en attente','Retirer de l’espace de travail','Supprimer cet agent et son chat ? Les sous-agents seront conservés.'],
 ja:['指示待ち','待機中のエージェントなし','ワークスペースから外す','このエージェントとチャットを削除しますか？子エージェントは保持されます。'],
 es:['Esperando instrucciones','Ningún agente en espera','Quitar del espacio de trabajo','¿Eliminar este agente y su chat? Se conservarán los subagentes.'],
 hi:['निर्देश की प्रतीक्षा','कोई एजेंट प्रतीक्षा में नहीं','कार्यस्थल से हटाएँ','यह एजेंट और चैट हटाएँ? उप-एजेंट सुरक्षित रहेंगे।']
};
const attachmentLimit = {
  'zh-TW': '附件數量或總大小超過上限。',
  en: 'The attachments exceed the count or size limit.',
  fr: 'Les pièces jointes dépassent le nombre ou la taille autorisés.',
  ja: '添付ファイルの数または合計サイズが上限を超えています。',
  es: 'Los adjuntos superan el límite de cantidad o tamaño.',
  hi: 'अटैचमेंट की संख्या या कुल आकार सीमा से अधिक है।'
};
const executionUnavailable = {
  'zh-TW': '尚未連接執行器。訊息僅保留於本頁。',
  en: 'No executor connected. Messages stay in this page.',
  fr: 'Aucun exécuteur connecté. Les messages restent sur cette page.',
  ja: '実行環境に接続されていません。メッセージはこのページに保持されます。',
  es: 'Sin ejecutor conectado. Los mensajes se conservan en esta página.',
  hi: 'निष्पादक कनेक्ट नहीं है। संदेश इसी पेज पर रहते हैं।'
};
const extraKeys=['copyTable','copySvg','copyImage','copyCode','copiedBlock','progress','loading','markdownLoading','markdownUnavailable','markdownPrevious','markdownNext','markdownOutline','diagCharts','diagTerminal','diagResize','diagTitle','diagCommandFailed','attachmentCollection','attachmentCount','downloadCollection','viewAttachment','zoomOut','zoomIn','zoomReset','imageUnavailable','markdownSource','markdownPreview','findInDocument'];
const extraWords={
 'zh-TW':['複製表格','複製 SVG','複製圖片','複製程式碼','已複製區塊','進度','載入中','載入 Markdown…','無法預覽，請下載原始文件','上一頁','下一頁','目錄','圖表','命令視窗','調整圖表與命令視窗大小','診斷','命令執行失敗','附件集合','{n} 個檔案','下載全部 ZIP','檢視附件','縮小','放大','重置縮放','無法顯示圖片','原始碼','預覽','搜尋文件'],
 en:['Copy table','Copy SVG','Copy image','Copy code','Block copied','Progress','Loading','Loading Markdown…','Preview unavailable; download the original file','Previous','Next','Outline','Charts','Terminal','Resize chart and terminal panes','Diagnosis','Command failed','Attachment collection','{n} files','Download all as ZIP','View attachment','Zoom out','Zoom in','Reset zoom','Unable to display image','Source','Preview','Search document'],
 fr:['Copier le tableau','Copier le SVG','Copier l’image','Copier le code','Bloc copié','Progression','Chargement','Chargement Markdown…','Aperçu indisponible ; téléchargez le fichier','Précédent','Suivant','Sommaire','Graphiques','Terminal','Redimensionner les graphiques et le terminal','Diagnostic','Échec de la commande','Collection de pièces jointes','{n} fichiers','Télécharger tout en ZIP','Afficher la pièce jointe','Réduire','Agrandir','Réinitialiser le zoom','Image indisponible','Source','Aperçu','Rechercher dans le document'],
 ja:['表をコピー','SVG をコピー','画像をコピー','コードをコピー','ブロックをコピーしました','進捗','読み込み中','Markdown を読み込み中…','プレビュー不可。元のファイルをダウンロードしてください','前へ','次へ','目次','グラフ','ターミナル','グラフとターミナルのサイズを変更','診断','コマンド失敗','添付ファイル集','{n} ファイル','すべて ZIP でダウンロード','添付を表示','縮小','拡大','倍率をリセット','画像を表示できません','ソース','プレビュー','文書を検索'],
 es:['Copiar tabla','Copiar SVG','Copiar imagen','Copiar código','Bloque copiado','Progreso','Cargando','Cargando Markdown…','Vista previa no disponible; descarga el archivo','Anterior','Siguiente','Índice','Gráficos','Terminal','Cambiar el tamaño de los gráficos y la terminal','Diagnóstico','Error al ejecutar el comando','Colección de adjuntos','{n} archivos','Descargar todo en ZIP','Ver adjunto','Alejar','Acercar','Restablecer zoom','No se puede mostrar la imagen','Código fuente','Vista previa','Buscar en el documento'],
 hi:['तालिका कॉपी करें','SVG कॉपी करें','चित्र कॉपी करें','कोड कॉपी करें','ब्लॉक कॉपी हुआ','प्रगति','लोड हो रहा है','Markdown लोड हो रहा है…','पूर्वावलोकन उपलब्ध नहीं; मूल फ़ाइल डाउनलोड करें','पिछला','अगला','सूची','चार्ट','टर्मिनल','चार्ट और टर्मिनल का आकार बदलें','निदान','कमांड विफल','अटैचमेंट संग्रह','{n} फ़ाइलें','सभी ZIP में डाउनलोड करें','अटैचमेंट देखें','ज़ूम घटाएँ','ज़ूम बढ़ाएँ','ज़ूम रीसेट करें','चित्र नहीं दिख सका','स्रोत','पूर्वावलोकन','दस्तावेज़ खोजें']
};
const attachmentKeys=['attachmentLabel','fileActions','addFiles','renameFile','editFile','downloadSelected','removeSelected','selectionFiles','copyFile','fileSaved','fileChanged'];
const attachmentWords={
 'zh-TW':['附件','檔案操作','新增','重新命名','編輯','確認下載 ({n})','確認移除 ({n})','已選取 {n} 個檔案','複製','已儲存','檔案已變更，請重試'],
 en:['Attachments','File actions','Add','Rename','Edit','Confirm download ({n})','Confirm removal ({n})','{n} files selected','Copy','Saved','File changed; try again'],
 fr:['Pièces jointes','Actions sur le fichier','Ajouter','Renommer','Modifier','Télécharger ({n})','Supprimer ({n})','{n} fichiers sélectionnés','Copier','Enregistré','Fichier modifié ; réessayez'],
 ja:['添付ファイル','ファイル操作','追加','名前を変更','編集','ダウンロード ({n})','削除を確認 ({n})','{n} ファイル選択中','コピー','保存しました','ファイルが変更されました。再試行してください'],
 es:['Adjuntos','Acciones del archivo','Añadir','Renombrar','Editar','Descargar ({n})','Confirmar eliminación ({n})','{n} archivos seleccionados','Copiar','Guardado','El archivo cambió; inténtalo de nuevo'],
 hi:['अटैचमेंट','फ़ाइल कार्रवाइयाँ','जोड़ें','नाम बदलें','संपादित करें','डाउनलोड करें ({n})','हटाने की पुष्टि ({n})','{n} फ़ाइलें चुनी गईं','कॉपी','सहेजा गया','फ़ाइल बदल गई; फिर प्रयास करें']
};
const viewerKeys=['imageBrowseHint','imagePanHint','outlineEmpty','outlineExpand','outlineCollapse','previousMatch','nextMatch','clearSearch'];
const viewerWords={
 'zh-TW':['左右滑動切換・雙指縮放','雙指縮放・拖曳移動圖片','沒有標題','展開','收合','上一個結果','下一個結果','清除搜尋'],
 en:['Swipe to browse · Pinch to zoom','Pinch to zoom · Drag to pan','No headings','Expand','Collapse','Previous match','Next match','Clear search'],
 fr:['Glisser pour changer · Pincer pour zoomer','Pincer pour zoomer · Glisser pour déplacer','Aucun titre','Développer','Réduire','Résultat précédent','Résultat suivant','Effacer la recherche'],
 ja:['左右にスワイプ・ピンチで拡大','ピンチで拡大・ドラッグで移動','見出しなし','展開','折りたたむ','前の一致','次の一致','検索をクリア'],
 es:['Desliza para cambiar · Pellizca para ampliar','Pellizca para ampliar · Arrastra para mover','Sin encabezados','Expandir','Contraer','Coincidencia anterior','Coincidencia siguiente','Borrar búsqueda'],
 hi:['बदलने के लिए स्वाइप करें · ज़ूम के लिए पिंच करें','ज़ूम के लिए पिंच करें · हिलाने के लिए खींचें','कोई शीर्षक नहीं','विस्तार करें','समेटें','पिछला परिणाम','अगला परिणाम','खोज साफ़ करें']
};
const accountKeys=["accountData","accountPermission","accountUsage","accountBilling","accountName","accountVisitor","accountUser","accountMember","accountBlocked","accountUnverified","accountCloud","accountNotOpen","accountNoData","accountTokens","accountTokenBill","accountInput","accountOutput","accountCache","accountCacheRate","accountStart","accountEnd","accountAllDates","accountHistory","accountBadDates","accountRecordCount","accountLocalDates","accountStorageUsed"];
const accountWords={
 "zh-TW":["帳號數據","權限","用量","帳單","帳號","訪客","普通用戶","會員","已停用","身份尚未驗證","雲端存儲空間","未開放","尚無可用資料","剩餘 Token 額度","Token使用量帳單","累計輸入 TOKEN","累計輸出 TOKEN","累計快取 TOKEN","平均快取命中率","起始日期","結束日期","全部時間","歷史帳單","起始日期不得晚於結束日期","{n} 筆紀錄","日期依裝置時區","已使用 {used} / {total}"],
 "en":["Account data","Access","Usage","Bills","Account","Visitor","Registered user","Member","Blocked","Identity not verified","Cloud storage","Not available","No data available","Remaining tokens","Token usage bill","Input tokens","Output tokens","Cached tokens","Cache hit rate","Start date","End date","All time","Billing records","Start date must not be after end date","{n} records","Dates use device time zone","Used {used} / {total}"],
 "fr":["Données du compte","Accès","Usage","Factures","Compte","Visiteur","Utilisateur inscrit","Membre","Bloqué","Identité non vérifiée","Stockage cloud","Non disponible","Aucune donnée disponible","Jetons restants","Facture d’utilisation des jetons","Jetons entrants","Jetons sortants","Jetons en cache","Taux de cache","Date de début","Date de fin","Toute la période","Historique de facturation","La date de début doit précéder la date de fin","{n} entrées","Dates selon le fuseau de l’appareil","Utilisé : {used} / {total}"],
 "ja":["アカウントデータ","権限","使用量","明細","アカウント","ゲスト","一般ユーザー","メンバー","利用停止","認証未確認","クラウドストレージ","利用不可","データなし","残りトークン数","トークン使用量明細","入力トークン","出力トークン","キャッシュトークン","キャッシュヒット率","開始日","終了日","全期間","利用明細","開始日は終了日以前に設定してください","{n} 件","端末のタイムゾーンを使用","使用量 {used} / {total}"],
 "es":["Datos de cuenta","Acceso","Uso","Facturas","Cuenta","Visitante","Usuario registrado","Miembro","Bloqueado","Identidad sin verificar","Almacenamiento en la nube","No disponible","Sin datos disponibles","Tokens restantes","Factura de uso de tokens","Tokens de entrada","Tokens de salida","Tokens en caché","Tasa de aciertos de caché","Fecha inicial","Fecha final","Todo el período","Historial de facturación","La fecha inicial no puede ser posterior a la final","{n} registros","Fechas según la zona horaria del dispositivo","Usado {used} / {total}"],
 "hi":["खाता डेटा","अनुमति","उपयोग","बिल","खाता","अतिथि","पंजीकृत उपयोगकर्ता","सदस्य","अवरुद्ध","पहचान सत्यापित नहीं","क्लाउड स्टोरेज","उपलब्ध नहीं","डेटा उपलब्ध नहीं","शेष टोकन","टोकन उपयोग बिल","इनपुट टोकन","आउटपुट टोकन","कैश टोकन","कैश हिट दर","आरंभ तिथि","समाप्ति तिथि","पूरा समय","बिलिंग इतिहास","आरंभ तिथि समाप्ति तिथि के बाद नहीं हो सकती","{n} रिकॉर्ड","तिथियाँ डिवाइस के समय क्षेत्र में हैं","उपयोग {used} / {total}"]
};
const localFolderKeys=['storageBackup','localDeviceStorage','mountFolder','recoverFolder','mountUnmounted','mountMounted','mountUnsupported','mountPending','mountUnavailable','mountRecoverTitle','mountRecoverText','mountLater','mountRecover','localStorageUsage','localOriginQuota','localPayloadUsage','unmountFolder','rebindFolder','mountDamagedDetached','mountActionFailed'];
const localFolderWords={
 'zh-TW':['存儲與備份','本地裝置存儲','掛載本地資料夾','恢復掛載權限','尚未掛載','已掛載','此瀏覽器不支援持久掛載','需要恢復權限','掛載不可用','恢復本地存儲權限','部分本地存儲操作目前無法使用。','暫不恢復','恢復權限','本地存儲空間','瀏覽器來源配額（估算）','帳號資料量（邏輯）','解除掛載（保留資料）','重新綁定資料夾','資料夾損壞，已解除掛載','掛載操作失敗'],
 en:['Storage & backup','Local device storage','Mount local folder','Restore folder access','Not mounted','Mounted','Persistent folder access is unsupported','Permission required','Mount unavailable','Restore local storage access','Some local storage operations are currently unavailable.','Not now','Restore access','Local storage space','Browser origin quota (estimate)','Account payload (logical)','Disconnect folder (keep data)','Change folder','Damaged folder disconnected','Folder operation failed'],
 fr:['Stockage et sauvegarde','Stockage local','Monter un dossier local','Rétablir l’accès au dossier','Non monté','Monté','Accès persistant non pris en charge','Autorisation requise','Montage indisponible','Rétablir le stockage local','Certaines opérations de stockage sont indisponibles.','Plus tard','Rétablir l’accès','Espace local','Quota du navigateur (estimation)','Données du compte (logiques)','Déconnecter le dossier (conserver les données)','Changer de dossier','Dossier endommagé déconnecté','Échec de l’opération'],
 ja:['ストレージとバックアップ','ローカル端末ストレージ','ローカルフォルダーを接続','フォルダーへのアクセスを復元','未接続','接続済み','永続的なフォルダーアクセスは非対応','アクセス許可が必要','接続できません','ローカルアクセスを復元','一部のストレージ操作を利用できません。','後で','アクセスを復元','ローカルストレージ容量','ブラウザーの使用枠（推定）','アカウントデータ（論理）','接続を解除（データを保持）','フォルダーを変更','破損したフォルダーを解除しました','フォルダー操作に失敗しました'],
 es:['Almacenamiento y copia','Almacenamiento local','Montar carpeta local','Restaurar acceso a la carpeta','Sin montar','Montada','Acceso persistente no compatible','Se requiere permiso','Montaje no disponible','Restaurar acceso al almacenamiento','Algunas operaciones locales no están disponibles.','Ahora no','Restaurar acceso','Espacio local','Cuota del navegador (estimada)','Datos de cuenta (lógicos)','Desconectar carpeta (conservar datos)','Cambiar carpeta','Carpeta dañada desconectada','Error de operación de carpeta'],
 hi:['स्टोरेज और बैकअप','स्थानीय डिवाइस स्टोरेज','स्थानीय फ़ोल्डर माउंट करें','फ़ोल्डर की अनुमति बहाल करें','माउंट नहीं है','माउंट है','स्थायी फ़ोल्डर पहुँच समर्थित नहीं है','अनुमति आवश्यक है','माउंट अनुपलब्ध है','स्थानीय स्टोरेज पहुँच बहाल करें','कुछ स्थानीय स्टोरेज कार्य उपलब्ध नहीं हैं।','अभी नहीं','पहुँच बहाल करें','स्थानीय स्टोरेज स्थान','ब्राउज़र कोटा (अनुमान)','खाता डेटा (तार्किक)','फ़ोल्डर अलग करें (डेटा रखें)','फ़ोल्डर बदलें','क्षतिग्रस्त फ़ोल्डर अलग किया गया','फ़ोल्डर कार्रवाई विफल']
};
const recoveryKeys=['adoptBackupFolder','rebuildBackupCatalog','backupCatalogReady','backupCatalogFailed','backupCatalogWorking'];
const recoveryWords={
 'zh-TW':['連接既有備份資料夾','重建備份目錄','備份目錄重建完成','備份目錄重建失敗','正在驗證備份目錄…'],
 en:['Connect existing backup folder','Rebuild backup catalog','Backup catalog rebuilt','Backup catalog rebuild failed','Verifying backup catalog…'],
 fr:['Connecter un dossier de sauvegarde existant','Reconstruire le catalogue','Catalogue reconstruit','Échec de la reconstruction','Vérification du catalogue…'],
 ja:['既存のバックアップフォルダーを接続','バックアップ一覧を再構築','バックアップ一覧を再構築しました','バックアップ一覧の再構築に失敗','バックアップ一覧を検証中…'],
 es:['Conectar carpeta de copias existente','Reconstruir catálogo de copias','Catálogo reconstruido','Error al reconstruir catálogo','Verificando catálogo…'],
 hi:['मौजूदा बैकअप फ़ोल्डर जोड़ें','बैकअप सूची फिर बनाएँ','बैकअप सूची पुनर्निर्मित','बैकअप सूची पुनर्निर्माण विफल','बैकअप सूची सत्यापित हो रही है…']
};
const documentKeys=['documentName','documentCreate','documentMember','documentRequest','documentRelease','documentSub','documentSwitch','documentChoose','documentEditing','documentReadonly','documentPersisting','documentPending','documentReject','documentRejectAsk','documentWait','documentTransferring','documentSyncWait','documentProtect'];
const documentWords={
 'zh-TW':['文件名稱','建立文件','主／子文件','取得編輯身份','釋放編輯身份','建立子文件','切換為主文件','選擇文件','現任編輯者','唯讀','正在保存工作資料','待提交（本地工作已保存）','拒絕身份交接','是否拒絕身份交接？','等待身份回應','身份交接中','等待資料同步','請先提交工作資料；若無法提交，建立子文件保存修改。'],
 en:['File name','Create document','File member','Request editing access','Release editing access','Create subfile','Set as main file','Select a file','Current editor','Read-only','Saving working data','Pending commit (local work saved)','Reject handoff','Reject identity handoff?','Waiting for response','Transferring access','Waiting for data validation','Commit working data first, or create a subfile to preserve unsaved edits.'],
 fr:['Nom du fichier','Créer un document','Membre du fichier','Demander la modification','Libérer la modification','Créer un sous-fichier','Définir comme principal','Choisir un fichier','Éditeur actuel','Lecture seule','Enregistrement du travail','Validation en attente (travail local enregistré)','Refuser le transfert','Refuser le transfert ?','En attente de réponse','Transfert en cours','Validation des données','Validez le travail ou créez un sous-fichier pour conserver les modifications.'],
 ja:['ファイル名','文書を作成','メイン／サブファイル','編集権限を取得','編集権限を解放','サブファイルを作成','メインファイルに設定','ファイルを選択','現在の編集者','読み取り専用','作業データを保存中','コミット待ち（ローカル保存済み）','引き継ぎを拒否','権限の引き継ぎを拒否しますか？','応答を待っています','権限を引き継ぎ中','データの検証を待っています','作業をコミットするか、サブファイルを作成して変更を保護してください。'],
 es:['Nombre del archivo','Crear documento','Miembro del archivo','Solicitar edición','Liberar edición','Crear subarchivo','Establecer como principal','Seleccionar archivo','Editor actual','Solo lectura','Guardando datos de trabajo','Confirmación pendiente (trabajo local guardado)','Rechazar traspaso','¿Rechazar el traspaso?','Esperando respuesta','Transfiriendo acceso','Esperando validación','Confirma el trabajo o crea un subarchivo para conservar los cambios.'],
 hi:['फ़ाइल का नाम','दस्तावेज़ बनाएँ','फ़ाइल सदस्य','संपादन अनुमति माँगें','संपादन अनुमति छोड़ें','उपफ़ाइल बनाएँ','मुख्य फ़ाइल बनाएँ','फ़ाइल चुनें','वर्तमान संपादक','केवल पढ़ें','कार्य डेटा सहेज रहे हैं','कमिट लंबित (स्थानीय कार्य सहेजा गया)','हस्तांतरण अस्वीकार करें','पहचान हस्तांतरण अस्वीकार करें?','उत्तर की प्रतीक्षा','अनुमति हस्तांतरण जारी','डेटा सत्यापन की प्रतीक्षा','कार्य कमिट करें या बदलाव सुरक्षित रखने के लिए उपफ़ाइल बनाएँ।']
};
const rangeKeys=['documentImport','documentPrevious','documentNext','documentOffset','documentJump','documentDownload'];
const rangeWords={
 'zh-TW':['匯入 UTF-8 文件','上一段','下一段','位元組位置','跳轉','下載文件'],
 en:['Import UTF-8 file','Previous range','Next range','Byte offset','Go to offset','Download document'],
 fr:['Importer un fichier UTF-8','Plage précédente','Plage suivante','Position en octets','Aller à la position','Télécharger le document'],
 ja:['UTF-8 ファイルを読み込む','前の範囲','次の範囲','バイト位置','位置へ移動','文書をダウンロード'],
 es:['Importar archivo UTF-8','Rango anterior','Rango siguiente','Posición en bytes','Ir a la posición','Descargar documento'],
 hi:['UTF-8 फ़ाइल आयात करें','पिछला भाग','अगला भाग','बाइट स्थिति','स्थिति पर जाएँ','दस्तावेज़ डाउनलोड करें']
};
const cacheKeys=['localCacheCapacity','localCacheUsed','localCacheEvicted','localCacheAuto','localBackupBytes','localCapacitySetting','localBrowserStorage','localCacheLimitLabel','localUsageDetails'];
const cacheWords={
 'zh-TW':['本地資料上限（MB）','IndexedDB 區塊資料','本地淘汰池','自動','有效備份資料','容量設定（MB）','瀏覽器存儲','本地資料上限','詳細資料'],
 en:['Local Data limit (MB)','IndexedDB block data','Local evicted pool','Auto','Valid backup data','Capacity (MB)','Browser storage','Local data limit','Details'],
 fr:['Limite locale (Mo)','Blocs IndexedDB','Données locales évincées','Auto','Sauvegardes valides','Capacité (Mo)','Stockage navigateur','Limite locale','Détails'],
 ja:['ローカルデータ上限（MB）','IndexedDB ブロックデータ','退避データプール','自動','有効なバックアップ','容量設定（MB）','ブラウザー保存領域','ローカル上限','詳細'],
 es:['Límite local (MB)','Bloques IndexedDB','Datos locales evacuados','Auto','Copias válidas','Capacidad (MB)','Almacenamiento web','Límite local','Detalles'],
 hi:['स्थानीय डेटा सीमा (MB)','IndexedDB ब्लॉक डेटा','स्थानीय निकासी पूल','स्वतः','मान्य बैकअप डेटा','क्षमता (MB)','ब्राउज़र स्टोरेज','स्थानीय डेटा सीमा','विवरण']
};
const branchKeys=['documentBranches','documentBranchSearch','documentBranchEmpty'];
const branchWords={
 'zh-TW':['文件版本分支','搜尋主／子文件','找不到符合的文件'],
 en:['Document version branches','Search main/subfiles','No matching files'],
 fr:['Branches de version','Rechercher les fichiers','Aucun fichier correspondant'],
 ja:['文書バージョン分岐','メイン／サブファイルを検索','一致するファイルがありません'],
 es:['Ramas de versión','Buscar archivos principales y secundarios','No hay archivos coincidentes'],
 hi:['दस्तावेज़ संस्करण शाखाएँ','मुख्य/उपफ़ाइलें खोजें','कोई मेल खाती फ़ाइल नहीं']
};
const storageActionKeys=['storageActions','storageVerify','storageSync','storageMove','storageConfirmSync','storageConfirmMove','storagePrepare','storageWrite','storageValidate','storageEvict','storageComplete','storageFailed','storageManage','storageSourceRequired','storageSourceDamaged','storageMountRetry','storageMountHealthy','storagePartial','storageMissingBlocks','storageUnbacked','storageAuditIncomplete','storagePendingWork'];
const storageActionWords={
 'zh-TW':['操作','驗證','一般同步','轉移同步','將未提交資料保存至本地掛載資料夾（含待提交工作）。再次點擊「一般同步」確認。','建立完整備份並驗證後，轉移受管理資料區塊以釋放 IndexedDB 空間；保留索引、歷史與未完成工作。再次點擊「轉移同步」確認。','準備中','寫入／讀取資料','完整性驗證','清理 IndexedDB','完成','操作失敗','資料夾管理','部分資料仍在舊存儲庫，請選擇包含該存儲庫的上層資料夾，或重新掛載原存儲庫。','舊存儲庫資料損壞；請保留資料並從已驗證備份恢復。','正在核對掛載狀態，請稍後重試','新掛載正常，舊資料待恢復','部分備份已驗證 · 掛載可用','待恢復區塊','尚未建立備份','資料來源待檢查','未保存工作'],
 en:['Actions','Verify','Sync','Transfer','Save pending data and work to the mounted folder. Select Sync again to confirm.','Create and verify a full backup, then relocate managed data blocks out of IndexedDB; retain indexes, history and pending work. Select Transfer again to confirm.','Preparing','Writing / reading data','Verifying integrity','Releasing IndexedDB space','Complete','Operation failed','Folder management','Some data is in a previous repository. Select its parent folder or reconnect the original repository.','Previous repository data is damaged; preserve it and recover from a verified backup.','Checking the mount; try again shortly','New mount ready; previous data needs recovery','Partial backup verified · mount ready','Missing blocks','No backup recorded','Live data audit incomplete','Unsaved work'],
 fr:['Actions','Vérifier','Synchroniser','Transférer','Enregistrer les données et travaux en attente dans le dossier monté. Appuyer à nouveau pour confirmer.','Créer et vérifier une copie complète, puis déplacer les blocs hors d’IndexedDB ; conserver index, historique et travail en attente. Appuyer à nouveau pour confirmer.','Préparation','Lecture / écriture','Vérification de l’intégrité','Libération d’IndexedDB','Terminé','Échec','Gestion du dossier','Des données sont dans un ancien dépôt. Sélectionnez son dossier parent ou reconnectez le dépôt original.','Ancien dépôt endommagé ; conservez-le et restaurez depuis une copie vérifiée.','Vérification du montage ; réessayez bientôt','Nouveau dossier prêt ; anciennes données à restaurer','Sauvegarde partielle vérifiée','Blocs manquants','Aucune sauvegarde','Contrôle des données incomplet','Travail non sauvegardé'],
 ja:['操作','検証','通常同期','移行同期','保留中のデータと作業を接続フォルダーに保存します。再度通常同期を押して確認します。','完全バックアップを検証して管理ブロックを移行します。索引・履歴・保留作業は保持されます。再度移行同期を押して確認します。','準備中','読み書き中','整合性を検証','IndexedDB の容量解放','完了','操作に失敗','フォルダー管理','データの一部が以前の保管庫にあります。親フォルダーを選択するか、元の保管庫を再接続してください。','以前の保管庫のデータが破損しています。保持し、検証済みバックアップから復元してください。','接続を確認中です。後で再試行してください','新しい接続は正常、以前のデータは復元待ち','部分バックアップを検証済み','未復元ブロック','バックアップ未作成','データの確認が必要','未保存の作業'],
 es:['Acciones','Verificar','Sincronizar','Transferir','Guardar los datos y el trabajo pendientes en la carpeta montada. Pulsa de nuevo para confirmar.','Crear y verificar una copia completa y trasladar los bloques de IndexedDB; conservar índices, historial y trabajo pendiente. Pulsa de nuevo para confirmar.','Preparando','Lectura / escritura','Verificando integridad','Liberando espacio de IndexedDB','Completado','Error de operación','Gestión de carpeta','Hay datos en un repositorio anterior. Selecciona su carpeta principal o vuelve a conectar el repositorio original.','Repositorio anterior dañado; consérvalo y restaura desde una copia verificada.','Comprobando el montaje; vuelve a intentarlo','Nuevo montaje listo; datos anteriores pendientes de recuperar','Copia parcial verificada','Bloques pendientes','Sin copia de seguridad','Datos pendientes de verificar','Trabajo sin guardar'],
 hi:['कार्रवाई','सत्यापित करें','सिंक','स्थानांतरण','लंबित डेटा और कार्य को माउंट किए गए फ़ोल्डर में सहेजें। पुष्टि के लिए फिर दबाएँ।','पूर्ण बैकअप सत्यापित करके IndexedDB से प्रबंधित ब्लॉक स्थानांतरित करें; इंडेक्स, इतिहास और लंबित कार्य सुरक्षित रखें। पुष्टि के लिए फिर दबाएँ।','तैयारी','डेटा पढ़ना / लिखना','अखंडता सत्यापन','IndexedDB स्थान खाली करना','पूर्ण','कार्रवाई विफल','फ़ोल्डर प्रबंधन','कुछ डेटा पुराने संग्रह में है। उसका मूल फ़ोल्डर चुनें या पुराना संग्रह फिर जोड़ें।','पुराने संग्रह का डेटा क्षतिग्रस्त है; उसे रखें और सत्यापित बैकअप से बहाल करें।','माउंट जाँच जारी है; फिर प्रयास करें','नया माउंट तैयार है; पुराने डेटा की पुनर्प्राप्ति बाकी है','आंशिक बैकअप सत्यापित','लंबित ब्लॉक','कोई बैकअप नहीं','डेटा की जाँच बाकी है','असहेजा कार्य']
};
export const locales = Object.keys(langs);
const disasterKeys=['backupDataRestoring','backupDataRestored','backupLocalPreserved','backupSelectRepository','backupVerifiedOnly'];
const disasterWords={
 'zh-TW':['正在背景重建備份資料…','目錄恢復完成（資料按需驗證與載入）','備份目錄已重建，保留本機現有資料','發現多個存儲庫，請直接選擇要恢復的 ClusterCode 子資料夾','既有備份驗證完成（未寫入最新資料）'],
 en:['Rebuilding backup data in background…','Catalog restored (data verified and loaded on demand)','Catalog rebuilt; existing local data preserved','Multiple repositories found. Select the ClusterCode subfolder to restore.','Existing backup verified; no new data written.'],
 fr:['Reconstruction des données en arrière-plan…','Restauration terminée (pièces jointes à la demande)','Catalogue reconstruit ; données locales conservées','Plusieurs dépôts trouvés. Sélectionnez le sous-dossier ClusterCode à restaurer.','Sauvegarde vérifiée ; aucune nouvelle donnée écrite.'],
 ja:['バックグラウンドで復元中…','復元完了（添付は必要時に読み込み）','カタログを再構築し、ローカルデータを保持しました','複数の保管庫があります。復元する ClusterCode サブフォルダーを選択してください。','既存バックアップの検証完了（新規データは未書き込み）'],
 es:['Reconstruyendo datos en segundo plano…','Restaurado (adjuntos bajo demanda)','Catálogo reconstruido; datos locales conservados','Hay varios repositorios. Selecciona la subcarpeta ClusterCode que deseas restaurar.','Copia verificada; no se escribieron datos nuevos.'],
 hi:['बैकअप डेटा पृष्ठभूमि में बहाल हो रहा है…','बहाली पूरी (अटैचमेंट ज़रूरत पर लोड होंगे)','सूची फिर बनी; मौजूदा स्थानीय डेटा सुरक्षित है','कई संग्रह मिले। बहाली के लिए ClusterCode उपफ़ोल्डर चुनें।','मौजूदा बैकअप सत्यापित; नया डेटा नहीं लिखा गया।']
};
const groups=[
 [disasterWords,disasterKeys],
 [historyWords,historyKeys],[cardWords,cardKeys],[chatToolWords,chatToolKeys],
 [agentNameWords,['renameAgent','agentName']],[extraWords,extraKeys],[attachmentWords,attachmentKeys],[viewerWords,viewerKeys],[accountWords,accountKeys],[localFolderWords,localFolderKeys],[recoveryWords,recoveryKeys],[documentWords,documentKeys],[rangeWords,rangeKeys],[cacheWords,cacheKeys],[branchWords,branchKeys],[storageActionWords,storageActionKeys]
];
const catalogs=Object.fromEntries(locales.map(locale=>[locale,{
 ...langs[locale],...Object.assign({},...groups.map(([table,names])=>pack(table[locale]||[],names))),
 attachmentLimit:attachmentLimit[locale],executionUnavailable:executionUnavailable[locale],
 removeAttachment:removeAttachment[locale]
}]));
// Audit actual locale entries, before the runtime English fallback can mask
// omissions, and check indexed packs against the same six-locale contract.
export function localePackIssues(table,size=1){
 return locales.filter(locale=>{
   const value=table[locale],values=Array.isArray(value)?value:[value];
   return values.length!==size||values.some(text=>typeof text!=='string'||!text.trim());
 });
}
export function localizationIssues(){
 const issues=[];
 for(const [i,locale] of locales.entries()){
   for(const [table,names] of groups)if(table[locale]?.length!==names.length)issues.push(locale+': '+names[0]+' count');
   for(const [key,value] of Object.entries(catalogs.en)){
     const text=catalogs[locale][key];
     if(typeof text!=='string'||!text.trim())issues.push(locale+': '+key);
     else if((value?.match(/\{[a-z]+\}/g)||[]).sort().join()!==(text.match(/\{[a-z]+\}/g)||[]).sort().join())issues.push(locale+': '+key+' placeholders');
   }
   for(const [name,table,expected] of [['appearance',lex[i],35],['binding',bwords[locale],10],['layout',layoutLabels[locale],5]]){
     if(table?.length!==expected||table.some(value=>typeof value!=='string'||!value.trim()))issues.push(locale+': '+name);
   }
 }
 return issues;
}
export function translations(locale) {
 const index=locales.indexOf(locale),words=catalogs[locale]||catalogs.en;
 return {
   t:key=>words[key]||catalogs.en[key]||key,
   label:i=>lex[index<0?1:index][i],
   binding:i=>(bwords[locale]||bwords.en)[i],
   layout:i=>(layoutLabels[locale]||layoutLabels.en)[i]
 };
}
