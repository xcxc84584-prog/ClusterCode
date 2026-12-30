import {UI,$,esc,icon} from './components.mjs';
import {isMarkdown,indexMarkdown} from './markdown-index.mjs';
import {loadMarkdown,renderMarkdown} from './markdown.mjs';
import {mountMarkdownCopy} from './markdown-copy.mjs';
import {downloadLocal} from './message-ui.mjs';
export const canPreviewMarkdown=file=>isMarkdown({kind:'file',name:file.name,mime:file.file?.type});
export async function openMarkdownFile(file,{t,logger,toast}){
  UI.modal(UI.title(esc(file.name),'<button id="mdDownload" title="'+esc(t('downloadMessage'))+'" aria-label="'+esc(t('downloadMessage'))+'">'+icon('download')+'</button>')+
    '<p role="status" id="mdStatus">'+esc(t('markdownLoading'))+'</p><div id="mdDocumentControls" hidden></div><article id="mdDocumentBody" class="markdown-body"></article>',false,'modal-stage-markdown markdown-dialog');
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
      mountMarkdownCopy(body,{t,toast});
      status.textContent=(page+1)+' / '+Math.max(1,data.blocks.length);
      prev.disabled=page===0;next.disabled=page>=data.blocks.length-1;
      body.scrollTop=0;
    }
    controls.innerHTML='<button class="choice" id="mdPrev">'+esc(t('markdownPrevious'))+'</button><button class="choice" id="mdNext">'+esc(t('markdownNext'))+'</button>'+
      (data.headings.length?'<select id="mdOutline" aria-label="'+esc(t('markdownOutline'))+'"><option value="">'+esc(t('markdownOutline'))+'</option>'+data.headings.map(h=>'<option value="'+h.block+'">'+esc(' '.repeat(h.level-1)+h.title)+'</option>').join('')+'</select>':'');
    const prev=$('#mdPrev'),next=$('#mdNext'),outline=$('#mdOutline');
    prev.onclick=()=>show(page-1);next.onclick=()=>show(page+1);
    if(outline)outline.onchange=()=>{if(outline.value!=='')show(Number(outline.value));};
    controls.hidden=false;show(0);logger?.emit('markdown.document.opened',{}, {outcome:'ok'});
  }catch{if(body.isConnected){status.textContent=t('markdownUnavailable');logger?.emit('markdown.document.opened',{}, {outcome:'failed'});}}
}
