import {esc,icon,UI} from './components.mjs';

// Managed text editor holds a bounded UTF-8 window, never the full document.
// A request freezes only this editor; the rest of ClusterCode remains usable.
export function mountLocalEditor(host,documents,{t,toast}){
 host.innerHTML='<section class="local-editor"><div class="local-editor-files"><form class="local-editor-create"><input aria-label="'+esc(t('documentName'))+'" placeholder="'+esc(t('documentName'))+'" maxlength="160" required>'+UI.iconButton('folder-plus',t('documentCreate'),{extra:'data-doc-create',cls:'iconbtn'}).replace('type="button"','type="submit"')+'</form><input type="file" data-doc-import hidden accept="text/*,.md,.txt,.csv,.json,.xml,.js,.ts,.html,.css,.log,.py,.c,.cpp,.h">'+UI.iconButton('clip',t('documentImport'),{extra:'data-doc-import-button'})+'<select aria-label="'+esc(t('files'))+'" data-doc-list></select></div><div class="local-editor-main"><div class="local-editor-controls"><select data-doc-member aria-label="'+esc(t('documentMember'))+'"></select>'+UI.iconButton('key',t('documentRequest'),{extra:'data-doc-action="request"'})+UI.iconButton('exit',t('documentRelease'),{extra:'data-doc-action="release"'})+UI.iconButton('stack',t('documentSub'),{extra:'data-doc-action="sub"'})+UI.iconButton('reset',t('documentSwitch'),{extra:'data-doc-action="switch"'})+UI.iconButton('save',t('save'),{extra:'data-doc-action="save"'})+UI.iconButton('download',t('documentDownload'),{extra:'data-doc-action="download"'})+'</div><div class="local-editor-range">'+UI.iconButton('back',t('documentPrevious'),{extra:'data-doc-prev'})+'<span data-doc-range role="status"></span>'+UI.iconButton('arrow-right',t('documentNext'),{extra:'data-doc-next'})+'<form data-doc-jump-form><input type="number" min="0" step="1" aria-label="'+esc(t('documentOffset'))+'" placeholder="'+esc(t('documentOffset'))+'" data-doc-jump>'+UI.iconButton('enter',t('documentJump'),{extra:'data-doc-go'}).replace('type="button"','type="submit"')+'</form></div><textarea data-doc-source spellcheck="false" readonly aria-label="'+esc(t('editor'))+'"></textarea><div data-doc-status class="local-editor-status" role="status"></div><div class="local-editor-freeze" hidden><div class="local-editor-freeze-card">'+icon('lock')+'<strong data-doc-countdown></strong><p data-doc-wait></p><button type="button" data-doc-reject>'+esc(t('documentReject'))+'</button></div></div></div></section>';
 const get=s=>host.querySelector(s),list=get('[data-doc-list]'),members=get('[data-doc-member]'),area=get('[data-doc-source]'),status=get('[data-doc-status]'),freeze=get('.local-editor-freeze'),count=get('[data-doc-countdown]'),wait=get('[data-doc-wait]'),reject=get('[data-doc-reject]'),form=get('.local-editor-create'),prev=get('[data-doc-prev]'),nextPage=get('[data-doc-next]'),range=get('[data-doc-range]'),jump=get('[data-doc-jump]'),go=get('[data-doc-go]'),importInput=get('[data-doc-import]'),importBtn=get('[data-doc-import-button]');
 const ctl=Object.fromEntries([...host.querySelectorAll('[data-doc-action]')].map(b=>[b.dataset.docAction,b]));
 let closed=false,path=null,member=null,head=null,page=null,identity=null,loadId=0,revision=null,dirty=false,stageError=null,queued,drain,interval,changing=false,refreshing=false,again=false,advanceInFlight=false;
 const live=()=>!closed&&area.isConnected;
 const showError=e=>{if(live()){const code=e?.code??e?.message??'ERROR';status.textContent=t('error')+': '+code;toast?.(status.textContent);}};
 const saveable=()=>identity?.status==='EDITING'&&dirty&&!changing&&!drain&&!stageError&&revision;
 function update(){
  if(!live())return;
  const selected=!!member,editing=identity?.status==='EDITING',pending=['PENDING','TRANSFERRING'].includes(identity?.status),remaining=Math.max(0,Math.ceil(((identity?.deadline??0)-Date.now())/1000));
  area.readOnly=!editing||pending||changing||!page;
  const canPage=!!page&&!pending&&!changing&&!drain&&!stageError;
  prev.disabled=!canPage||page.start===0;nextPage.disabled=!canPage||page.end>=page.size;go.disabled=jump.disabled=!canPage;
  jump.max=String(page?.size??0);range.textContent=page?Math.floor(page.start).toLocaleString()+'–'+Math.floor(page.end).toLocaleString()+' / '+page.size.toLocaleString()+' B':'';
  importBtn.disabled=changing||pending||!!stageError;ctl.download.disabled=!canPage;
  ctl.request.disabled=!selected||editing||pending||changing;
  ctl.release.disabled=!editing||pending||changing;
  ctl.sub.disabled=!selected||pending||changing;
  ctl.switch.disabled=!selected||!editing||pending||changing;
  ctl.save.disabled=!saveable();
  members.disabled=!selected||pending||changing;
  freeze.hidden=!pending;freeze.setAttribute('aria-hidden',String(!pending));
  if(pending){
   const transferring=identity.status==='TRANSFERRING'||remaining===0;
   count.textContent=transferring?t('documentTransferring'):remaining+'s';
   wait.textContent=transferring?t('documentSyncWait'):t(identity.role==='owner'?'documentRejectAsk':'documentWait');
   reject.hidden=identity.role!=='owner'||transferring;
   if(!interval)interval=setInterval(()=>void refresh(),250);
  }else if(interval){clearInterval(interval);interval=null;}
  if(stageError)status.textContent=t('error')+': '+stageError;else status.textContent=!selected?t('documentChoose'):drain?t('documentPersisting'):dirty?t('documentPending'):editing?t('documentEditing'):t('documentReadonly');
 }
 function appendOption(select,value,label){const option=document.createElement('option');option.value=value;option.textContent=label;select.append(option);}
 async function refreshList(){
  const paths=await documents.list();if(!live())return;
  const selected=path;list.replaceChildren();appendOption(list,'',t('documentChoose'));for(const p of paths)appendOption(list,p,decodeURIComponent(p.slice(p.lastIndexOf('/')+1)));list.value=selected??'';
 }
 async function setMember(next,{start=0,end,keepText=false}={}){
  const token=++loadId;changing=true;update();
  try{
   let result;try{result=await documents.readWindow(path,next,{start,end});}catch(e){if(start>0&&e.code==='INVALID_RANGE')result=await documents.readWindow(path,next);else throw e;}
   const st=await documents.status(path,next);
   if(!live()||token!==loadId)return;
   page=result;member=result.member;head=result.head;identity=st;revision=result.revision;dirty=result.dirty;stageError=null;
   if(!keepText)area.value=result.text;members.value=member;
  }catch(e){showError(e);}finally{if(token===loadId){changing=false;update();}}
 }
 async function choose(next){
  if(drain)await drain;if(!live())return;
  if(stageError&&dirty){list.value=path??'';toast?.(t('documentProtect'));return;}
  path=next||null;member=head=page=identity=null;dirty=false;revision=null;stageError=null;area.value='';members.replaceChildren();update();
  if(!path)return;
  try{const f=await documents.info(path);if(!live()||path!==next)return;populate(f);await setMember(f.main);}catch(e){showError(e);}
 }
 function populate(f){members.replaceChildren();for(const m of f.members.filter(m=>m.deletedAt==null))appendOption(members,m.id,(m.main?'MAIN':'SUB')+' · '+m.id.slice(0,8));members.value=member??f.main;}
 async function refresh(){
  if(!live()||!path||!member||changing){if(changing)again=true;return;}
  if(refreshing){again=true;return;}
  refreshing=true;
  try{
   const p=path,m=member,f=await documents.info(p),s=await documents.status(p,m);
   if(!live()||p!==path||m!==member)return;
   populate(f);identity=s;update();
   if(s.role==='requester'&&s.requestId&&s.deadline<=Date.now()&&!advanceInFlight){
    advanceInFlight=true;try{identity=await documents.advance(p,m,s.requestId);if(live()&&p===path&&m===member)await setMember(m,{start:page?.start??0});}catch(e){showError(e);}finally{advanceInFlight=false;}
   }else if(f.members.find(x=>x.id===m)?.head!==head&&!['PENDING','TRANSFERRING'].includes(s.status)&&!drain&&!stageError&&(!dirty||!await documents.draftInfo(p,m))){await setMember(m,{start:page?.start??0});}
  }catch(e){showError(e);}
  finally{refreshing=false;if(again){again=false;void refresh();}else update();}
 }
 async function process(){
  if(drain)return drain;
  drain=(async()=>{
   while(queued){
    const work=queued;queued=null;
    try{
     const result=await documents.stageWindow(work.path,work.member,work.epoch,page,work.text);
     if(live()&&work.path===path&&work.member===member){page={...page,...result};head=result.head;revision=result.revision;dirty=!!result.dirty||!!queued;stageError=null;}
    }catch(e){if(live()&&work.path===path&&work.member===member){dirty=true;stageError=e?.code??e?.message??'ERROR';showError(e);}queued=null;}
   }
  })().finally(()=>{drain=null;update();void refresh();});update();return drain;
 }
 area.oninput=()=>{if(area.readOnly)return;dirty=true;stageError=null;queued={path,member,epoch:identity.epoch,text:area.value};void process();};
 form.onsubmit=async e=>{
  e.preventDefault();if(changing||dirty&&stageError)return;
  const input=form.querySelector('input'),name=input.value.trim();if(!name||/[\\/\u0000-\u001f]/.test(name))return;
  changing=true;update();
  try{if(drain)await drain;if(stageError&&dirty)return;const p='cluster/local/documents/'+encodeURIComponent(name.normalize('NFC'));await documents.create(p);input.value='';await refreshList();await choose(p);list.value=p;}catch(e){showError(e);}finally{changing=false;update();}
 };
 list.onchange=()=>void choose(list.value);
 members.onchange=async()=>{if(drain)await drain;if(stageError&&dirty){members.value=member;toast?.(t('documentProtect'));return;}await setMember(members.value);};
 ctl.request.onclick=async()=>{try{identity=await documents.request(path,member);if(identity.status==='EDITING'&&!dirty)await setMember(member,{start:page?.start??0});update();}catch(e){showError(e);}};
 ctl.release.onclick=async()=>{try{if(drain)await drain;if(dirty){toast?.(t('documentProtect'));return;}identity=await documents.release(path,member,identity.epoch);update();}catch(e){showError(e);}};
 ctl.save.onclick=async()=>{try{if(drain)await drain;if(!saveable())return;changing=true;update();const result=await documents.commit(path,member,identity.epoch,revision);head=result.head;dirty=!!result.dirty;revision=dirty?result.revision:null;page={...page,head,dirty,revision};stageError=null;if(dirty)showError({code:result.status});}catch(e){showError(e);}finally{changing=false;update();void refresh();}};
 ctl.sub.onclick=async()=>{try{if(drain)await drain;if(stageError){toast?.(t('documentProtect'));return;}const result=await documents.createSub(path,member,head);const f=await documents.info(path);populate(f);await setMember(result.member,{start:page?.start??0});}catch(e){showError(e);}};
 prev.onclick=()=>{if(page&&!prev.disabled)void setMember(member,{start:Math.max(0,page.start-128_000),end:page.start});};
 nextPage.onclick=()=>{if(page&&!nextPage.disabled)void setMember(member,{start:page.end});};
 get('[data-doc-jump-form]').onsubmit=e=>{e.preventDefault();if(go.disabled||jump.value==='')return;const n=Number(jump.value);if(Number.isSafeInteger(n)&&n>=0&&n<=page.size)void setMember(member,{start:n});};
 importBtn.onclick=()=>importInput.click();
 importInput.onchange=async()=>{
  const file=importInput.files?.[0];importInput.value='';if(!file||changing||stageError)return;
  changing=true;update();try{if(drain)await drain;if(stageError)return;const p='cluster/local/documents/'+encodeURIComponent(file.name.normalize('NFC'));await documents.create(p,file);await refreshList();await choose(p);list.value=p;}catch(e){showError(e);}finally{changing=false;update();}
 };
 ctl.download.onclick=async()=>{
  if(ctl.download.disabled)return;
  const selectedPath=path,selectedMember=member,filename=decodeURIComponent(path.slice(path.lastIndexOf('/')+1));let writer;
  try{
   if(typeof window.showSaveFilePicker==='function'){const handle=await window.showSaveFilePicker({suggestedName:filename});writer=await handle.createWritable();await documents.copyTo(selectedPath,selectedMember,null,writer,{working:true});await writer.close();}
   else{const parts=[];await documents.copyTo(selectedPath,selectedMember,null,{write:b=>parts.push(b)},{working:true});const url=URL.createObjectURL(new Blob(parts,{type:'text/plain'})),a=document.createElement('a');a.href=url;a.download=filename;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
  }catch(e){await writer?.abort().catch(()=>{});if(e.name!=='AbortError')showError(e);}
 };
 ctl.switch.onclick=async()=>{try{await documents.switchMain(path,member);await refresh();}catch(e){showError(e);}};
 reject.onclick=async()=>{try{identity=await documents.reject(path,member,identity.requestId);update();}catch(e){showError(e);}};
 const off=documents.subscribe(changed=>{if(changed===path)void refresh();else void refreshList().catch(showError);});
 const focus=()=>void refresh();window.addEventListener('focus',focus);void refreshList().catch(showError);update();
 return ()=>{closed=true;off();window.removeEventListener('focus',focus);clearInterval(interval);};
}
