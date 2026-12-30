import { $, esc, icon, UI } from './components.mjs';
import { agentNameButton } from './agent-name.mjs';
import {attachmentGroup,attachmentRow} from './attachment.mjs';
import { buildNativeFilesZip } from './native-zip.mjs';

export function balancedRows(items, max=5) {
  const count=Math.ceil(items.length/max);
  if(!count)return [];
  const base=Math.floor(items.length/count), extra=items.length%count;
  let at=0;
  return Array.from({length:count},(_,i)=>{
    const size=base+(i<extra?1:0);
    const row=items.slice(at,at+size);at+=size;return row;
  });
}
export function messageText(message,t,L) {
  return message.text ?? '';
}
const attachmentNames=m=>m.files?.map(f=>f.name)||[];
const exportText=(m,t,L)=>[messageText(m,t,L),...attachmentNames(m).map(name=>'＋ '+name)].filter(Boolean).join('\n');
export function messageMarkup(m,agent,t,L,selection,locale='zh-TW') {
  const text=messageText(m,t,L), files=m.files||[];
  const attachments=files.length>1?attachmentGroup(files,t,locale,'attachmentCollection:'+m.id):files.length?attachmentRow(files[0],t,locale,'openAttachment:'+files[0].id):'';
  const head=m.role==='assistant'?'<div class="ai-message-head" title="'+esc(agent.name)+'">'+icon(agent.parent?'subagent':'agent')+
    agentNameButton(agent,t)+'<span>'+esc(t('agentId')+' '+agent.id)+'</span></div>':'';
  const checked=selection?.has(m.id);
  const select=selection?'<button type="button" class="message-select" data-act="pickMessage:'+esc(m.id)+'" aria-pressed="'+checked+'" aria-label="'+esc(t('historyCount').replace('{n}',checked?'1':'0'))+'">'+(checked?'✓':'')+'</button>':'';
  return '<div class="message-entry '+m.role+(selection?' selecting':'')+'">'+select+'<div class="message-content">'+head+'<div role="button" tabindex="0" aria-haspopup="dialog" aria-label="'+esc(t('messageActions'))+
    '" class="msg '+m.role+'" data-message-id="'+esc(m.id)+'">'+'<div class="markdown-body markdown-source">'+esc(text)+'</div>'+attachments+
    (m.favorite?'<span class="message-favorite" title="'+esc(t('favorite'))+'">'+icon('bookmark')+'</span>':'')+'</div></div></div>';
}
// Downloads use only browser-owned data and never upload. Object URLs are
// dropped after the native download has time to acquire its reference.
export function downloadLocal(blob,name) {
  const url=URL.createObjectURL(blob), a=document.createElement('a');
  a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
export function createMessageUI({t,L,interactions,getMessage,updateMessage,changed,beginSelection,isSelecting,pick,toast}) {
  let releaseUntil=0;
  const item=(glyph,label,action,disabled=false,pressed=null)=>'<button type="button" data-message-action="'+action+'" title="'+esc(label)+'"'+
    (disabled?' disabled':'')+(pressed!==null?' aria-pressed="'+pressed+'"':'')+'>'+icon(glyph)+'<span>'+esc(label)+'</span></button>';
  let target=null;
  function edit(m){
    const id=m.id;
    UI.modal(UI.title(esc(t('editMessage')))+'<form id="messageEditForm" class="agent-rename-form"><textarea id="messageEditText" rows="5" aria-label="'+esc(t('editMessage'))+
      '"></textarea><div class="history-actions"><button type="button" class="choice" data-act="close">'+esc(t('cancel'))+'</button><button class="choice" type="submit">'+esc(t('save'))+'</button></div></form>',false,'modal-stage-message-edit');
    const input=$('#messageEditText');input.value=messageText(m,t,L);input.focus({preventScroll:true});
    $('#messageEditForm').onsubmit=e=>{e.preventDefault();const latest=getMessage(id);if(!latest||(!input.value.trim()&&!latest.files?.length))return;if(updateMessage(id,{text:input.value})){UI.close();changed()}};
  }
  function open(id){
    const m=getMessage(id);if(!m||isSelecting())return;
    target={id,record:m};
    const options=[item('edit',t('editMessage'),'edit'),item('trash',t('historyDelete'),'delete'),item('download',t('downloadMessage'),'download'),
      item('bookmark',t('favorite'),'favorite',false,!!m.favorite),item('copy',t('copyMessage'),'copy')];
    UI.modal('<div class="message-ops">'+UI.title(esc(t('messageActions')))+'<div class="message-op-rows">'+balancedRows(options).map(row=>'<div class="message-op-row" style="--op-count:'+row.length+'">'+row.join('')+'</div>').join('')+'</div></div>',false,'modal-stage-message-actions');
  }
  const press = interactions.trackPress('[data-message-id]', {
    onDown() { releaseUntil = 0; },
    start: (_node,event) => !isSelecting()&&!event.target.closest('a,button,summary,input'),
    release(state,e) {
      if (state.type !== 'mouse' && performance.now() - state.at < interactions.holdMs) return;
      e.preventDefault();
      releaseUntil = performance.now() + 800;
      setTimeout(() => { if (state.node.isConnected) open(state.node.dataset.messageId); }, 0);
    }
  });
  document.addEventListener('click',e=>{
    if(releaseUntil>performance.now()&&(e.detail!==0||e.pointerType==='touch')){releaseUntil=0;e.preventDefault();e.stopImmediatePropagation()}
  },true);
  document.addEventListener('contextmenu',e=>{
    const node=e.target.closest('[data-message-id]');if(!node||e.target.closest('.mdCopy,.attachment-hit,.attachment-group'))return;e.preventDefault();
    if(press.type()==='touch'||e.pointerType==='touch')return;
    if(e.button===2||e.pointerType==='mouse'){press.cancel();open(node.dataset.messageId)}
  });
  document.addEventListener('keydown',e=>{
    const node=e.target.closest('[data-message-id]');if(!node?.dataset.messageId||e.target.closest('a,button,summary,input'))return;
    if(['Enter',' ','ContextMenu'].includes(e.key)||(e.shiftKey&&e.key==='F10')){e.preventDefault();if(isSelecting())pick(node.dataset.messageId);else open(node.dataset.messageId)}
  });
  document.addEventListener('click',async e=>{
    const button=e.target.closest('[data-message-action]');if(!button?.dataset.messageAction||!target)return;
    const {id,record}=target,m=getMessage(id);if(m!==record){UI.close();return;}
    switch(button.dataset.messageAction) {
      case 'edit':edit(m);break;
      case 'delete':
      case 'download':UI.close();beginSelection(button.dataset.messageAction,id);break;
      case 'favorite':if(updateMessage(id,{favorite:!m.favorite})){UI.close();changed();}break;
      case 'copy':
        try{await navigator.clipboard.writeText(exportText(m,t,L));toast(t('copiedMessage'));UI.close()}catch{toast(t('copyFailed'))}break;

    }
  });
  return {open};
}

// Same native-file semantics as Chat: one file retains its original type;
// multiple files (including text-only messages) form one collision-safe ZIP.
export async function downloadMessages(messages,t,L,{signal,onProgress} = {}) {
  const files=[];
  let size = 22;
  for(const m of messages){
    signal?.throwIfAborted();
    const start = files.length;
    const native=(m.files||[]).filter(f=>f.file);
    if(native.length)for(const f of native)files.push({name:f.name,blob:f.file});
    else if(messageText(m,t,L))files.push({name:'message-'+m.id+'.md',blob:new Blob([messageText(m,t,L)],{type:'text/markdown;charset=utf-8'})});
    for (let i = start; i < files.length; i++) size += files[i].blob.size + 76;
    // A single file downloads directly even if it exceeds the archive limit.
    if (files.length > 10_000 || (files.length > 1 && size > 100 * 1024 * 1024)) {
      throw new RangeError('CHAT_HISTORY_ZIP_TOO_LARGE');
    }
  }
  if(!files.length)return;
  if(files.length===1){downloadLocal(files[0].blob,files[0].name);return;}
  const zip=await buildNativeFilesZip(files.map(f=>({...f,size:f.blob.size})), f=>f.blob.stream(), {signal,onProgress});
  downloadLocal(zip,'Cluster-Code-Files.zip');
}
