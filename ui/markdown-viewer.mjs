import {previewAttachment} from '../client/model/attachment-documents.mjs';
import {UI,$,esc,icon} from './components.mjs';
import {isMarkdown} from './markdown-index.mjs';
import {loadMarkdown,renderMarkdown} from './markdown.mjs';
import {mountMarkdownCopy} from './markdown-copy.mjs';
import {scanDocumentMatches,clearDocumentMatches} from './markdown-viewer-search.mjs';
import {downloadLocal} from './message-ui.mjs';
import {attachmentSize,fileSize} from './attachment.mjs';

export const canPreviewMarkdown=file=>!!file.documentPath||isMarkdown({kind:'file',name:file.name,mime:file.file?.type});
const button=(id,glyph,label,extra='')=>UI.iconButton(glyph,label,{id,cls:'',extra});
export async function openMarkdownFile(file,{t,logger,toast,back,save,storage,allowed=()=>true,locale='zh-TW',edit=false}){
  UI.modal('<header class="md-view-header"><div class="md-view-left">'+button('mdOutline','toc',t('markdownOutline'),'aria-expanded="false" aria-controls="mdOutlinePanel" disabled')+button('mdBranches','stack',t('documentBranches'),'aria-expanded="false" aria-haspopup="dialog" aria-controls="mdBranchDialog" hidden disabled')+'</div>'+
    '<div class="md-view-meta" title="'+esc(file.name)+'"><strong>'+esc(file.name)+'</strong><small id="mdSize">'+attachmentSize(fileSize(file),locale)+'</small></div><div class="md-view-right">'+button('mdDownload','download',t('downloadMessage'))+button('mdClose','close',t('close'))+'</div></header>'+
    '<div class="md-view-main"><article id="mdDocumentBody" class="markdown-body"></article><textarea id="mdSource" readonly hidden aria-label="'+esc(t('markdownSource'))+'" spellcheck="false"></textarea><nav id="mdOutlinePanel" hidden tabindex="-1" aria-label="'+esc(t('markdownOutline'))+'"></nav><div id="mdFreeze" class="document-freeze" hidden><div class="document-freeze-card">'+icon('lock')+'<strong id="mdDeadline"></strong><p id="mdWait"></p><button id="mdReject" type="button">'+esc(t('documentReject'))+'</button></div></div><p role="status" id="mdStatus">'+esc(t('markdownLoading'))+'</p></div>'+
    '<div class="md-footer"><div id="mdRange" class="md-range" hidden>'+button('mdPagePrev','back',t('documentPrevious'))+'<span id="mdRangeText" role="status"></span>'+button('mdPageNext','arrow-right',t('documentNext'))+'<form id="mdJumpForm"><input id="mdJump" type="number" min="0" step="1" aria-label="'+esc(t('documentOffset'))+'">'+button('mdGo','enter',t('documentJump')).replace('type="button"','type="submit"')+'</form></div><footer id="mdDocumentControls">'+button('mdSave','save',t('save'),'disabled')+button('mdMode','source',t('markdownSource'),'disabled aria-pressed="false"')+
    '<div class="md-search"><input id="mdSearch" type="text" inputmode="search" enterkeyhint="search" spellcheck="false" maxlength="128" placeholder="'+esc(t('findInDocument'))+'" aria-label="'+esc(t('findInDocument'))+'" autocomplete="off" disabled><small id="mdCount" aria-live="polite"></small>'+button('mdClear','clear',t('clearSearch'),'hidden')+'</div>'+
    button('mdPrev','up',t('previousMatch'),'disabled')+button('mdFind','down',t('nextMatch'),'disabled')+'</footer></div>'+
    '<dialog id="mdBranchDialog" class="dialog document-branches" aria-labelledby="mdBranchTitle">'+
    '<div class="row"><strong class="grow" id="mdBranchTitle">'+esc(t('documentBranches'))+'</strong>'+UI.iconButton('close',t('close'),{id:'mdBranchClose'})+'</div>'+
    '<div class="row md-branch-search"><input id="mdBranchSearch" class="history-filter" type="search" aria-label="'+esc(t('documentBranchSearch'))+'" placeholder="'+esc(t('documentBranchSearch'))+'">'+UI.iconButton('document-plus',t('documentSub'),{id:'mdSub'})+'</div>'+
    '<div id="mdBranchList" class="history-results" aria-label="'+esc(t('documentBranches'))+'"></div></dialog>',false,'modal-stage-markdown markdown-dialog');
  const dialog=$('#settingsDialog'),status=$('#mdStatus'),body=$('#mdDocumentBody'),sourceEl=$('#mdSource'),outline=$('#mdOutline'),panel=$('#mdOutlinePanel'),mode=$('#mdMode'),saveBtn=$('#mdSave'),search=$('#mdSearch'),count=$('#mdCount'),clear=$('#mdClear'),prev=$('#mdPrev'),next=$('#mdFind');
  const branchDialog=$('#mdBranchDialog'),branchButton=$('#mdBranches'),branchSearch=$('#mdBranchSearch'),branchList=$('#mdBranchList');
  let disposed=false,timer,handle,disposeSession=()=>{};const controller=new AbortController();
  const live=()=>!disposed&&body.isConnected&&!body.closest('[inert]');
  $('#mdClose').onclick=()=>back?back():UI.close();
  $('#mdDownload').onclick=async()=>{
    if(!handle)return;const button=$('#mdDownload'),parts=[];button.disabled=true;status.textContent=t('downloadMessage');
    try{await handle.copyTo({write:b=>parts.push(b)},{working:false,signal:controller.signal});if(live())downloadLocal(new Blob(parts,{type:'text/markdown'}),file.name);}
    catch(e){if(live())toast?.(e.code??t('markdownUnavailable'));}
    finally{if(live()){status.textContent='';button.disabled=false;}}
  };
  function toggleOutline(show,focus=false){panel.hidden=!show;outline.setAttribute('aria-expanded',String(show));if(focus)(show?panel:outline).focus({preventScroll:true})}
  const outside=e=>{if(!panel.hidden&&!panel.contains(e.target)&&!outline.contains(e.target))toggleOutline(false)};
  const escape=e=>{if(e.key==='Escape'&&!panel.hidden){e.preventDefault();e.stopPropagation();toggleOutline(false,true)}};
  dialog.addEventListener('click',outside,true);dialog.addEventListener('keydown',escape);
  UI.onModalDispose(()=>{disposed=true;if(branchDialog.open)branchDialog.close();controller.abort();disposeSession();clearTimeout(timer);dialog.removeEventListener('click',outside,true);dialog.removeEventListener('keydown',escape)});
  try{
    const lib=await loadMarkdown();
    handle=storage&&(save||file.documentPath)?await storage.open(file,{signal:controller.signal}):previewAttachment(file);
    if(!live()){await handle.close();return;}
    let page=await handle.read({working:false,signal:controller.signal}),raw=false,matches=[],at=-1,dirty=!!page.dirty,searchDirty=false,truncated=false,rendered=null,currentHeading=null;
    let identity=null,wantsEdit=false,busy=false,actionJob=null,drain=null,queued=null,stageError=null,off,interval,refreshing=false,refreshAgain=false;
    const managed=!!handle.request&&!!save,scroll={preview:0,source:0};
    const range=$('#mdRange'),rangeText=$('#mdRangeText'),pagePrev=$('#mdPagePrev'),pageNext=$('#mdPageNext'),jump=$('#mdJump'),go=$('#mdGo'),sub=$('#mdSub'),freeze=$('#mdFreeze'),deadline=$('#mdDeadline'),wait=$('#mdWait'),reject=$('#mdReject');
    let members=[],branchSignature='';
    sourceEl.value=page.text;sourceEl.readOnly=true;
    const pending=()=>['PENDING','TRANSFERRING'].includes(identity?.status);
    const editing=()=>wantsEdit&&identity?.status==='EDITING'&&allowed();
    const error=e=>{if(live()){status.textContent=t('error')+': '+(e?.code??e?.message??'ERROR');logger?.emit('markdown.document.operation',{}, {outcome:'failed'});}};
    function update(){
      if(!live())return;
      sourceEl.readOnly=!editing()||busy||pending()||!!stageError;
      saveBtn.disabled=!editing()||!dirty||busy||!!drain;
      mode.disabled=busy||pending()||!!drain||!!stageError;
      range.hidden=page.size<=128000&&page.start===0&&page.end===page.size;
      rangeText.textContent=page.start.toLocaleString()+'–'+page.end.toLocaleString()+' / '+page.size.toLocaleString()+' B';
      const blocked=busy||pending()||!!drain||!!stageError;
      pagePrev.disabled=blocked||page.start===0;pageNext.disabled=blocked||page.end>=page.size;go.disabled=jump.disabled=blocked;jump.max=String(page.size);
      branchButton.hidden=!managed;branchButton.disabled=blocked||refreshing;
      sub.disabled=blocked||refreshing||!allowed();
      if(pending()&&branchDialog.open)closeBranches(false);
      if(branchDialog.open)renderBranches();
      freeze.hidden=!pending();
      outline.disabled=search.disabled=pending()||busy;prev.disabled=next.disabled=pending()||busy||!matches.length;$('#mdDownload').disabled=pending()||busy;
      if(pending()){
        const seconds=Math.max(0,Math.ceil((identity.deadline-Date.now())/1000)),transferring=identity.status==='TRANSFERRING'||!seconds;
        deadline.textContent=transferring?t('documentTransferring'):seconds+'s';
        wait.textContent=transferring?t('documentSyncWait'):t(identity.role==='owner'?'documentRejectAsk':'documentWait');
        reject.hidden=transferring||identity.role!=='owner';
        if(!interval)interval=setInterval(()=>void refresh(),250);
      }else {clearInterval(interval);interval=null;}
    }
    async function loadWindow(start=0,end){
      let result;try{result=await handle.read({start,end,working:wantsEdit,signal:controller.signal});}
      catch(e){if(e.code!=='INVALID_RANGE'||!start)throw e;result=await handle.read({start:0,working:wantsEdit,signal:controller.signal});}
      if(!live())return;
      page=result;sourceEl.value=page.text;dirty=!!page.dirty;stageError=null;rendered=null;if(!raw)render();scan();update();
    }
    async function refresh(){
      if(!managed||!live())return;
      if(busy||drain||refreshing){refreshAgain=true;return;}refreshing=true;update();
      try{
        const old=identity;identity=await handle.status();if(!live())return;
        const info=await handle.info();if(!live())return;
        members=info.members.filter(m=>m.deletedAt==null).sort((a,b)=>Number(b.main)-Number(a.main)||a.createdAt-b.createdAt);
        if(identity.role==='requester'&&identity.requestId&&identity.deadline<=Date.now()){
          identity=await handle.advance(identity.requestId);if(live())await loadWindow(Math.min(page.start,page.size));
        }else if(!pending()&&!stageError&&(old?.status!==identity.status||(!dirty&&info.members.find(m=>m.id===handle.member)?.head!==page.head))){
          await loadWindow(Math.min(page.start,page.size));
        }
        if(wantsEdit&&!editing()&&!pending())status.textContent=t('documentReadonly');
        else if(!pending()&&!stageError)status.textContent='';
      }catch(e){error(e);}finally{refreshing=false;update();if(refreshAgain){refreshAgain=false;void refresh();}}
    }
    function action(fn){
      if(busy||disposed)return;busy=true;update();status.textContent=t('loading');
      actionJob=(async()=>{try{await drain;if(!disposed)await fn();if(live()&&!stageError&&!pending()&&(!wantsEdit||editing()))status.textContent='';}
        catch(e){error(e);}finally{busy=false;actionJob=null;update();if(refreshAgain){refreshAgain=false;void refresh();}}})();
      return actionJob;
    }
    function process(){
      if(drain)return;
      drain=(async()=>{while(queued!==null){const text=queued;queued=null;try{
        const result=await handle.stage(identity.epoch,page,text);page={...page,...result};dirty=!!result.dirty||queued!==null;stageError=null;
      }catch(e){stageError=e;dirty=true;queued=null;error(e);break;}}})().finally(()=>{drain=null;update();void refresh();});
      if(live())status.textContent=t('documentPersisting');update();
    }
    disposeSession=()=>{off?.();clearInterval(interval);void Promise.allSettled([drain,actionJob]).then(()=>handle.close()).catch(()=>{});};
    if(managed){off=handle.subscribe(()=>void refresh());await refresh();}
    pagePrev.onclick=()=>void action(()=>loadWindow(Math.max(0,page.start-128000),page.start));
    pageNext.onclick=()=>void action(()=>loadWindow(page.end));
    $('#mdJumpForm').onsubmit=e=>{e.preventDefault();const at=Number(jump.value);if(jump.value&&Number.isSafeInteger(at)&&at>=0&&at<=page.size)void action(()=>loadWindow(at));};
    reject.onclick=()=>void action(async()=>{identity=await handle.reject(identity.requestId);});
    function closeBranches(focus=true){
      if(branchDialog.open)branchDialog.close();
      branchButton.setAttribute('aria-expanded','false');
      if(focus&&!branchButton.disabled)branchButton.focus({preventScroll:true});
    }
    function renderBranches(){
      const term=branchSearch.value.normalize('NFKC').trim().toLowerCase();
      const blocked=busy||pending()||!!drain||!!stageError||refreshing;
      const rows=members.map(m=>({...m,label:(m.main?'MAIN':'SUB')+' · '+m.id.slice(0,8)}))
        .filter(m=>m.label.toLowerCase().includes(term)||m.id.toLowerCase().includes(term));
      const signature=JSON.stringify([handle.member,blocked,rows.map(m=>[m.id,m.main])]);
      if(signature===branchSignature)return;
      branchSignature=signature;branchList.replaceChildren();
      for(const m of rows){
        const row=document.createElement('button'),selected=m.id===handle.member;
        row.type='button';row.className='item history-row'+(m.main?'':' md-branch-child');
        row.dataset.member=m.id;row.disabled=blocked;row.title=m.id;row.setAttribute('aria-current',String(selected));
        row.innerHTML=icon('document')+'<span class="grow ellipsis">'+esc(m.label)+'</span>'+(selected?'<span class="dot idle" aria-hidden="true"></span>':'');
        row.onclick=()=>{
          if(blocked||branchButton.disabled)return;
          closeBranches();
          if(selected)return;
          void action(async()=>{await handle.select(m.id);identity=wantsEdit?await handle.request():await handle.status();await loadWindow();refreshAgain=true;});
        };
        branchList.append(row);
      }
      if(!rows.length){const empty=document.createElement('p');empty.className='small';empty.textContent=t('documentBranchEmpty');branchList.append(empty);}
    }
    branchButton.onclick=()=>{
      if(branchButton.disabled||branchDialog.open)return;
      toggleOutline(false);branchSearch.value='';branchSignature='';renderBranches();
      branchButton.setAttribute('aria-expanded','true');branchDialog.showModal();
      $('#mdBranchClose').focus({preventScroll:true});void refresh();
    };
    $('#mdBranchClose').onclick=()=>closeBranches();
    branchSearch.oninput=()=>{renderBranches();branchList.scrollTop=0;};
    branchDialog.onkeydown=e=>{if(e.key==='Escape'){e.preventDefault();e.stopPropagation();closeBranches();}};
    branchDialog.oncancel=e=>{e.preventDefault();closeBranches();};
    sub.onclick=()=>{
      if(sub.disabled||branchButton.disabled)return;
      closeBranches();
      void action(async()=>{
        identity=await handle.sub(page.head);
        if(!wantsEdit)identity=await handle.release();
        await loadWindow();refreshAgain=true;
      });
    };
    async function enterEdit(){
      switchMode(true);if(!managed||!allowed())return;wantsEdit=true;identity=await handle.request();
      if(editing())await loadWindow(page.start);else if(!pending())status.textContent=t('documentReadonly');
    }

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
          jump.onclick=()=>{if(raw){wantsEdit=false;void action(async()=>{if(managed)identity=await handle.release();switchMode(false);});}currentHeading?.removeAttribute('aria-current');currentHeading=jump;jump.setAttribute('aria-current','location');scrollTo(heading);};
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
    mode.onclick=()=>void action(async()=>{if(!raw)await enterEdit();else{if(stageError)throw stageError;wantsEdit=false;if(managed)identity=await handle.release();switchMode(false);}});

    sourceEl.oninput=()=>{if(sourceEl.readOnly||!editing())return;dirty=true;queued=sourceEl.value;process();if(search.value)schedule();};
    saveBtn.onclick=()=>void action(async()=>{
      if(!editing()||!dirty)return;
      if(stageError){queued=sourceEl.value;stageError=null;process();await drain;if(stageError)return;}
      if(!dirty)return;
      const result=await handle.commit(identity.epoch,page.revision);page={...page,...result};dirty=!!result.dirty;
      if(dirty){status.textContent=t('documentPending');return;}
      const updated=await handle.currentFile();if(!live())return;
      if(!save(updated))throw Error('ATTACHMENT_CHANGED');
      file=updated;$('#mdSize').textContent=attachmentSize(fileSize(file),locale);
    });
    search.oninput=schedule;
    clear.onclick=()=>{search.value='';scan();search.focus({preventScroll:true})};
    search.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing){e.preventDefault();step(e.shiftKey?-1:1)}};
    prev.onclick=()=>step(-1);next.onclick=()=>step(1);
    render();mode.disabled=search.disabled=outline.disabled=false;status.textContent='';readout();
    if(edit&&save)await action(enterEdit);else update();
    logger?.emit('markdown.document.opened',{}, {outcome:'ok'});
  }catch{if(handle&&disposed)void handle.close().catch(()=>{});if(live()){status.textContent=t('markdownUnavailable');logger?.emit('markdown.document.opened',{}, {outcome:'failed'});}}
}
