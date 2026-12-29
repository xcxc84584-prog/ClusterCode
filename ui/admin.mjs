import { esc } from './components.mjs';
import { translations, locales } from './locale.mjs';
import { normalizeAppearance, palette } from './starlight.mjs';
import { ranges, PAGE_SIZE, MAX_POINTS, WINDOW_SECONDS, metricKeys, serviceKeys, pageResult, catalogResult, seriesResult, selectCandidates, queryRange } from './admin-data.mjs';
import { chartMarkup } from './admin-chart.mjs';

const local = (key, fallback) => {
  try {return JSON.parse(localStorage.getItem('cluster-code.ui.'+key))??fallback;} catch {return fallback;}
};
const cell = value => `<td title="${esc(value??'—')}">${esc(value??'—')}</td>`;
const opt = (value,label,selected=false) => `<option value="${esc(value)}"${selected?' selected':''}>${esc(label)}</option>`;

// Nothing is fetched or persisted by the static UI. An authenticated host may inject source.
export function mountAdmin({page='log',source=null,root=document.querySelector('#adminRoot'),confirmChange=message=>window.confirm(message)}={}) {
  const lang=local('lang','zh-TW'),locale=locales.includes(lang)?lang:'zh-TW';
  const copy=translations(locale), t=key=>copy.t('admin.'+key);
  const {values,light}=palette(normalizeAppearance(local('appearance4',{}),[35,22,50,5,40],'#141414'));
  for(const [key,value] of Object.entries(values))document.documentElement.style.setProperty('--'+key,value);
  document.documentElement.style.colorScheme=light?'light':'dark';
  document.documentElement.lang=locale;
  document.title='Cluster Code · '+t(page);
  const supplier=page==='supplier';
  const state={tab:'users',query:'',level:'',userId:'',userLabel:'',logRange:'lastDay',item:'',metric:'',range:'lastHour',chart:'line'};
  const lists=Object.fromEntries(['users','logs','services','providers'].map(k=>[k,{rows:[],cursors:[null],index:0,nextCursor:null,status:'idle',abort:null,query:null}]));
  let catalog=[],points=[],summary=[],chartRange=queryRange(state.range),unit='',chartStatus='idle',summaryStatus='idle',catalogStatus='idle',inspectionAbort,sourceAbort,summaryAbort,disposed=false;
  let pending=false,actionStatus='',queryTimer;
  const available=method=>typeof source?.[method]==='function';
  const message=status=>status==='loading'?t('loading'):status==='error'?t('failed'):status==='offline'?t('unavailable'):t('empty');
  const empty=text=>`<div class="admin-empty" role="status">${esc(text)}</div>`;
  const button=(label,attrs='',primary=false)=>`<button class="admin-button${primary?' primary':''}" type="button" ${attrs}>${esc(label)}</button>`;
  const select=(id,label,options,disabled=false)=>`<label>${esc(label)}<select id="${id}"${disabled?' disabled':''}>${options}</select></label>`;
  const rangeSelect=(id,value)=>select(id,t('range'),Object.keys(ranges).map(k=>opt(k,t(k),k===value)).join(''));
  const tabs=(items,selected,attr)=>`<div class="switch">${items.map(k=>`<button type="button" data-${attr}="${k}" class="${selected===k?'active':''}" aria-pressed="${selected===k}">${esc(t(k))}</button>`).join('')}</div>`;
  const formatTime=value=>Number.isFinite(Date.parse(value))?new Date(value).toLocaleString(locale):'—';
  const formatNumber=value=>Number.isFinite(value)?new Intl.NumberFormat(locale,{maximumFractionDigits:2}).format(value):'—';
  const pager=k=>{const l=lists[k];return `<div class="admin-pager">${button(t('previous'),`data-prev="${k}" ${l.index===0||l.status==='loading'?'disabled':''}`)}<span class="small">${l.index+1}</span>${button(t('next'),`data-next="${k}" ${!l.nextCursor||l.status==='loading'?'disabled':''}`)}</div>`;};
  const table=(headers,rows,kind)=>{
    const l=lists[kind];
    return `<div class="admin-table-wrap"><table><thead><tr>${headers.map(k=>`<th scope="col">${esc(t(k))}</th>`).join('')}</tr></thead><tbody>${l.status==='ready'?rows.join(''):''}</tbody></table></div>`+(l.status!=='ready'||!rows.length?empty(message(l.status)):'')+pager(kind);
  };
  const statusText=value=>typeof value==='string'&&value?(['enabled','disabled','unknown'].includes(value)?t(value):value):t('unknown');
  function shell(){
    root.innerHTML=`<header><a class="brand row" href="../"><span class="logo">C</span>Cluster Code</a><nav><a href="../log/" ${!supplier?'aria-current="page"':''}>${esc(t('log'))}</a><a href="../supplier/" ${supplier?'aria-current="page"':''}>${esc(t('supplier'))}</a></nav></header>
    <div class="admin-title"><h1>${esc(t(page))}</h1><div class="row"><div class="admin-status"><span class="admin-dot"></span><span id="connectionStatus">${esc(source?t('registered'):t('disconnected'))}</span></div>${button(t('refresh'),'id="adminRefresh"')}</div></div><p id="actionStatus" class="admin-notice" role="status"></p><div id="adminContent"></div>`;
  }
  const content=()=>root.querySelector('#adminContent');
  function logLayout(){
    content().innerHTML=`<section class="admin-panel">${tabs(['users','logs'],state.tab,'tab')}<div class="admin-controls"><label>${esc(t('search'))}<input id="logSearch" type="search" maxlength="160" value="${esc(state.query)}" placeholder="${esc(t('search'))}"></label>${state.tab==='logs'?`${select('logLevel',t('level'),opt('',t('all'),!state.level)+['debug','info','warn','error'].map(k=>opt(k,k.toUpperCase(),k===state.level)).join(''))}${rangeSelect('logRange',state.logRange)}`:''}</div>${state.tab==='logs'&&state.userId?`<div class="row admin-notice"><span>${esc(t('userFilter'))}: ${esc(state.userLabel||state.userId)}</span>${button(t('clear'),'id="clearUser"')}</div>`:''}<div id="list-${state.tab}"></div></section>`;
    renderList(state.tab);
  }
  function renderList(kind){
    const host=root.querySelector('#list-'+kind);if(!host)return;
    const l=lists[kind],rows=l.rows;
    if(kind==='users'){
      host.innerHTML=table(['user','role','status','updated','manage'],rows.map((r,i)=>`<tr>${cell(r.name||r.id)}${cell(r.role)}${cell(r.enabled===true?t('enabled'):r.enabled===false?t('disabled'):statusText(r.status))}${cell(formatTime(r.updatedAt))}<td><div class="admin-service-row">${button(t('logs'),`data-user-logs="${i}" ${typeof r.id!=='string'?'disabled':''}`)}${button(t(r.enabled?'disable':'enable'),`data-user-action="${i}" ${!available('setUserEnabled')||pending||typeof r.id!=='string'||typeof r.enabled!=='boolean'||r.revision==null?'disabled':''}`)}</div></td></tr>`),kind);
    }else if(kind==='logs'){
      host.innerHTML=table(['time','level','user','module','event','details'],rows.map(r=>`<tr>${cell(formatTime(r.ts))}${cell(r.level)}${cell(r.userName||r.userId)}${cell(r.module)}${cell(r.event)}<td><details><summary>${esc(t('details'))}</summary><div class="admin-details">${esc(typeof r.summary==='string'?r.summary:'—')}</div></details></td></tr>`),kind);
    }else if(kind==='services'){
      host.innerHTML=table(['service','active','strategy','status','switch'],rows.map((r,i)=>{
        const candidates=selectCandidates(r),disabled=!available('switchSupplier')||pending||r.revision==null||!candidates.length;
        return `<tr>${cell(r.label||r.id)}${cell(r.activeProviderName)}${cell(r.strategy)}${cell(statusText(r.status))}<td><div class="admin-service-row"><select aria-label="${esc(t('provider')+' · '+(r.label||r.id))}" id="candidate-${i}" ${disabled?'disabled':''}>${opt('',t('selectOption'))}${candidates.map(c=>opt(c.id,c.label)).join('')}</select>${button(t('switch'),`data-switch="${i}" disabled`,true)}</div></td></tr>`;
      }),kind);
    }else{
      host.innerHTML=table(['provider','status','region','details'],rows.map(r=>`<tr>${cell(r.label||r.id)}${cell(statusText(r.status))}${cell(r.region)}<td><details><summary>${esc(t('details'))}</summary><div class="admin-details">${esc(Array.isArray(r.capabilities)?r.capabilities.join(', '):'—')}</div></details></td></tr>`),kind);
    }
  }
  const initialCatalog=()=>serviceKeys.map(k=>({id:k,label:t(k),metrics:metricKeys.map(m=>({id:m,label:t(m)}))}));
  function inspectionControls(){
    const options=catalog.length?catalog:(!source?initialCatalog():[]);
    if(!options.some(x=>x.id===state.item))state.item=options[0]?.id||'';
    const metrics=options.find(x=>x.id===state.item)?.metrics||[];
    if(!metrics.some(m=>m.id===state.metric))state.metric=metrics[0]?.id||'';
    const html=`<div class="admin-controls">${select('inspectionItem',t('item'),options.map(x=>opt(x.id,x.label,x.id===state.item)).join(''),!options.length)}${select('inspectionType',t('metric'),metrics.map(x=>opt(x.id,x.label,x.id===state.metric)).join(''),!metrics.length)}${select('chartType',t('chart'),opt('bar',t('bar'),state.chart==='bar')+opt('line',t('line'),state.chart==='line'))}${rangeSelect('inspectionRange',state.range)}</div>`;
    root.querySelector('#inspectionControls').innerHTML=html;
  }
  function supplierLayout(){
    content().innerHTML=`<section class="admin-panel"><h2>${esc(t('services'))}</h2><div id="list-services"></div></section><section class="admin-panel"><h2>${esc(t('providers'))}</h2><div id="list-providers"></div></section><div class="admin-grid"><section class="admin-panel"><h2>${esc(t('inspect'))}</h2><div id="inspectionControls"></div><p class="admin-notice" id="metricNotice" role="status"></p><div class="admin-chart" id="metricChart"></div></section><section class="admin-panel"><div class="admin-metric-head"><h2>${esc(t('average'))}</h2><span class="small">${esc(t('recentWindow'))}</span></div><div id="metricSummary"></div></section></div>`;
    renderList('services');renderList('providers');inspectionControls();renderChart();renderSummary();
  }
  function renderChart(){
    const chart=root.querySelector('#metricChart');if(!chart)return;
    root.querySelector('#metricNotice').textContent=chartStatus==='loading'||chartStatus==='error'?message(chartStatus):catalogStatus==='error'?t('failed'):unit||'';
    chart.innerHTML=chartMarkup(points,chartRange,state.chart,unit,locale,t('noData'),chart.clientWidth);
  }
  function renderSummary(){
    const host=root.querySelector('#metricSummary');if(!host)return;
    if(summaryStatus!=='ready'||!summary.length){host.innerHTML=empty(summaryStatus==='ready'?t('noData'):message(summaryStatus));return;}
    host.innerHTML=`<div class="admin-table-wrap"><table><thead><tr>${['metric','average','now','samples','updated'].map(k=>`<th scope="col">${esc(t(k))}</th>`).join('')}</tr></thead><tbody>${summary.map(r=>`<tr>${cell(r.label)}${cell(Number.isFinite(r.average)?formatNumber(r.average)+' '+(r.unit||''):'—')}${cell(Number.isFinite(r.latest)?formatNumber(r.latest)+' '+(r.unit||''):'—')}${cell(formatNumber(r.sampleCount))}${cell(formatTime(r.observedAt))}</tr>`).join('')}</tbody></table></div>`;
  }
  function resetList(kind){const l=lists[kind];l.abort?.abort();l.cursors=[null];l.index=0;l.nextCursor=null;l.query=null;}
  async function loadList(kind){
    const l=lists[kind];l.abort?.abort();const a=l.abort=new AbortController();
    if(!available('list')){l.status='offline';l.rows=[];renderList(kind);return;}
    l.status='loading';l.rows=[];l.nextCursor=null;renderList(kind);
    const range=queryRange(state.logRange);
    l.query??={limit:PAGE_SIZE,...(kind==='users'?{search:state.query}:kind==='logs'?{search:state.query,level:state.level||undefined,userId:state.userId||undefined,from:new Date(range.from).toISOString(),to:new Date(range.to).toISOString()}:{} )};
    const query={...l.query,cursor:l.cursors[l.index]};
    try{
      const result=pageResult(await source.list(kind,query,{signal:a.signal}));
      if(a.signal.aborted||disposed)return;
      Object.assign(l,result,{status:'ready'});
    }catch{if(a.signal.aborted||disposed)return;l.status='error';}
    renderList(kind);
  }
  async function loadCatalog(){
    sourceAbort?.abort();const a=sourceAbort=new AbortController();
    if(!available('catalog')){catalogStatus='offline';inspectionControls();return;}
    catalogStatus='loading';
    try{const result=catalogResult(await source.catalog({signal:a.signal}));if(a.signal.aborted||disposed)return;catalog=result;catalogStatus='ready';}
    catch{if(a.signal.aborted||disposed)return;catalog=[];catalogStatus='error';}
    inspectionControls();loadInspection();
  }
  async function loadInspection(){
    inspectionAbort?.abort();summaryAbort?.abort();const a=inspectionAbort=new AbortController();
    points=[];summary=[];unit='';chartRange=queryRange(state.range);
    const range=chartRange;
    const request={itemId:state.item,metricId:state.metric,from:new Date(range.from).toISOString(),to:new Date(range.to).toISOString(),maxPoints:MAX_POINTS};
    const canChart=available('metrics')&&catalog.some(x=>x.id===state.item&&x.metrics.some(m=>m.id===state.metric));
    chartStatus=canChart?'loading':'offline';renderChart();
    await Promise.all([
      (async()=>{if(!canChart)return;try{const result=await source.metrics(request,{signal:a.signal});if(a.signal.aborted||disposed)return;points=seriesResult(result,range);unit=typeof result?.unit==='string'?result.unit:'';chartStatus='ready';}catch{if(a.signal.aborted||disposed)return;chartStatus='error';}renderChart();})(),
      loadSummary()
    ]);
  }
  async function loadSummary(){
    summaryAbort?.abort();const a=summaryAbort=new AbortController();
    if(!available('summary')||!catalog.some(x=>x.id===state.item)){summaryStatus='offline';renderSummary();return;}
    if(!summary.length){summaryStatus='loading';renderSummary();}
    try{
      const result=await source.summary({itemId:state.item,windowSeconds:WINDOW_SECONDS},{signal:a.signal});
      if(a.signal.aborted||disposed)return;
      summary=(Array.isArray(result?.rows)?result.rows:[]).filter(r=>r&&typeof r.label==='string').slice(0,50);
      summaryStatus='ready';
    }catch{if(a.signal.aborted||disposed)return;summary=[];summaryStatus='error';}
    renderSummary();
  }
  async function mutate(kind,index){
    if(pending)return;
    const r=lists[kind].rows[index];if(!r||typeof r.id!=='string'||r.revision==null)return;
    let method,request,label;
    if(kind==='services'){
      const id=root.querySelector('#candidate-'+index)?.value;
      if(!selectCandidates(r).some(c=>c.id===id))return;
      method='switchSupplier';request={serviceId:r.id,providerId:id,expectedRevision:r.revision};label='confirmSwitch';
    }else{
      if(typeof r.enabled!=='boolean')return;
      method='setUserEnabled';request={userId:r.id,enabled:!r.enabled,expectedRevision:r.revision};label='confirmUser';
    }
    if(!available(method)||!confirmChange(t(label)))return;
    pending=true;renderList(kind);refreshButton();
    try{const result=await source[method](request);if(result?.applied!==true)throw Error('not applied');actionStatus='';}
    catch{actionStatus=t('noChange');}
    finally{pending=false;if(!disposed){root.querySelector('#actionStatus').textContent=actionStatus;refreshButton();await loadList(kind);}}
  }
  const refreshButton=()=>{root.querySelector('#adminRefresh').disabled=pending;};
  function refresh(){
    if(pending)return;
    if(supplier){resetList('services');resetList('providers');loadList('services');loadList('providers');if(available('catalog'))loadCatalog();else{inspectionControls();loadInspection();}}
    else {resetList(state.tab);loadList(state.tab);}
  }
  function onClick(e){
    const b=e.target.closest('button');if(!b||b.disabled||pending)return;
    if(b.id==='adminRefresh'){refresh();return;}
    if(b.dataset.tab&&b.dataset.tab!==state.tab){
      clearTimeout(queryTimer);
      lists[state.tab].abort?.abort();state.tab=b.dataset.tab;state.query='';state.level='';if(state.tab==='users'){state.userId='';state.userLabel='';}logLayout();refresh();return;
    }
    if(b.dataset.userLogs!==undefined){clearTimeout(queryTimer);const r=lists.users.rows[Number(b.dataset.userLogs)];if(!r||typeof r.id!=='string')return;state.tab='logs';state.userId=r.id;state.userLabel=r.name;state.query='';logLayout();refresh();return;}
    if(b.id==='clearUser'){state.userId='';state.userLabel='';logLayout();refresh();return;}
    if(b.dataset.switch!==undefined){mutate('services',Number(b.dataset.switch));return;}
    if(b.dataset.userAction!==undefined){mutate('users',Number(b.dataset.userAction));return;}
    const kind=b.dataset.prev||b.dataset.next;
    if(kind&&lists[kind]){const l=lists[kind];if(b.dataset.next&&l.nextCursor){l.cursors=l.cursors.slice(0,l.index+1);l.cursors.push(l.nextCursor);l.index++;}else if(b.dataset.prev&&l.index>0)l.index--;else return;loadList(kind);}
  }
  function onChange(e){
    const {id,value}=e.target;
    if(id.startsWith('candidate-')){const b=root.querySelector('[data-switch="'+id.slice(10)+'"]');if(b)b.disabled=!value||pending;return;}
    if(id==='inspectionItem'){state.item=value;inspectionControls();loadInspection();}
    else if(id==='inspectionType'){state.metric=value;loadInspection();}
    else if(id==='inspectionRange'){state.range=value;loadInspection();}
    else if(id==='chartType'){state.chart=value;renderChart();}
    else if(id==='logLevel'){state.level=value;refresh();}
    else if(id==='logRange'){state.logRange=value;refresh();}
  }
  function onInput(e){if(e.target.id==='logSearch'){state.query=e.target.value.slice(0,160);clearTimeout(queryTimer);queryTimer=setTimeout(refresh,250);}}
  shell();if(supplier)supplierLayout();else logLayout();
  root.addEventListener('click',onClick);root.addEventListener('change',onChange);root.addEventListener('input',onInput);
  refresh();
  let lastChartWidth=0;
  const observer=supplier&&typeof ResizeObserver==='function'?new ResizeObserver(entries=>{const width=entries[0]?.contentRect.width;if(width&&width!==lastChartWidth){lastChartWidth=width;renderChart();}}):null;
  if(observer)observer.observe(root.querySelector('#metricChart'));
  const timer=supplier&&available('summary')?setInterval(()=>{if(!document.hidden)loadSummary();},15000):null;
  return {refresh,dispose(){if(timer)clearInterval(timer);observer?.disconnect();summaryAbort?.abort();disposed=true;clearTimeout(queryTimer);sourceAbort?.abort();inspectionAbort?.abort();Object.values(lists).forEach(l=>l.abort?.abort());root.removeEventListener('click',onClick);root.removeEventListener('change',onChange);root.removeEventListener('input',onInput);}};
}
