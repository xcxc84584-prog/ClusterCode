import { createDiagnosis } from './diagnosis-core.mjs';
import { plotMarkup } from './diagnosis-plot.mjs';
import { palette, normalizeAppearance } from './starlight.mjs';

const get=(key,fallback)=>{try{return JSON.parse(localStorage.getItem('cluster-code.ui.'+key))??fallback;}catch{return fallback;}};
const set=(key,value)=>{try{localStorage.setItem('cluster-code.ui.'+key,JSON.stringify(value));}catch{}};
const MAX_COMMANDS=100,MAX_BATCH_CHARS=32768,MAX_OUTPUT=140000,MAX_ENTRIES=400;
const clamp=(v,min,max)=>Math.max(min,Math.min(max,v));
const strings={
 'zh-TW':['執行','停止','輸入 help diagnosis 逐級檢索命令。Ctrl+Enter 執行，Enter 換行。','尚未連接數據來源','請設定 X、Y 軸','載入中…','沒有觀測資料','數據查詢失敗','數據配對已失效','圖表窗口','已停止批次','讀取命令'],
 en:['Run','Stop','Type help diagnosis to explore commands. Ctrl+Enter to execute; Enter for a new line.','Data source not connected','Set X and Y axes','Loading…','No observations','Data query failed','Data pairing invalid','Chart','Batch stopped','Commands'],
 fr:['Exécuter','Arrêter','Tapez help diagnosis. Ctrl+Entrée pour exécuter.','Source non connectée','Définissez X et Y','Chargement…','Aucune observation','Échec de la requête','Axes incompatibles','Graphique','Lot arrêté','Commandes'],
 ja:['実行','停止','help diagnosis で検索。Ctrl+Enter で実行。','データソース未接続','X、Y 軸を設定','読み込み中…','観測データなし','取得失敗','軸の組み合わせが無効','グラフ','バッチ停止','コマンド'],
 es:['Ejecutar','Detener','Escribe help diagnosis. Ctrl+Enter para ejecutar.','Fuente no conectada','Define los ejes X e Y','Cargando…','Sin observaciones','Error de consulta','Ejes incompatibles','Gráfico','Lote detenido','Comandos'],
 hi:['चलाएँ','रोकें','help diagnosis लिखें। Ctrl+Enter से चलाएँ।','डेटा स्रोत कनेक्ट नहीं है','X और Y अक्ष सेट करें','लोड हो रहा है…','कोई अवलोकन नहीं','डेटा क्वेरी विफल','अक्ष असंगत','चार्ट','बैच रुका','कमांड']
};
const statusIndex={offline:3,unconfigured:4,loading:5,empty:6,error:7,incompatible:8};

export function mountDiagnosis({source=null,dataDefinitions,root=document.querySelector('#diagnosis')}={}){
  const $=id=>root.querySelector('#'+id),charts=$('diagCharts'),divider=$('diagDivider'),output=$('diagOutput'),input=$('diagInput'),run=$('diagRun'),stop=$('diagStop');
  const lang=get('lang','zh-TW'),t=strings[lang]||strings['zh-TW'];
  document.documentElement.lang=strings[lang]?lang:'zh-TW';
  const pref=normalizeAppearance(get('appearance4',{}),[35,22,50,5,40],'#141414');
  const appearance=palette(pref);
  for(const [k,v] of Object.entries(appearance.values))document.documentElement.style.setProperty('--'+k,v);
  document.documentElement.style.colorScheme=appearance.light?'light':'dark';
  run.textContent=t[0];stop.textContent=t[1];input.setAttribute('aria-label',t[11]);
  let split=clamp(Number(get('diagnosis.split',60))||60,20,80),drag=null,batch=null,total=0,history=[],historyIndex=0,draft='',state={mode:'auto',windows:[]},disposed=false;
  const panels=new Map(),entries=[];
  const applySplit=(value,persist=false)=>{split=clamp(Math.round(value),20,80);root.style.setProperty('--diag-split',split+'%');divider.setAttribute('aria-valuenow',String(split));if(persist)set('diagnosis.split',split);};
  applySplit(split);
  function append(value,kind=''){
    let text;
    try{text=typeof value==='string'?value:JSON.stringify(value,null,2)??'—';}catch{text='[Unserializable response]';}
    text=text.slice(0,12000);
    const node=document.createElement('span');if(kind)node.className=kind;
    node.textContent=text+'\n';output.append(node);entries.push({node,size:text.length+1});total+=text.length+1;
    while(entries.length>MAX_ENTRIES||total>MAX_OUTPUT){const old=entries.shift();old.node.remove();total-=old.size;}
    output.scrollTop=output.scrollHeight;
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
  const core=createDiagnosis({source,dataDefinitions,onChartChange:updateChart});
  async function executeBatch(){
    if(batch||disposed)return;
    const raw=input.value;
    if(!raw.trim())return;
    if(raw.length>MAX_BATCH_CHARS){append('BATCH_LIMIT: 32768 characters.','diag-error');return;}
    const lines=raw.split(/\r?\n/).map(s=>s.trim()).filter(s=>s&&!s.startsWith('#'));
    if(lines.length>MAX_COMMANDS){append('BATCH_LIMIT: 100 commands.','diag-error');return;}
    history.push(raw);if(history.length>100)history.shift();historyIndex=history.length;draft='';
    input.value='';run.disabled=true;stop.hidden=false;input.readOnly=true;
    const controller=batch=new AbortController();
    try{
      for(const line of lines){
        if(controller.signal.aborted)break;
        append('CC:\\> '+line,'diag-command');
        try{
          const result=await core.execute(line,{signal:controller.signal});
          if(controller.signal.aborted)break;
          if(result?.clear)clear();else if(result!=null)append(result);
        }catch(error){if(!controller.signal.aborted)append((error?.code||'ERROR')+': '+(error?.code?error.message:'Command failed.'),'diag-error');}
      }
      if(controller.signal.aborted)append(t[10]);
    }finally{batch=null;run.disabled=false;stop.hidden=true;input.readOnly=false;if(!disposed)input.focus();}
  }
  function stopBatch(){batch?.abort();}
  function inputKey(e){
    if((e.ctrlKey||e.metaKey)&&e.key==='Enter'){e.preventDefault();void executeBatch();return;}
    if(e.key==='Escape'&&batch){e.preventDefault();stopBatch();return;}
    if(batch)return;
    if(e.key==='Tab'&&!e.shiftKey){
      const at=input.selectionStart;if(input.selectionEnd!==at||input.value.slice(at).split('\n')[0].trim())return;
      const start=input.value.lastIndexOf('\n',at-1)+1,line=input.value.slice(start,at),matches=core.complete(line);
      if(!matches.length)return;
      e.preventDefault();
      if(matches.length===1){const from=at-(line.match(/\S*$/)?.[0].length||0);input.setRangeText(matches[0]+' ',from,at,'end');}
      else append(matches.join('  '));
    }
    if(e.altKey&&['ArrowUp','ArrowDown'].includes(e.key)){
      e.preventDefault();if(!history.length)return;
      if(historyIndex===history.length)draft=input.value;
      historyIndex=clamp(historyIndex+(e.key==='ArrowUp'?-1:1),0,history.length);
      input.value=historyIndex===history.length?draft:history[historyIndex];input.setSelectionRange(input.value.length,input.value.length);
    }
  }
  function down(e){if(e.button!==0&&e.pointerType==='mouse')return;drag=e.pointerId;divider.setPointerCapture(e.pointerId);e.preventDefault();}
  function move(e){if(drag!==e.pointerId)return;const rect=root.getBoundingClientRect();if(rect.height>0)applySplit((e.clientY-rect.top)/rect.height*100);}
  function end(e){if(drag!==e.pointerId)return;drag=null;applySplit(split,true);}
  function dividerKey(e){
    if(!['ArrowUp','ArrowDown','Home','End'].includes(e.key))return;e.preventDefault();
    applySplit(e.key==='Home'?20:e.key==='End'?80:split+(e.key==='ArrowUp'?-2:2),true);
  }
  run.addEventListener('click',executeBatch);stop.addEventListener('click',stopBatch);input.addEventListener('keydown',inputKey);
  divider.addEventListener('pointerdown',down);divider.addEventListener('pointermove',move);divider.addEventListener('pointerup',end);divider.addEventListener('pointercancel',end);divider.addEventListener('lostpointercapture',end);divider.addEventListener('keydown',dividerKey);
  append(t[2]);input.focus();
  return {...core,executeBatch,dispose(){disposed=true;stopBatch();core.dispose();observer?.disconnect();run.removeEventListener('click',executeBatch);stop.removeEventListener('click',stopBatch);input.removeEventListener('keydown',inputKey);divider.removeEventListener('pointerdown',down);divider.removeEventListener('pointermove',move);divider.removeEventListener('pointerup',end);divider.removeEventListener('pointercancel',end);divider.removeEventListener('lostpointercapture',end);divider.removeEventListener('keydown',dividerKey);}};
}
