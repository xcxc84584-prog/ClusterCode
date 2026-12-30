import {UI,$,esc,icon} from './components.mjs';
import {isMarkdown,indexMarkdown} from './markdown-index.mjs';
import {loadMarkdown,renderMarkdown} from './markdown.mjs';
import {mountMarkdownCopy} from './markdown-copy.mjs';
import {downloadLocal} from './message-ui.mjs';
export const canPreviewMarkdown=file=>isMarkdown({kind:'file',name:file.name,mime:file.file?.type});
export async function openMarkdownFile(file,{t,logger,toast,back}){
  UI.modal(UI.title(esc(file.name),(back?'<button id="mdBack" title="'+esc(t('toolBack'))+'" aria-label="'+esc(t('toolBack'))+'">'+icon('back')+'</button>':'')+'<button id="mdDownload" title="'+esc(t('downloadMessage'))+'" aria-label="'+esc(t('downloadMessage'))+'">'+icon('download')+'</button>')+
    '<p role="status" id="mdStatus">'+esc(t('markdownLoading'))+'</p><div id="mdDocumentControls" hidden></div><article id="mdDocumentBody" class="markdown-body"></article><textarea id="mdSource" readonly hidden aria-label="'+esc(t('markdownSource'))+'"></textarea>',false,'modal-stage-markdown markdown-dialog');
  const status=$('#mdStatus'),body=$('#mdDocumentBody'),controls=$('#mdDocumentControls');
  if(back)$('#mdBack').onclick=back;
  $('#mdDownload').onclick=()=>downloadLocal(file.file,file.name);
  try{
    if(file.file.size>2097152)throw new RangeError('MARKDOWN_TOO_LARGE');
    const [lib,source]=await Promise.all([loadMarkdown(),file.file.text()]);
    if(!body.isConnected||body.closest('[inert]'))return;
    const data=indexMarkdown(source);let page=0,raw=false,scale=1;const rawBody=$('#mdSource');rawBody.value=source;
    function show(index){
      page=Math.max(0,Math.min(index,data.blocks.length-1));
      body.innerHTML=renderMarkdown(data.blocks[page]?.source??'',lib);
      mountMarkdownCopy(body,{t,toast});
      status.textContent=(page+1)+' / '+Math.max(1,data.blocks.length);
      prev.disabled=page===0;next.disabled=page>=data.blocks.length-1;
      body.scrollTop=0;
    }
    controls.innerHTML='<button id="mdZoomOut" aria-label="'+esc(t('zoomOut'))+'">−</button><button id="mdZoomFit" aria-label="'+esc(t('zoomReset'))+'">100%</button><button id="mdZoomIn" aria-label="'+esc(t('zoomIn'))+'">+</button><button class="choice" id="mdMode" aria-pressed="false">'+esc(t('markdownSource'))+'</button><input id="mdSearch" type="search" maxlength="128" placeholder="'+esc(t('findInDocument'))+'" aria-label="'+esc(t('findInDocument'))+'"><button class="choice" id="mdFind">'+esc(t('markdownNext'))+'</button>'+'<button class="choice" id="mdPrev">'+esc(t('markdownPrevious'))+'</button><button class="choice" id="mdNext">'+esc(t('markdownNext'))+'</button>'+
      (data.headings.length?'<select id="mdOutline" aria-label="'+esc(t('markdownOutline'))+'"><option value="">'+esc(t('markdownOutline'))+'</option>'+data.headings.map(h=>'<option value="'+h.block+'">'+esc(' '.repeat(h.level-1)+h.title)+'</option>').join('')+'</select>':'');
    const prev=$('#mdPrev'),next=$('#mdNext'),outline=$('#mdOutline');
    function zoom(value){scale=Math.max(.75,Math.min(2.5,value));body.style.fontSize=(scale*100)+'%';rawBody.style.fontSize=(13*scale)+'px';$('#mdZoomFit').textContent=Math.round(scale*100)+'%'}
    $('#mdZoomOut').onclick=()=>zoom(scale/1.2);$('#mdZoomIn').onclick=()=>zoom(scale*1.2);$('#mdZoomFit').onclick=()=>zoom(1);
    $('#mdMode').onclick=()=>{raw=!raw;rawBody.hidden=!raw;body.hidden=raw;$('#mdMode').textContent=t(raw?'markdownPreview':'markdownSource');$('#mdMode').setAttribute('aria-pressed',String(raw));prev.disabled=raw||page===0;next.disabled=raw||page===data.blocks.length-1;if(outline)outline.disabled=raw};
    function find(){
      const q=$('#mdSearch').value.trim().toLocaleLowerCase();if(!q)return;
      if(raw){const i=source.toLocaleLowerCase().indexOf(q,rawBody.selectionEnd),match=i<0?source.toLocaleLowerCase().indexOf(q):i;if(match>=0){rawBody.focus();rawBody.setSelectionRange(match,match+q.length)}else toast?.(t('noSearchResults'));return;}
      for(let n=1;n<=data.blocks.length;n++){const i=(page+n)%data.blocks.length;if(data.blocks[i].source.toLocaleLowerCase().includes(q)){show(i);return}}
      toast?.(t('noSearchResults'));
    }
    $('#mdFind').onclick=find;$('#mdSearch').onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();find()}};
    prev.onclick=()=>show(page-1);next.onclick=()=>show(page+1);
    if(outline)outline.onchange=()=>{if(outline.value!=='')show(Number(outline.value));};
    controls.hidden=false;show(0);logger?.emit('markdown.document.opened',{}, {outcome:'ok'});
  }catch{if(body.isConnected){status.textContent=t('markdownUnavailable');logger?.emit('markdown.document.opened',{}, {outcome:'failed'});}}
}
