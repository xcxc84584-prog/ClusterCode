import {UI,$,esc,icon} from './components.mjs';
import {isMarkdown} from './markdown-index.mjs';
import {loadMarkdown,renderMarkdown} from './markdown.mjs';
import {mountMarkdownCopy} from './markdown-copy.mjs';
import {downloadLocal} from './message-ui.mjs';
import {attachmentSize} from './attachment.mjs';

export const canPreviewMarkdown=file=>isMarkdown({kind:'file',name:file.name,mime:file.file?.type});
const button=(id,glyph,label,extra='')=>'<button type="button" id="'+id+'" aria-label="'+esc(label)+'" title="'+esc(label)+'" '+extra+'>'+icon(glyph)+'</button>';
export async function openMarkdownFile(file,{t,logger,toast,back,save,locale='zh-TW',edit=false}){
  UI.modal('<header class="md-view-header"><div class="md-view-left">'+button('mdOutline','toc',t('markdownOutline'),'aria-expanded="false" disabled')+(back?button('mdBack','back',t('toolBack')):'')+'</div>'+
    '<div class="md-view-meta" title="'+esc(file.name)+'"><strong>'+esc(file.name)+'</strong><small id="mdSize">'+attachmentSize(file.file.size,locale)+'</small></div><div class="md-view-right">'+button('mdDownload','download',t('downloadMessage'))+button('mdClose','close',t('close'))+'</div></header>'+
    '<div class="md-view-main"><article id="mdDocumentBody" class="markdown-body"></article><textarea id="mdSource" readonly hidden aria-label="'+esc(t('markdownSource'))+'" spellcheck="false"></textarea><nav id="mdOutlinePanel" hidden aria-label="'+esc(t('markdownOutline'))+'"></nav><p role="status" id="mdStatus">'+esc(t('markdownLoading'))+'</p></div>'+
    '<footer id="mdDocumentControls">'+button('mdSave','save',t('save'),'disabled')+button('mdMode','source',t('markdownSource'),'disabled aria-pressed="false"')+
    '<div class="md-search"><input id="mdSearch" type="search" maxlength="128" placeholder="'+esc(t('findInDocument'))+'" aria-label="'+esc(t('findInDocument'))+'" disabled><small id="mdCount" aria-live="polite"></small></div>'+
    button('mdPrev','up',t('markdownPrevious'),'disabled')+button('mdFind','down',t('markdownNext'),'disabled')+'</footer>',false,'modal-stage-markdown markdown-dialog');
  const status=$('#mdStatus'),body=$('#mdDocumentBody'),sourceEl=$('#mdSource'),outline=$('#mdOutline'),panel=$('#mdOutlinePanel'),mode=$('#mdMode'),saveBtn=$('#mdSave'),search=$('#mdSearch'),count=$('#mdCount'),prev=$('#mdPrev'),next=$('#mdFind');
  const live=()=>body.isConnected&&!body.closest('[inert]');
  if(back)$('#mdBack').onclick=back;
  $('#mdClose').onclick=()=>UI.close();
  $('#mdDownload').onclick=()=>downloadLocal(file.file,file.name);
  try{
    if(file.file.size>2097152)throw new RangeError('MARKDOWN_TOO_LARGE');
    const [lib,initial]=await Promise.all([loadMarkdown(),file.file.text()]);
    if(!live())return;
    let source=initial,raw=false,matches=[],at=-1,dirty=false;
    sourceEl.value=source;sourceEl.readOnly=!save;
    function toggleOutline(show){panel.hidden=!show;outline.setAttribute('aria-expanded',String(show))}
    function render(){
      body.innerHTML=renderMarkdown(sourceEl.value,lib);mountMarkdownCopy(body,{t,toast});panel.replaceChildren();
      const stack=[{level:0,children:panel}];
      for(const h of body.querySelectorAll('h1,h2,h3,h4,h5,h6')){
        const level=Number(h.tagName[1]);while(stack.length>1&&stack.at(-1).level>=level)stack.pop();
        const section=document.createElement('div'),row=document.createElement('div'),branch=document.createElement('button'),jump=document.createElement('button'),children=document.createElement('div');
        section.className='md-outline-section';row.className='md-outline-row';children.className='md-outline-children';
        branch.type=jump.type='button';branch.className='md-outline-branch';branch.innerHTML=icon('down');branch.setAttribute('aria-expanded','true');branch.setAttribute('aria-label',t('markdownOutline'));
        branch.onclick=()=>{children.hidden=!children.hidden;branch.setAttribute('aria-expanded',String(!children.hidden));};
        jump.className='md-outline-jump';jump.textContent=h.textContent;jump.onclick=()=>{h.scrollIntoView({block:'start'});if(matchMedia('(max-width:760px)').matches)toggleOutline(false)};
        row.append(branch,jump);section.append(row,children);stack.at(-1).children.append(section);stack.push({level,children});
      }
      outline.disabled=!panel.childElementCount||raw;
    }
    function clearMatches(){
      for(const mark of body.querySelectorAll('mark.md-match'))mark.replaceWith(document.createTextNode(mark.textContent));
      body.normalize();matches=[];at=-1;count.textContent='';
    }
    function collect(){
      clearMatches();const q=search.value.trim();if(!q)return;
      const needle=q.toLocaleLowerCase();
      if(raw){const hay=sourceEl.value.toLocaleLowerCase();for(let i=hay.indexOf(needle);i>=0&&matches.length<10000;i=hay.indexOf(needle,i+needle.length))matches.push(i);}
      else{
        const walker=document.createTreeWalker(body,NodeFilter.SHOW_TEXT,{acceptNode:n=>n.parentElement.closest('.mdCopyBar,.katex,.mdMathDisplay,svg')?NodeFilter.FILTER_REJECT:NodeFilter.FILTER_ACCEPT});
        const nodes=[];while(walker.nextNode())nodes.push(walker.currentNode);
        for(const node of nodes){const value=node.data,hay=value.toLocaleLowerCase(),fragment=document.createDocumentFragment();let start=0,i=hay.indexOf(needle);
          if(i<0)continue;
          while(i>=0&&matches.length<10000){fragment.append(value.slice(start,i));const mark=document.createElement('mark');mark.className='md-match';mark.textContent=value.slice(i,i+q.length);fragment.append(mark);matches.push(mark);start=i+q.length;i=hay.indexOf(needle,start);}
          fragment.append(value.slice(start));node.replaceWith(fragment);if(matches.length>=10000)break;
        }
      }
    }
    function step(direction){
      if(!matches.length){if(search.value.trim())toast?.(t('noSearchResults'));return;}
      if(at>=0&&!raw)matches[at].removeAttribute('data-current');
      at=at<0?(direction>0?0:matches.length-1):(at+direction+matches.length)%matches.length;
      if(raw){sourceEl.focus();sourceEl.setSelectionRange(matches[at],matches[at]+search.value.trim().length);}
      else{matches[at].setAttribute('data-current','');matches[at].scrollIntoView({block:'center',inline:'nearest'});}
      count.textContent=(at+1)+'/'+matches.length;
    }
    function switchMode(){
      clearMatches();raw=!raw;sourceEl.hidden=!raw;body.hidden=raw;mode.setAttribute('aria-pressed',String(raw));mode.title=t(raw?'markdownPreview':'markdownSource');mode.setAttribute('aria-label',mode.title);
      toggleOutline(false);if(!raw)render();else outline.disabled=true;collect();
    }
    outline.onclick=()=>toggleOutline(panel.hidden);
    mode.onclick=()=>{try{switchMode()}catch{raw=true;sourceEl.hidden=false;body.hidden=true;toast?.(t('markdownUnavailable'))}};
    sourceEl.oninput=()=>{dirty=sourceEl.value!==source;saveBtn.disabled=!dirty||!save;if(search.value)collect()};
    saveBtn.onclick=()=>{if(!save||!dirty)return;const updated=new File([sourceEl.value],file.name,{type:'text/markdown',lastModified:Date.now()});if(updated.size>2097152){toast?.(t('attachmentLimit'));return;}if(!save(updated))return;file={...file,file:updated};source=sourceEl.value;dirty=false;saveBtn.disabled=true;$('#mdSize').textContent=attachmentSize(updated.size,locale);};
    search.oninput=()=>{collect();if(matches.length&&!raw)step(1);else count.textContent=matches.length?'0/'+matches.length:search.value?'0/0':''};
    search.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();step(e.shiftKey?-1:1)}};
    prev.onclick=()=>step(-1);next.onclick=()=>step(1);
    render();mode.disabled=search.disabled=prev.disabled=next.disabled=false;status.textContent='';
    if(edit&&save)switchMode();
    logger?.emit('markdown.document.opened',{}, {outcome:'ok'});
  }catch{if(live()){status.textContent=t('markdownUnavailable');logger?.emit('markdown.document.opened',{}, {outcome:'failed'});}}
}
