import {UI,$,esc,icon} from './components.mjs';
import {isMarkdown} from './markdown-index.mjs';
import {loadMarkdown,renderMarkdown} from './markdown.mjs';
import {mountMarkdownCopy} from './markdown-copy.mjs';
import {scanDocumentMatches,clearDocumentMatches} from './markdown-viewer-search.mjs';
import {downloadLocal} from './message-ui.mjs';
import {attachmentSize} from './attachment.mjs';

export const canPreviewMarkdown=file=>isMarkdown({kind:'file',name:file.name,mime:file.file?.type});
const button=(id,glyph,label,extra='')=>'<button type="button" id="'+id+'" aria-label="'+esc(label)+'" title="'+esc(label)+'" '+extra+'>'+icon(glyph)+'</button>';
export async function openMarkdownFile(file,{t,logger,toast,back,save,locale='zh-TW',edit=false}){
  UI.modal('<header class="md-view-header"><div class="md-view-left">'+button('mdOutline','toc',t('markdownOutline'),'aria-expanded="false" aria-controls="mdOutlinePanel" disabled')+'</div>'+
    '<div class="md-view-meta" title="'+esc(file.name)+'"><strong>'+esc(file.name)+'</strong><small id="mdSize">'+attachmentSize(file.file.size,locale)+'</small></div><div class="md-view-right">'+button('mdDownload','download',t('downloadMessage'))+button('mdClose','close',t('close'))+'</div></header>'+
    '<div class="md-view-main"><article id="mdDocumentBody" class="markdown-body"></article><textarea id="mdSource" readonly hidden aria-label="'+esc(t('markdownSource'))+'" spellcheck="false"></textarea><nav id="mdOutlinePanel" hidden tabindex="-1" aria-label="'+esc(t('markdownOutline'))+'"></nav><p role="status" id="mdStatus">'+esc(t('markdownLoading'))+'</p></div>'+
    '<footer id="mdDocumentControls">'+button('mdSave','save',t('save'),'disabled')+button('mdMode','source',t('markdownSource'),'disabled aria-pressed="false"')+
    '<div class="md-search"><input id="mdSearch" type="text" inputmode="search" enterkeyhint="search" spellcheck="false" maxlength="128" placeholder="'+esc(t('findInDocument'))+'" aria-label="'+esc(t('findInDocument'))+'" autocomplete="off" disabled><small id="mdCount" aria-live="polite"></small>'+button('mdClear','clear',t('clearSearch'),'hidden')+'</div>'+
    button('mdPrev','up',t('previousMatch'),'disabled')+button('mdFind','down',t('nextMatch'),'disabled')+'</footer>',false,'modal-stage-markdown markdown-dialog');
  const dialog=$('#settingsDialog'),status=$('#mdStatus'),body=$('#mdDocumentBody'),sourceEl=$('#mdSource'),outline=$('#mdOutline'),panel=$('#mdOutlinePanel'),mode=$('#mdMode'),saveBtn=$('#mdSave'),search=$('#mdSearch'),count=$('#mdCount'),clear=$('#mdClear'),prev=$('#mdPrev'),next=$('#mdFind');
  let disposed=false,timer;
  const live=()=>!disposed&&body.isConnected&&!body.closest('[inert]');
  $('#mdClose').onclick=()=>back?back():UI.close();
  $('#mdDownload').onclick=()=>downloadLocal(file.file,file.name);
  function toggleOutline(show,focus=false){panel.hidden=!show;outline.setAttribute('aria-expanded',String(show));if(focus)(show?panel:outline).focus({preventScroll:true})}
  const outside=e=>{if(!panel.hidden&&!panel.contains(e.target)&&!outline.contains(e.target))toggleOutline(false)};
  const escape=e=>{if(e.key==='Escape'&&!panel.hidden){e.preventDefault();e.stopPropagation();toggleOutline(false,true)}};
  dialog.addEventListener('click',outside,true);dialog.addEventListener('keydown',escape);
  UI.onModalDispose(()=>{disposed=true;clearTimeout(timer);dialog.removeEventListener('click',outside,true);dialog.removeEventListener('keydown',escape)});
  try{
    if(file.file.size>2097152)throw new RangeError('MARKDOWN_TOO_LARGE');
    const [lib,initial]=await Promise.all([loadMarkdown(),file.file.text()]);
    if(!live())return;
    let source=initial,raw=false,matches=[],at=-1,dirty=false,searchDirty=false,truncated=false,rendered=null,currentHeading=null;
    const scroll={preview:0,source:0};
    sourceEl.value=source;sourceEl.readOnly=!save;
    function scrollTo(el){
      for(let p=el.parentElement;p&&p!==body;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;
      body.scrollTop+=el.getBoundingClientRect().top-body.getBoundingClientRect().top-14;
    }
    function render(){
      if(rendered===sourceEl.value)return;
      const priorScroll=panel.scrollTop;
      body.innerHTML=renderMarkdown(sourceEl.value,lib);mountMarkdownCopy(body,{t,toast});panel.replaceChildren();rendered=sourceEl.value;currentHeading=null;
      const roots=[],stack=[];
      for(const heading of body.querySelectorAll('h1,h2,h3,h4,h5,h6')){
        const level=Number(heading.tagName[1]),node={level,heading,children:[]};
        while(stack.length&&stack.at(-1).level>=level)stack.pop();
        (stack.length?stack.at(-1).children:roots).push(node);stack.push(node);
      }
      function append(nodes,parent){
        for(const {heading,children:descendants} of nodes){
          const section=document.createElement('div'),row=document.createElement('div'),jump=document.createElement('button'),children=document.createElement('div');
          section.className='md-outline-section';row.className='md-outline-row';children.className='md-outline-children';jump.type='button';jump.className='md-outline-jump';jump.textContent=heading.textContent;
          jump.onclick=()=>{if(raw)switchMode(false);currentHeading?.removeAttribute('aria-current');currentHeading=jump;jump.setAttribute('aria-current','location');scrollTo(heading);};
          if(descendants.length){
            const branch=document.createElement('button');branch.type='button';branch.className='md-outline-branch';branch.innerHTML=icon('down');
            const setOpen=open=>{children.hidden=!open;branch.setAttribute('aria-expanded',String(open));branch.setAttribute('aria-label',t(open?'outlineCollapse':'outlineExpand')+' '+jump.textContent)};
            setOpen(true);branch.onclick=()=>setOpen(children.hidden);row.append(branch);
          }else{const leaf=document.createElement('span');leaf.className='md-outline-leaf';leaf.setAttribute('aria-hidden','true');row.append(leaf)}
          row.append(jump);section.append(row,children);parent.append(section);append(descendants,children);
        }
      }
      append(roots,panel);
      if(!roots.length){const empty=document.createElement('p');empty.className='md-outline-empty';empty.textContent=t('outlineEmpty');panel.append(empty)}
      panel.scrollTop=priorScroll;
    }
    function readout(){prev.disabled=next.disabled=!matches.length;count.textContent=search.value.trim()?(matches.length?(at<0?'':(at+1)+'/')+matches.length+(truncated?'+':''):'0/0'):'';count.title=count.textContent;count.hidden=!count.textContent;clear.hidden=!search.value;}
    function scan(){
      clearTimeout(timer);if(!live())return;searchDirty=false;clearDocumentMatches(body);at=-1;
      ({matches,truncated}=scanDocumentMatches(body,sourceEl.value,search.value,raw));readout();
    }
    function step(direction){
      if(searchDirty)scan();if(!matches.length)return;
      if(at>=0&&!raw)for(const el of matches[at])el.removeAttribute('data-current');
      at=at<0?(direction>0?0:matches.length-1):(at+direction+matches.length)%matches.length;
      if(raw){sourceEl.focus({preventScroll:true});sourceEl.setSelectionRange(...matches[at]);}
      else{for(const el of matches[at])el.setAttribute('data-current','');scrollTo(matches[at][0]);}
      readout();
    }
    function switchMode(nextMode=!raw){
      scroll[raw?'source':'preview']=raw?sourceEl.scrollTop:body.scrollTop;
      raw=nextMode;sourceEl.hidden=!raw;body.hidden=raw;mode.setAttribute('aria-pressed',String(raw));mode.title=t(raw?'markdownPreview':'markdownSource');mode.setAttribute('aria-label',mode.title);
      if(!raw)render();scan();(raw?sourceEl:body).scrollTop=scroll[raw?'source':'preview'];
    }
    function schedule(){clear.hidden=!search.value;searchDirty=true;clearTimeout(timer);timer=setTimeout(scan,100)}
    outline.onclick=()=>{if(panel.hidden&&raw)render();toggleOutline(panel.hidden,true)};
    mode.onclick=()=>{try{switchMode()}catch{raw=true;sourceEl.hidden=false;body.hidden=true;toast?.(t('markdownUnavailable'))}};
    sourceEl.oninput=()=>{dirty=sourceEl.value!==source;saveBtn.disabled=!dirty||!save;if(search.value)schedule()};
    saveBtn.onclick=()=>{if(!save||!dirty)return;const updated=new File([sourceEl.value],file.name,{type:'text/markdown',lastModified:Date.now()});if(updated.size>2097152){toast?.(t('attachmentLimit'));return;}if(!save(updated))return;file={...file,file:updated};source=sourceEl.value;dirty=false;saveBtn.disabled=true;$('#mdSize').textContent=attachmentSize(updated.size,locale);};
    search.oninput=schedule;
    clear.onclick=()=>{search.value='';scan();search.focus({preventScroll:true})};
    search.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();step(e.shiftKey?-1:1)}};
    prev.onclick=()=>step(-1);next.onclick=()=>step(1);
    render();mode.disabled=search.disabled=outline.disabled=false;status.textContent='';readout();
    if(edit&&save)switchMode(true);
    logger?.emit('markdown.document.opened',{}, {outcome:'ok'});
  }catch{if(live()){status.textContent=t('markdownUnavailable');logger?.emit('markdown.document.opened',{}, {outcome:'failed'});}}
}
