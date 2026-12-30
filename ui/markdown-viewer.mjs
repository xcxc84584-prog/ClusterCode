import {UI,$,esc,icon} from './components.mjs';
import {isMarkdown,indexMarkdown} from './markdown-index.mjs';
import {loadMarkdown,renderMarkdown} from './markdown.mjs';
import {downloadLocal} from './message-ui.mjs';
export const canPreviewMarkdown=file=>isMarkdown({kind:'file',name:file.name,mime:file.file?.type});
const labels={
 'zh-TW':['載入 Markdown…','無法預覽，請下載原始文件','上一頁','下一頁','目錄'],
 en:['Loading Markdown…','Preview unavailable; download the original file','Previous','Next','Outline'],
 fr:['Chargement Markdown…','Aperçu indisponible ; téléchargez le fichier','Précédent','Suivant','Sommaire'],
 ja:['Markdown を読み込み中…','プレビュー不可。元のファイルをダウンロードしてください','前へ','次へ','目次'],
 es:['Cargando Markdown…','Vista previa no disponible; descarga el archivo','Anterior','Siguiente','Índice'],
 hi:['Markdown लोड हो रहा है…','पूर्वावलोकन उपलब्ध नहीं; मूल फ़ाइल डाउनलोड करें','पिछला','अगला','सूची']
};
export async function openMarkdownFile(file,{t,locale,logger}){
  const l=labels[locale]??labels.en;
  UI.modal(UI.title(esc(file.name),'<button id="mdDownload" title="'+esc(t('downloadMessage'))+'" aria-label="'+esc(t('downloadMessage'))+'">'+icon('download')+'</button>')+
    '<p role="status" id="mdStatus">'+esc(l[0])+'</p><div id="mdDocumentControls" hidden></div><article id="mdDocumentBody" class="markdown-body"></article>',false,'modal-stage-markdown markdown-dialog');
  const status=$('#mdStatus'),body=$('#mdDocumentBody'),controls=$('#mdDocumentControls');
  $('#mdDownload').onclick=()=>downloadLocal(file.file,file.name);
  try{
    if(file.file.size>2097152)throw new RangeError('MARKDOWN_TOO_LARGE');
    const [lib,source]=await Promise.all([loadMarkdown(),file.file.text()]);
    if(!body.isConnected||body.closest('[inert]'))return;
    const data=indexMarkdown(source);let page=0;
    function show(index){
      page=Math.max(0,Math.min(index,data.blocks.length-1));
      body.innerHTML=renderMarkdown(data.blocks[page]?.source??'',lib);
      status.textContent=(page+1)+' / '+Math.max(1,data.blocks.length);
      prev.disabled=page===0;next.disabled=page>=data.blocks.length-1;
      body.scrollTop=0;
    }
    controls.innerHTML='<button class="choice" id="mdPrev">'+esc(l[2])+'</button><button class="choice" id="mdNext">'+esc(l[3])+'</button>'+
      (data.headings.length?'<select id="mdOutline" aria-label="'+esc(l[4])+'"><option value="">'+esc(l[4])+'</option>'+data.headings.map(h=>'<option value="'+h.block+'">'+esc(' '.repeat(h.level-1)+h.title)+'</option>').join('')+'</select>':'');
    const prev=$('#mdPrev'),next=$('#mdNext'),outline=$('#mdOutline');
    prev.onclick=()=>show(page-1);next.onclick=()=>show(page+1);
    if(outline)outline.onchange=()=>{if(outline.value!=='')show(Number(outline.value));};
    controls.hidden=false;show(0);logger?.emit('markdown.document.opened',{}, {outcome:'ok'});
  }catch{if(body.isConnected){status.textContent=l[1];logger?.emit('markdown.document.opened',{}, {outcome:'failed'});}}
}
