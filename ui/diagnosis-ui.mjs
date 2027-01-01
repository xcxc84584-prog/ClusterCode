import {createPublicConfig} from './global-config.mjs';
import {createInlineProgress} from './progress.mjs';
import { createDiagnosis,isCredentialCommand,isAdminLogin } from './diagnosis-core.mjs';
import { plotMarkup } from './diagnosis-plot.mjs';
import { palette, normalizeAppearance } from './starlight.mjs';
import {translations,localePackIssues} from './locale.mjs';

import {createPreferenceStore} from './preference-store.mjs';
const {get,set}=createPreferenceStore();
const MAX_COMMANDS=100,MAX_BATCH_CHARS=32768,MAX_OUTPUT=140000,MAX_ENTRIES=400;
const clamp=(v,min,max)=>Math.max(min,Math.min(max,v));
const strings={
 'zh-TW':['執行','停止','輸入 help diagnosis 逐級檢索命令。Enter 執行，Shift+Enter 換行。','尚未連接數據來源','請設定 X、Y 軸','載入中…','沒有觀測資料','數據查詢失敗','數據配對已失效','圖表窗口','已停止批次','讀取命令'],
 en:['Run','Stop','Type help diagnosis to explore commands. Enter to execute; Shift+Enter for a new line.','Data source not connected','Set X and Y axes','Loading…','No observations','Data query failed','Data pairing invalid','Chart','Batch stopped','Commands'],
 fr:['Exécuter','Arrêter','Tapez help diagnosis. Entrée pour exécuter, Maj+Entrée pour une nouvelle ligne.','Source non connectée','Définissez X et Y','Chargement…','Aucune observation','Échec de la requête','Axes incompatibles','Graphique','Lot arrêté','Commandes'],
 ja:['実行','停止','help diagnosis で検索。Enter で実行、Shift+Enter で改行。','データソース未接続','X、Y 軸を設定','読み込み中…','観測データなし','取得失敗','軸の組み合わせが無効','グラフ','バッチ停止','コマンド'],
 es:['Ejecutar','Detener','Escribe help diagnosis. Enter para ejecutar, Mayús+Enter para nueva línea.','Fuente no conectada','Define los ejes X e Y','Cargando…','Sin observaciones','Error de consulta','Ejes incompatibles','Gráfico','Lote detenido','Comandos'],
 hi:['चलाएँ','रोकें','help diagnosis लिखें। Enter से चलाएँ, Shift+Enter से नई पंक्ति।','डेटा स्रोत कनेक्ट नहीं है','X और Y अक्ष सेट करें','लोड हो रहा है…','कोई अवलोकन नहीं','डेटा क्वेरी विफल','अक्ष असंगत','चार्ट','बैच रुका','कमांड']
};
const statusIndex={offline:3,unconfigured:4,loading:5,empty:6,error:7,incompatible:8};
const passwordStrings={
 'zh-TW':['管理員登入','管理員密碼','登入','取消','密碼不會保存於命令歷史。','正在驗證身分…'],
 en:['Administrator sign-in','Administrator password','Sign in','Cancel','The password is not saved in command history.','Verifying identity…'],
 fr:['Connexion administrateur','Mot de passe administrateur','Se connecter','Annuler','Le mot de passe n’est pas enregistré dans l’historique.','Vérification de l’identité…'],
 ja:['管理者ログイン','管理者パスワード','ログイン','キャンセル','パスワードはコマンド履歴に保存されません。','本人確認中…'],
 es:['Acceso de administrador','Contraseña de administrador','Iniciar sesión','Cancelar','La contraseña no se guarda en el historial.','Verificando identidad…'],
 hi:['प्रशासक लॉगिन','प्रशासक पासवर्ड','लॉगिन','रद्द करें','पासवर्ड कमांड इतिहास में सहेजा नहीं जाता।','पहचान सत्यापित हो रही है…']
};

export const diagnosisLocalizationIssues=()=>[...localePackIssues(strings,12),...localePackIssues(passwordStrings,6)];
export function mountDiagnosis({source=null,dataDefinitions,localExecute,isLocalCommand,root=document.querySelector('#diagnosis')}={}){
  const $=id=>root.querySelector('#'+id),charts=$('diagCharts'),divider=$('diagDivider'),terminal=$('diagTerminal'),output=$('diagOutput'),input=$('diagInput'),prompt=$('diagPromptLine');
  const lang=get('lang','zh-TW'),t=strings[lang]||strings['zh-TW'];
  const passwordText=passwordStrings[lang]||passwordStrings['zh-TW'];
  document.documentElement.lang=strings[lang]?lang:'zh-TW';
  const pref=normalizeAppearance(get('appearance4',{}),[35,22,50,5,40],'#141414');
  const appearance=palette(pref);
  for(const [k,v] of Object.entries(appearance.values))document.documentElement.style.setProperty('--'+k,v);
  document.documentElement.style.colorScheme=appearance.light?'light':'dark';
  const labels=translations(lang).t;
  input.setAttribute('aria-label',t[11]);
  charts.setAttribute('aria-label',labels('diagCharts'));
  divider.setAttribute('aria-label',labels('diagResize'));
  terminal.setAttribute('aria-label',labels('diagTerminal'));
  $('diagProgress')?.querySelector('progress')?.setAttribute('aria-label',labels('progress'));
  const heading=document.querySelector('.diag-head span');if(heading)heading.textContent=labels('diagTitle');
  let split=clamp(Number(get('diagnosis.split',60))||60,20,80),drag=null,batch=null,total=0,history=[],historyIndex=0,draft='',state={mode:'auto',windows:[]},disposed=false;
  const panels=new Map(),entries=[];
  const applySplit=(value,persist=false)=>{split=clamp(Math.round(value),20,80);root.style.setProperty('--diag-split',split+'%');divider.setAttribute('aria-valuenow',String(split));if(persist)set('diagnosis.split',split);};
  applySplit(split);
  function append(value,kind=''){
    let text;
    try{text=typeof value==='string'?value:JSON.stringify(value,null,2)??'—';}catch{text='[Unserializable response]';}
    if(text.length>120000)text=text.slice(0,119900)+'\n[OUTPUT_LIMIT: request a smaller page using -Limit and -Cursor.]';
    const node=document.createElement('span');if(kind)node.className=kind;else if(/^TIME\s+HASH\s+TYPE\s+BRANCH/.test(text))node.className='diag-version-table';
    node.textContent=text+'\n';output.append(node);entries.push({node,size:text.length+1});total+=text.length+1;
    while(entries.length>MAX_ENTRIES||total>MAX_OUTPUT){const old=entries.shift();old.node.remove();total-=old.size;}
    terminal.scrollTop=terminal.scrollHeight;
  }
  function clear(){output.replaceChildren();entries.length=0;total=0;}
  function draw(panel,w){
    if(!panel.isConnected)return;
    const plot=panel.querySelector('.diag-plot');
    plot.querySelector('.diag-svg').innerHTML=plotMarkup(w,plot.clientWidth,plot.clientHeight);
    const status=plot.querySelector('.diag-chart-status');status.hidden=w.status==='ready';status.textContent=t[statusIndex[w.status]]||'';
  }
  const observer=typeof ResizeObserver==='function'?new ResizeObserver(es=>{
    for(const entry of es){const panel=entry.target.closest('.diag-card'),w=state.windows.find(c=>String(c.id)===panel?.dataset.id);if(panel&&w)draw(panel,w);}
  }):null;
  function updateChart(next){
    state=next;const visible=next.windows.length>0;
    root.classList.toggle('has-charts',visible);charts.hidden=!visible;divider.hidden=!visible;charts.classList.toggle('custom',next.mode==='custom');
    for(const [id,panel] of panels)if(!next.windows.some(w=>w.id===id)){observer?.unobserve(panel.querySelector('.diag-plot'));panel.remove();panels.delete(id);}
    for(const w of next.windows){
      let panel=panels.get(w.id);
      if(!panel){
        panel=document.createElement('article');panel.className='diag-card';panel.dataset.id=String(w.id);
        panel.innerHTML='<header><strong></strong><span></span></header><div class="diag-plot"><div class="diag-svg"></div><div class="diag-chart-status" role="status"></div></div>';
        panels.set(w.id,panel);charts.append(panel);observer?.observe(panel.querySelector('.diag-plot'));
      }
      const p=w.placement;
      panel.style.order=w.id;
      panel.style.gridArea=p.row+' / '+p.col+' / span '+p.rows+' / span '+p.cols;
      panel.querySelector('strong').textContent=t[9]+' '+w.id;
      const name=w.x&&w.y?w.x+' × '+w.y+' · '+w.range+' · '+w.type+(w.yUnit?' · '+w.yUnit:''):'—';
      const label=panel.querySelector('header span');label.textContent=name;label.title=name;
      draw(panel,w);
    }
  }
  const config=createPublicConfig({enabled:!!source?.remote});config.start();
  const progress=createInlineProgress($('diagProgress'),{delayMs:()=>config.snapshot().uiProgressDelayMs});
  const core=createDiagnosis({source,dataDefinitions,onChartChange:updateChart,localExecute,isLocalCommand});
  function readPassword(signal){return new Promise(resolve=>{
    if(signal?.aborted){resolve(null);return;}
    const dialog=document.createElement('dialog'),form=document.createElement('form'),heading=document.createElement('h2'),label=document.createElement('label'),field=document.createElement('input'),hint=document.createElement('p'),actions=document.createElement('div'),cancel=document.createElement('button'),submit=document.createElement('button');
    dialog.className='diag-password-dialog';dialog.setAttribute('aria-labelledby','diagPasswordTitle');dialog.setAttribute('aria-describedby','diagPasswordHint');
    heading.id='diagPasswordTitle';heading.textContent=passwordText[0];label.htmlFor='diagPasswordField';label.textContent=passwordText[1];
    field.id='diagPasswordField';field.type='password';field.autocomplete='current-password';field.autocapitalize='none';field.spellcheck=false;field.enterKeyHint='go';field.required=true;
    hint.id='diagPasswordHint';hint.textContent=passwordText[4];actions.className='diag-password-actions';
    cancel.type='button';cancel.textContent=passwordText[3];submit.type='submit';submit.textContent=passwordText[2];submit.className='primary';
    actions.append(cancel,submit);form.append(heading,label,field,hint,actions);dialog.append(form);document.body.append(dialog);
    // Keep the modal inside the visible area when a mobile keyboard resizes it.
    const viewport=window.visualViewport,position=()=>{if(!viewport)return;dialog.style.setProperty('--diag-view-center',viewport.offsetTop+viewport.height/2+'px');dialog.style.setProperty('--diag-view-height',viewport.height+'px');};
    let closed=false;
    const finish=value=>{if(closed)return;closed=true;field.value='';signal?.removeEventListener('abort',abort);viewport?.removeEventListener('resize',position);viewport?.removeEventListener('scroll',position);if(dialog.open)dialog.close();dialog.remove();resolve(value);};
    const abort=()=>finish(null);
    form.addEventListener('submit',e=>{e.preventDefault();finish(field.value);});
    cancel.addEventListener('click',abort);dialog.addEventListener('cancel',e=>{e.preventDefault();abort();});dialog.addEventListener('close',abort);
    signal?.addEventListener('abort',abort,{once:true});viewport?.addEventListener('resize',position);viewport?.addEventListener('scroll',position);position();dialog.showModal();field.focus({preventScroll:true});
  });}
  async function executeBatch(){
    if(batch||disposed)return;
    const raw=readInput();
    if(!raw.trim())return;
    if(raw.length>MAX_BATCH_CHARS){append('BATCH_LIMIT: 32768 characters.','diag-error');return;}
    const lines=raw.split(/\r?\n/).map(s=>s.trim()).filter(s=>s&&!s.startsWith('#'));
    if(lines.length>MAX_COMMANDS){append('BATCH_LIMIT: 100 commands.','diag-error');return;}
    const safeLines=raw.split(/\r?\n/).filter(line=>!isCredentialCommand(line)).join('\n');
    if(safeLines.trim()){history.push(safeLines);if(history.length>100)history.shift();}
    historyIndex=history.length;draft='';
    writeInput('');prompt.setAttribute('aria-busy','true');
    const controller=batch=new AbortController();
    let done=0,job=progress.start(t[5],lines.length),verifying=false;
    const startProgress=label=>{job.finish();job=progress.start(label,lines.length);job.update(done);};
    async function promptPassword(){
      // Waiting for the person to enter a password is not network progress.
      job.finish();const password=await readPassword(controller.signal);
      if(password===null){controller.abort();return '';}
      verifying=true;startProgress(passwordText[5]);return password;
    }
    try{
      for(const line of lines){
        if(controller.signal.aborted)break;
        append('CC:\\> '+(isCredentialCommand(line)?(/^\s*\/?admin/i.test(line)?'/admin [redacted]':'agent [redacted]'):line),'diag-command');
        try{
          if(isAdminLogin(line)&&!/^\s*\/?admin\s*$/i.test(line)&&!/^\s*\/?admin\s+-\?\s*$/i.test(line)){verifying=true;startProgress(passwordText[5]);}
          const result=await core.execute(line,{signal:controller.signal,readPassword:promptPassword});
          if(controller.signal.aborted){if(result?.committed===true)append(result);break;}
          if(result?.mode&&result?.identity){clear();core.resetChart();history=[];historyIndex=0;draft='';root.querySelector('.diag-prompt').textContent='['+result.mode.toUpperCase()+':'+result.identity.role.toUpperCase()+'] >';append(result);}else if(result?.clear)clear();else if(result!=null)append(result);
        }catch(error){if(!controller.signal.aborted)append((error?.code||'ERROR')+': '+(error?.code?error.message:labels('diagCommandFailed'))+(/^[a-f0-9-]{36}$/i.test(error?.trace??'')?' · Trace '+error.trace:''),'diag-error');}finally{job.update(++done);if(verifying){verifying=false;if(done<lines.length&&!controller.signal.aborted)startProgress(t[5]);}}
      }
      if(controller.signal.aborted)append(t[10]);
    }finally{job.finish();batch=null;prompt.removeAttribute('aria-busy');if(!disposed)focusInput();}
  }
  function stopBatch(){batch?.abort();}
  // Only the active prompt is editable. Output and old prompts are normal text.
  // Browser editing may create BRs or block wrappers. Preserve actual line breaks
  // rather than reading layout-dependent innerText; ignore the internal caret anchor.
  function plainText(root){
    let text='';
    const walk=node=>{
      for(const child of node.childNodes){
        if(child.nodeType===3){text+=child.nodeValue;continue;}
        if(child.nodeName==='BR'){text+='\n';continue;}
        const block=child.nodeName==='DIV'||child.nodeName==='P';
        if(block&&text&&!text.endsWith('\n'))text+='\n';
        walk(child);
        if(block&&child.nextSibling&&!text.endsWith('\n'))text+='\n';
      }
    };
    walk(root);
    return text.replace(/\u200b/g,'').replace(/\r\n?/g,'\n');
  }
  function readInput(){
    // Native deletion can leave a single placeholder BR in an otherwise empty editor.
    if(!input.textContent&&input.querySelectorAll('br').length<=1)return '';
    return plainText(input);
  }
  function focusInput(){
    input.focus({preventScroll:true});
    terminal.scrollTop=terminal.scrollHeight;
  }
  function selection(){
    const sel=window.getSelection();
    if(!sel?.rangeCount)return null;
    const range=sel.getRangeAt(0);
    if(!input.contains(range.startContainer)||!input.contains(range.endContainer))return null;
    const before=range.cloneRange();before.selectNodeContents(input);before.setEnd(range.startContainer,range.startOffset);
    const start=plainText(before.cloneContents()).length;
    return {start,end:start+plainText(range.cloneContents()).length};
  }
  function writeInput(text,at=text.length){
    // Keep a real caret position on a new blank line. Without an anchor,
    // Chromium can collapse a final LF during the next native text insertion.
    input.textContent=text.endsWith('\n')?text+'\u200b':text;
    const sel=window.getSelection(),range=document.createRange();
    if(input.firstChild)range.setStart(input.firstChild,Math.min(at,text.length));
    else range.setStart(input,0);
    range.collapse(true);sel.removeAllRanges();sel.addRange(range);
    terminal.scrollTop=terminal.scrollHeight;
  }
  function replaceSelection(text){
    const raw=readInput(),pos=selection()||{start:raw.length,end:raw.length};
    pos.start=Math.min(pos.start,raw.length);pos.end=Math.min(pos.end,raw.length);
    const next=raw.slice(0,pos.start)+text+raw.slice(pos.end);
    if(next.length>MAX_BATCH_CHARS){append('BATCH_LIMIT: 32768 characters.','diag-error');return;}
    writeInput(next,pos.start+text.length);
  }
  function inputKey(e){
    // An IME confirmation Enter is not a command submission.
    if(e.isComposing||e.keyCode===229)return;
    const ctrlC=(e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='c';
    if(batch){
      if(e.key==='Escape'||(ctrlC&&window.getSelection()?.isCollapsed)){e.preventDefault();stopBatch();}
      else if(e.key==='Enter')e.preventDefault();
      return;
    }
    if(e.key==='Enter'){
      e.preventDefault();
      if(e.shiftKey){replaceSelection('\n');}else void executeBatch();
      return;
    }
    if(e.key==='Escape'){e.preventDefault();writeInput('');return;}
    if(e.key==='Tab'&&!e.shiftKey){
      const pos=selection(),raw=readInput();
      if(!pos||pos.start!==pos.end||raw.slice(pos.start).split('\n')[0].trim())return;
      const at=pos.start,start=raw.lastIndexOf('\n',at-1)+1,line=raw.slice(start,at),matches=core.complete(line);
      if(!matches.length)return;
      e.preventDefault();
      if(matches.length===1){const from=at-(line.match(/\S*$/)?.[0].length||0),insert=matches[0]+' ';writeInput(raw.slice(0,from)+insert+raw.slice(at),from+insert.length);}
      else append(matches.join('  '));
      return;
    }
    if(['ArrowUp','ArrowDown'].includes(e.key)){
      const raw=readInput();
      if(raw.includes('\n')&&!e.altKey)return;
      e.preventDefault();if(!history.length)return;
      if(historyIndex===history.length)draft=raw.split(/\r?\n/).filter(line=>!isCredentialCommand(line)).join('\n');
      historyIndex=clamp(historyIndex+(e.key==='ArrowUp'?-1:1),0,history.length);
      writeInput(historyIndex===history.length?draft:history[historyIndex]);
    }
  }
  function beforeInput(e){
    if(batch){e.preventDefault();return;}
    // Mobile virtual keyboards may only emit beforeinput, not keydown.
    if(!e.isComposing&&['insertParagraph','insertLineBreak'].includes(e.inputType)){
      e.preventDefault();void executeBatch();
    }
  }
  function paste(e){
    e.preventDefault();if(batch)return;
    const plain=e.clipboardData?.getData('text/plain')||'';
    replaceSelection(plain.replace(/\r\n?/g,'\n'));
  }
  function clickedTerminal(e){
    if(input.contains(e.target)||!window.getSelection()?.isCollapsed)return;
    focusInput();writeInput(readInput());
  }
  function scrolledInput(){
    terminal.scrollTop=terminal.scrollHeight;
  }
  function down(e){if(e.button!==0&&e.pointerType==='mouse')return;drag=e.pointerId;divider.setPointerCapture(e.pointerId);e.preventDefault();}
  function move(e){if(drag!==e.pointerId)return;const rect=root.getBoundingClientRect();if(rect.height>0)applySplit((e.clientY-rect.top)/rect.height*100);}
  function end(e){if(drag!==e.pointerId)return;drag=null;applySplit(split,true);}
  function dividerKey(e){
    if(!['ArrowUp','ArrowDown','Home','End'].includes(e.key))return;e.preventDefault();
    applySplit(e.key==='Home'?20:e.key==='End'?80:split+(e.key==='ArrowUp'?-2:2),true);
  }
  input.addEventListener('keydown',inputKey);input.addEventListener('beforeinput',beforeInput);input.addEventListener('paste',paste);input.addEventListener('input',scrolledInput);terminal.addEventListener('click',clickedTerminal);
  divider.addEventListener('pointerdown',down);divider.addEventListener('pointermove',move);divider.addEventListener('pointerup',end);divider.addEventListener('pointercancel',end);divider.addEventListener('lostpointercapture',end);divider.addEventListener('keydown',dividerKey);
  append(t[2]);if(source?.login)append(source.remote?'user · admin · agent "token" · whoami':'/admin  ·  /logout  ·  help /admin');if(source?.remote){const bootstrap=progress.start(t[5]);void source.ready().then(()=>{root.querySelector('.diag-prompt').textContent='[USER] >';}).catch(()=>append('Diagnosis identity unavailable.','diag-error')).finally(()=>bootstrap.finish());}focusInput();
  return {...core,executeBatch,dispose(){disposed=true;config.dispose();stopBatch();core.dispose();observer?.disconnect();input.removeEventListener('keydown',inputKey);input.removeEventListener('beforeinput',beforeInput);input.removeEventListener('paste',paste);input.removeEventListener('input',scrolledInput);terminal.removeEventListener('click',clickedTerminal);divider.removeEventListener('pointerdown',down);divider.removeEventListener('pointermove',move);divider.removeEventListener('pointerup',end);divider.removeEventListener('pointercancel',end);divider.removeEventListener('lostpointercapture',end);divider.removeEventListener('keydown',dividerKey);}};
}
