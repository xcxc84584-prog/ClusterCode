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
const accountKeys=["accountData","accountPermission","accountUsage","accountBilling","accountName","accountVisitor","accountUser","accountMember","accountBlocked","accountUnverified","accountCloud","accountNotOpen","accountNoData","accountTokens","accountTokenBill","accountInput","accountOutput","accountCache","accountCacheRate","accountStart","accountEnd","accountAllDates","accountHistory","accountBadDates","accountRecordCount","accountLocalDates","accountStorageUsed","accountLru","accountLruNotice","accountLruFailed","backupPicker","loadOlderMessages","loadedScopeNotice","selectLoaded","offlineUncached","syncPausedQuota","syncConflictNotice"];
const storageUiKeys=["accountCleanup","accountCleanupCloud","accountSync","accountSyncQueued","accountSyncPaused","accountSyncComplete","accountSyncPartial"];
const storageUiWords={
 "zh-TW":["自動清理","雲端空間","雲端同步","等待同步","同步暫停","同步完成","{n} 筆資料僅保留本機：雲端路徑已永久刪除"],
 en:["Automatic cleanup","Cloud space","Cloud sync","Sync queued","Sync paused","Sync complete","{n} records remain local: cloud paths were permanently deleted"],
 fr:["Nettoyage automatique","Espace cloud","Synchronisation cloud","Synchronisation en attente","Synchronisation en pause","Synchronisation terminée","{n} éléments restent locaux : chemins cloud supprimés définitivement"],
 ja:["自動クリーンアップ","クラウド容量","クラウド同期","同期待ち","同期停止","同期完了","{n} 件はローカルのみ：クラウドパスは完全に削除済み"],
 es:["Limpieza automática","Espacio en la nube","Sincronización en la nube","Sincronización en espera","Sincronización en pausa","Sincronización completa","{n} registros solo locales: rutas eliminadas permanentemente"],
 hi:["स्वचालित सफ़ाई","क्लाउड स्थान","क्लाउड सिंक","सिंक की प्रतीक्षा","सिंक रुका","सिंक पूर्ण","{n} रिकॉर्ड केवल स्थानीय हैं: क्लाउड पथ स्थायी रूप से हटाए गए"]
};
const backupKeys=['accountBackup','accountForceSync','accountFolder','accountFolderNone','accountFolderMounted','accountFolderPermission','accountFolderUnsupported','accountFolderRestore','accountFolderDetach','accountFolderMount','accountForceWarning','accountForceUnavailable','accountFolderError','accountFolderNotice','accountForceReview','accountForceStats','accountForceCleaning','accountForceBranches'];
const backupWords={
 'zh-TW':['存儲與備份','雲端強制同步','本地裝置存儲','尚未掛載','已掛載','等待授權','此瀏覽器不支援資料夾存取','恢復本地存儲權限','解除掛載','掛載資料夾','此操作會以當前 IndexedDB 覆寫雲端資料並永久清理副分支。','安全覆寫及永久清理契約尚未啟用，未變更雲端資料。','本地存儲異常','請重新授權已記憶的資料夾。取消後保留掛載記憶及本地資料。','核對文件索引','一致 {same}、不同 {changed}、待上傳 {upload}、未載入 {unloaded}','雲端已更新，永久物件清理排程中','待清除副分支 {n}'],
 en:['Storage & backup','Force cloud sync','Local device storage','Not mounted','Mounted','Permission required','Folder access is unsupported in this browser','Restore local storage permission','Unmount','Mount folder','This operation overwrites cloud data with this device’s IndexedDB and permanently removes side branches.','Safe overwrite and permanent branch cleanup are not enabled. Cloud data was not changed.','Local storage error','Restore access to the remembered folder. Cancelling preserves the mount and local data.','Review file index','Same {same}, changed {changed}, upload {upload}, not loaded {unloaded}','Cloud updated; permanent object cleanup queued','Side branches to remove: {n}'],
 fr:['Stockage et sauvegarde','Forcer la synchronisation cloud','Stockage local','Non monté','Monté','Autorisation requise','Accès aux dossiers non pris en charge','Rétablir l’accès au stockage','Démonter','Monter un dossier','Cette opération écrase le cloud avec IndexedDB et supprime les branches secondaires.','Écrasement et nettoyage sécurisé indisponibles. Données cloud inchangées.','Erreur du stockage local','Autorisez le dossier mémorisé. Annuler préserve le montage et les données.','Vérifier l’index','Identiques {same}, modifiés {changed}, envoi {upload}, non chargés {unloaded}','Cloud mis à jour ; nettoyage définitif en attente','Branches secondaires à supprimer : {n}'],
 ja:['ストレージとバックアップ','クラウド強制同期','ローカル端末ストレージ','未マウント','マウント済み','権限が必要','このブラウザはフォルダアクセス非対応','ストレージ権限を復元','マウント解除','フォルダをマウント','IndexedDB でクラウドを上書きし、副ブランチを完全削除します。','安全な上書きと削除は未対応です。クラウドは変更されていません。','ローカルストレージエラー','記憶されたフォルダを再認証してください。キャンセルしてもデータは保持されます。','ファイル索引の確認','一致 {same}、変更 {changed}、送信 {upload}、未読込 {unloaded}','クラウド更新済み、完全削除を予約','削除する副ブランチ {n}'],
 es:['Almacenamiento y copias','Forzar sincronización cloud','Almacenamiento local','Sin montar','Montado','Permiso necesario','El navegador no admite acceso a carpetas','Restaurar permiso local','Desmontar','Montar carpeta','Esta operación sobrescribe la nube con IndexedDB y elimina las ramas secundarias.','Sobrescritura y limpieza seguras no disponibles. Los datos no han cambiado.','Error de almacenamiento local','Autoriza la carpeta recordada. Cancelar conserva el montaje y los datos.','Revisar índice','Iguales {same}, cambios {changed}, subir {upload}, sin cargar {unloaded}','Nube actualizada; limpieza definitiva en cola','Ramas secundarias a eliminar: {n}'],
 hi:['स्टोरेज और बैकअप','बलपूर्वक क्लाउड सिंक','स्थानीय डिवाइस स्टोरेज','माउंट नहीं है','माउंट किया गया','अनुमति आवश्यक','इस ब्राउज़र में फ़ोल्डर एक्सेस उपलब्ध नहीं','स्थानीय स्टोरेज अनुमति बहाल करें','अनमाउंट','फ़ोल्डर माउंट करें','IndexedDB से क्लाउड ओवरराइट होगा और अतिरिक्त शाखाएँ हटेंगी।','सुरक्षित ओवरराइट और सफाई उपलब्ध नहीं। क्लाउड डेटा नहीं बदला।','स्थानीय स्टोरेज त्रुटि','याद किए गए फ़ोल्डर को अनुमति दें। रद्द करने से डेटा सुरक्षित रहेगा।','फ़ाइल इंडेक्स जाँचें','समान {same}, बदले {changed}, अपलोड {upload}, लोड नहीं {unloaded}','क्लाउड अपडेट हुआ; स्थायी सफाई कतार में','हटाने वाली शाखाएँ: {n}']
};
const backupRecoveryKeys=['accountFolderDenied','accountFolderBlocked','accountFolderHandleUnsupported','accountForceNoLocal','accountForceLimit','accountForceUnloadedBranches'];
const backupRecoveryWords={
 'zh-TW':['無法取得資料夾讀寫權限。請在 Chrome 開啟正式網站，選擇「文件」內自行建立的資料夾並允許讀寫。','瀏覽器阻止開啟資料夾，請以完整瀏覽器重新點擊掛載。','此瀏覽器無法持久保存資料夾權限，請改用支援的瀏覽器。','目前裝置尚未載入任何本地文件，請先正常同步。未變更雲端資料。','超出單次安全同步範圍，未變更雲端資料。','部分副分支尚未載入；為避免資料遺失，已停止強制同步。'],
 en:['Cannot obtain folder write permission. Open the official site in Chrome, select a folder you created within Documents, and allow read/write access.','The browser blocked the folder picker. Open the full browser and tap Mount again.','This browser cannot persist folder access. Use a supported browser.','No files are loaded on this device yet. Sync normally first. Cloud data was not changed.','The safe per-operation sync limit was exceeded. Cloud data was not changed.','Some side branches are not loaded. Force sync was stopped to prevent data loss.'],
 fr:['Accès en écriture refusé. Ouvrez le site dans Chrome, choisissez un dossier créé dans Documents et autorisez la lecture/écriture.','Le navigateur a bloqué le sélecteur. Ouvrez le navigateur complet et réessayez.','Le navigateur ne peut pas mémoriser cet accès. Utilisez un navigateur compatible.','Aucun fichier chargé sur cet appareil. Synchronisez normalement. Données cloud inchangées.','Limite de synchronisation dépassée. Données cloud inchangées.','Des branches ne sont pas chargées. Synchronisation forcée arrêtée pour éviter une perte.'],
 ja:['フォルダの書き込み権限がありません。Chrome で公式サイトを開き、Documents 内に作成したフォルダを選び、読み書きを許可してください。','ブラウザが選択画面をブロックしました。通常のブラウザで再試行してください。','フォルダ権限を保存できません。対応ブラウザをご利用ください。','この端末にはまだファイルがありません。通常同期を先に行ってください。クラウドは未変更です。','安全な同期上限を超えました。クラウドは未変更です。','未読込の副ブランチがあります。データ損失を防ぐため強制同期を停止しました。'],
 es:['No hay permiso de escritura. Abre el sitio en Chrome, elige una carpeta creada en Documentos y permite leer y escribir.','El navegador bloqueó el selector. Abre el navegador completo y vuelve a intentarlo.','Este navegador no puede conservar el permiso de carpeta. Usa uno compatible.','Aún no hay archivos cargados en el dispositivo. Sincroniza normalmente primero. La nube no cambió.','Se superó el límite seguro de sincronización. La nube no cambió.','Hay ramas sin cargar. Se detuvo la sincronización forzada para evitar pérdidas.'],
 hi:['फ़ोल्डर लिखने की अनुमति नहीं मिली। Chrome में साइट खोलें, Documents में बनाया फ़ोल्डर चुनें और पढ़ने-लिखने की अनुमति दें।','ब्राउज़र ने फ़ोल्डर चयन रोका। पूरे ब्राउज़र में दोबारा प्रयास करें।','यह ब्राउज़र फ़ोल्डर अनुमति सुरक्षित नहीं रख सकता। समर्थित ब्राउज़र उपयोग करें।','इस डिवाइस पर फ़ाइलें लोड नहीं हैं। पहले सामान्य सिंक करें। क्लाउड डेटा नहीं बदला।','सुरक्षित सिंक सीमा पार हुई। क्लाउड डेटा नहीं बदला।','कुछ शाखाएँ लोड नहीं हैं। डेटा हानि रोकने के लिए बलपूर्वक सिंक रोका गया।']
};
const accountWords={
 "zh-TW":["帳號數據","權限","用量","帳單","帳號","訪客","普通用戶","會員","已停用","身份尚未驗證","雲端存儲空間","未開放","尚無可用資料","剩餘 Token 額度","Token使用量帳單","累計輸入 TOKEN","累計輸出 TOKEN","累計快取 TOKEN","平均快取命中率","起始日期","結束日期","全部時間","歷史帳單","起始日期不得晚於結束日期","{n} 筆紀錄","日期依裝置時區","已使用 {used} / {total}","LRU 自動清理","開啟時，已刪除的聊天室與單一文件等資料預設保留 24 小時（管理員可調整），到期永久清除；另回收可安全重建的歷史版本。","設定未確認，請重新開啟頁面確認。","選擇 ClusterCode 備份 (.ccb)","載入更早訊息","僅顯示已載入窗口","全選（已載入）","離線且尚未快取","空間已滿，同步暫停","偵測到雲端與本地衝突，已保留雙方版本"],
 "en":["Account data","Access","Usage","Bills","Account","Visitor","Registered user","Member","Blocked","Identity not verified","Cloud storage","Not available","No data available","Remaining tokens","Token usage bill","Input tokens","Output tokens","Cached tokens","Cache hit rate","Start date","End date","All time","Billing records","Start date must not be after end date","{n} records","Dates use device time zone","Used {used} / {total}","LRU automatic cleanup","When enabled, deleted chats and individual files are permanently purged after the configured retention (24 hours by default). Also reclaims safe historical versions.","Setting not confirmed. Reopen this page to check.","Select ClusterCode backup (.ccb)","Load older messages","Showing loaded window only","Select all (loaded)","Offline and not cached","Storage full; sync paused","Conflict detected; both local and cloud versions preserved"],
 "fr":["Données du compte","Accès","Usage","Factures","Compte","Visiteur","Utilisateur inscrit","Membre","Bloqué","Identité non vérifiée","Stockage cloud","Non disponible","Aucune donnée disponible","Jetons restants","Facture d’utilisation des jetons","Jetons entrants","Jetons sortants","Jetons en cache","Taux de cache","Date de début","Date de fin","Toute la période","Historique de facturation","La date de début doit précéder la date de fin","{n} entrées","Dates selon le fuseau de l’appareil","Utilisé : {used} / {total}","Nettoyage automatique LRU","Si activé, les conversations et fichiers supprimés sont purgés définitivement après le délai configuré (24 heures par défaut). Récupère aussi les versions historiques sûres.","Réglage non confirmé. Rouvrez la page.","Choisir une sauvegarde ClusterCode (.ccb)","Charger les messages précédents","Fenêtre chargée uniquement","Tout sélectionner (chargé)","Hors ligne et non mis en cache","Stockage plein ; synchronisation en pause","Conflit détecté ; les deux versions sont conservées"],
 "ja":["アカウントデータ","権限","使用量","明細","アカウント","ゲスト","一般ユーザー","メンバー","利用停止","認証未確認","クラウドストレージ","利用不可","データなし","残りトークン数","トークン使用量明細","入力トークン","出力トークン","キャッシュトークン","キャッシュヒット率","開始日","終了日","全期間","利用明細","開始日は終了日以前に設定してください","{n} 件","端末のタイムゾーンを使用","使用量 {used} / {total}","LRU 自動クリーンアップ","有効時、削除済みのチャットやファイルは設定された保持期間（既定24時間）後に完全削除されます。安全な履歴バージョンも回収します。","設定未確認。ページを開き直してください。","ClusterCode バックアップ (.ccb) を選択","以前のメッセージを読み込む","読み込み済みウィンドウのみ表示","すべて選択（読み込み済み）","オフライン・未キャッシュ","容量不足のため同期停止","競合を検出。双方のバージョンを保持しました"],
 "es":["Datos de cuenta","Acceso","Uso","Facturas","Cuenta","Visitante","Usuario registrado","Miembro","Bloqueado","Identidad sin verificar","Almacenamiento en la nube","No disponible","Sin datos disponibles","Tokens restantes","Factura de uso de tokens","Tokens de entrada","Tokens de salida","Tokens en caché","Tasa de aciertos de caché","Fecha inicial","Fecha final","Todo el período","Historial de facturación","La fecha inicial no puede ser posterior a la final","{n} registros","Fechas según la zona horaria del dispositivo","Usado {used} / {total}","Limpieza automática LRU","Si se activa, los chats y archivos eliminados se purgan tras el plazo configurado (24 horas por defecto). También libera versiones históricas seguras.","Ajuste sin confirmar. Vuelve a abrir la página.","Seleccionar copia de ClusterCode (.ccb)","Cargar mensajes anteriores","Mostrando solo la ventana cargada","Seleccionar todo (cargado)","Sin conexión y sin caché","Almacenamiento lleno; sincronización en pausa","Conflicto detectado; ambas versiones conservadas"],
 "hi":["खाता डेटा","अनुमति","उपयोग","बिल","खाता","अतिथि","पंजीकृत उपयोगकर्ता","सदस्य","अवरुद्ध","पहचान सत्यापित नहीं","क्लाउड स्टोरेज","उपलब्ध नहीं","डेटा उपलब्ध नहीं","शेष टोकन","टोकन उपयोग बिल","इनपुट टोकन","आउटपुट टोकन","कैश टोकन","कैश हिट दर","आरंभ तिथि","समाप्ति तिथि","पूरा समय","बिलिंग इतिहास","आरंभ तिथि समाप्ति तिथि के बाद नहीं हो सकती","{n} रिकॉर्ड","तिथियाँ डिवाइस के समय क्षेत्र में हैं","उपयोग {used} / {total}","LRU स्वचालित सफ़ाई","सक्षम होने पर हटाए गए चैट और फ़ाइलें निर्धारित अवधि (डिफ़ॉल्ट 24 घंटे) के बाद स्थायी रूप से हटती हैं। सुरक्षित ऐतिहासिक संस्करण भी साफ़ होते हैं।","सेटिंग की पुष्टि नहीं हुई। पृष्ठ दोबारा खोलें।","ClusterCode बैकअप (.ccb) चुनें","पुराने संदेश लोड करें","केवल लोड की गई विंडो दिख रही है","सभी चुनें (लोड किए गए)","ऑफ़लाइन और कैश नहीं","स्टोरेज पूर्ण; सिंक रुका हुआ है","विरोध मिला; दोनों संस्करण सुरक्षित रखे गए"]
};
export const locales = Object.keys(langs);
const groups=[
 [historyWords,historyKeys],[cardWords,cardKeys],[chatToolWords,chatToolKeys],
 [agentNameWords,['renameAgent','agentName']],[extraWords,extraKeys],[attachmentWords,attachmentKeys],[viewerWords,viewerKeys],[accountWords,accountKeys],[storageUiWords,storageUiKeys],[backupWords,backupKeys],[backupRecoveryWords,backupRecoveryKeys]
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
