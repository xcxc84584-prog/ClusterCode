import {esc,icon,UI} from './components.mjs';

// This workspace is restricted to managed standalone local text documents.
// A request freezes only this editor; the rest of ClusterCode remains usable.
export function mountLocalEditor(host,documents,{t,toast}){
 host.innerHTML='<section class="local-editor"><div class="local-editor-files"><form class="local-editor-create"><input aria-label="'+esc(t('documentName'))+'" placeholder="'+esc(t('documentName'))+'" maxlength="160" required>'+UI.iconButton('folder-plus',t('documentCreate'),{extra:'data-doc-create',cls:'iconbtn'}).replace('type="button"','type="submit"')+'</form><select aria-label="'+esc(t('files'))+'" data-doc-list></select></div><div class="local-editor-main"><div class="local-editor-controls"><select data-doc-member aria-label="'+esc(t('documentMember'))+'"></select>'+UI.iconButton('key',t('documentRequest'),{extra:'data-doc-action="request"'})+UI.iconButton('exit',t('documentRelease'),{extra:'data-doc-action="release"'})+UI.iconButton('stack',t('documentSub'),{extra:'data-doc-action="sub"'})+UI.iconButton('reset',t('documentSwitch'),{extra:'data-doc-action="switch"'})+UI.iconButton('save',t('save'),{extra:'data-doc-action="save"'})+'</div><textarea data-doc-source spellcheck="false" readonly aria-label="'+esc(t('editor'))+'"></textarea><div data-doc-status class="local-editor-status" role="status"></div><div class="local-editor-freeze" hidden><div class="local-editor-freeze-card">'+icon('lock')+'<strong data-doc-countdown></strong><p data-doc-wait></p><button type="button" data-doc-reject>'+esc(t('documentReject'))+'</button></div></div></div></section>';
 const get=s=>host.querySelector(s),list=get('[data-doc-list]'),members=get('[data-doc-member]'),area=get('[data-doc-source]'),status=get('[data-doc-status]'),freeze=get('.local-editor-freeze'),count=get('[data-doc-countdown]'),wait=get('[data-doc-wait]'),reject=get('[data-doc-reject]'),form=get('.local-editor-create');
 const ctl=Object.fromEntries([...host.querySelectorAll('[data-doc-action]')].map(b=>[b.dataset.docAction,b]));
 let closed=false,path=null,member=null,head=null,identity=null,loadId=0,revision=null,dirty=false,stageError=null,queued,drain,interval,changing=false,refreshing=false,again=false,advanceInFlight=false;
 const live=()=>!closed&&area.isConnected;
 const showError=e=>{if(live()){const code=e?.code??e?.message??'ERROR';status.textContent=t('error')+': '+code;toast?.(status.textContent);}};
 const saveable=()=>identity?.status==='EDITING'&&dirty&&!changing&&!drain&&!stageError&&revision;
 function update(){
  if(!live())return;
  const selected=!!member,editing=identity?.status==='EDITING',pending=['PENDING','TRANSFERRING'].includes(identity?.status),remaining=Math.max(0,Math.ceil(((identity?.deadline??0)-Date.now())/1000));
  area.readOnly=!editing||pending||changing;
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
 async function setMember(next,{keepText=false}={}){
  const token=++loadId;changing=true;update();
  try{
   const result=await documents.read(path,next),st=await documents.status(path,next),draft=await documents.draft(path,next);
   const original=await result.blob.text(),work=draft?await draft.blob.text():original;
   if(!live()||token!==loadId)return;
   member=result.member;head=result.head;identity=st;revision=draft?.revision??null;dirty=!!draft;stageError=null;
   if(!keepText)area.value=work;members.value=member;
  }catch(e){showError(e);}finally{if(token===loadId){changing=false;update();}}
 }
 async function choose(next){
  if(drain)await drain;if(!live())return;
  if(stageError&&dirty){list.value=path??'';toast?.(t('documentProtect'));return;}
  path=next||null;member=head=identity=null;dirty=false;revision=null;stageError=null;area.value='';members.replaceChildren();update();
  if(!path)return;
  try{const f=await documents.info(path);if(!live()||path!==next)return;populate(f);await setMember(f.main);}catch(e){showError(e);}
 }
 function populate(f){members.replaceChildren();for(const m of f.members)appendOption(members,m.id,(m.main?'MAIN':'SUB')+' · '+m.id.slice(0,8));members.value=member??f.main;}
 async function refresh(){
  if(!live()||!path||!member||changing){if(changing)again=true;return;}
  if(refreshing){again=true;return;}
  refreshing=true;
  try{
   const p=path,m=member,f=await documents.info(p),s=await documents.status(p,m);
   if(!live()||p!==path||m!==member)return;
   populate(f);identity=s;update();
   if(s.role==='requester'&&s.requestId&&s.deadline<=Date.now()&&!advanceInFlight){
    advanceInFlight=true;try{identity=await documents.advance(p,m,s.requestId);if(live()&&p===path&&m===member)await setMember(m);}catch(e){showError(e);}finally{advanceInFlight=false;}
   }else if(f.members.find(x=>x.id===m)?.head!==head&&!['PENDING','TRANSFERRING'].includes(s.status)&&!drain&&!stageError&&(!dirty||!await documents.draft(p,m))){await setMember(m);}
  }catch(e){showError(e);}
  finally{refreshing=false;if(again){again=false;void refresh();}else update();}
 }
 async function process(){
  if(drain)return drain;
  drain=(async()=>{
   while(queued){const work=queued;queued=null;try{const result=await documents.stage(work.path,work.member,work.epoch,work.head,work.text);if(live()&&work.path===path&&work.member===member){revision=result.revision;dirty=!!result.dirty||!!queued;stageError=null;}}catch(e){if(live()&&work.path===path&&work.member===member){dirty=true;stageError=e?.code??e?.message??'ERROR';showError(e);}queued=null;}}
  })().finally(()=>{drain=null;update();});update();return drain;
 }
 area.oninput=()=>{if(area.readOnly)return;dirty=true;stageError=null;queued={path,member,epoch:identity.epoch,head,text:area.value};void process();};
 form.onsubmit=async e=>{
  e.preventDefault();if(changing||dirty&&stageError)return;
  const input=form.querySelector('input'),name=input.value.trim();if(!name||/[\\/\u0000-\u001f]/.test(name))return;
  changing=true;update();
  try{if(drain)await drain;if(stageError&&dirty)return;const p='cluster/local/documents/'+encodeURIComponent(name);await documents.create(p);input.value='';await refreshList();await choose(p);list.value=p;}catch(e){showError(e);}finally{changing=false;update();}
 };
 list.onchange=()=>void choose(list.value);
 members.onchange=async()=>{if(drain)await drain;if(stageError&&dirty){members.value=member;toast?.(t('documentProtect'));return;}await setMember(members.value);};
 ctl.request.onclick=async()=>{try{identity=await documents.request(path,member);if(identity.status==='EDITING'&&!dirty)await setMember(member);update();}catch(e){showError(e);}};
 ctl.release.onclick=async()=>{try{if(drain)await drain;if(dirty){toast?.(t('documentProtect'));return;}identity=await documents.release(path,member,identity.epoch);update();}catch(e){showError(e);}};
 ctl.save.onclick=async()=>{try{if(drain)await drain;if(!saveable())return;changing=true;update();const result=await documents.commit(path,member,identity.epoch,revision);head=result.head;dirty=false;revision=null;stageError=null;}catch(e){showError(e);}finally{changing=false;update();void refresh();}};
 ctl.sub.onclick=async()=>{try{if(drain)await drain;const protectedText=dirty&&stageError?area.value:null;const result=await documents.createSub(path,member,head);const f=await documents.info(path);populate(f);await setMember(result.member);if(protectedText!==null){area.value=protectedText;area.oninput();}}catch(e){showError(e);}};
 ctl.switch.onclick=async()=>{try{await documents.switchMain(path,member);await refresh();}catch(e){showError(e);}};
 reject.onclick=async()=>{try{identity=await documents.reject(path,member,identity.requestId);update();}catch(e){showError(e);}};
 const off=documents.subscribe(changed=>{if(changed===path)void refresh();else void refreshList().catch(showError);});
 const focus=()=>void refresh();window.addEventListener('focus',focus);void refreshList().catch(showError);update();
 return ()=>{closed=true;off();window.removeEventListener('focus',focus);clearInterval(interval);};
}
