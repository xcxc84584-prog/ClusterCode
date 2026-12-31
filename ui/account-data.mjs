import {$,esc,icon,UI} from './components.mjs';
import {downloadLocal} from './message-ui.mjs';

const tabs=[['permission','visitor','accountPermission'],['usage','usage','accountUsage'],['billing','receipt','accountBilling']];
const metrics=['accountInput','accountOutput','accountCache','accountCacheRate'];
const roleKey={visitor:'accountVisitor',user:'accountUser',member:'accountMember',blacklist:'accountBlocked'};
const count=n=>Number.isSafeInteger(n)&&n>=0;
const dateKey=time=>{
  const d=new Date(time);
  if(!Number.isFinite(d.getTime()))return '';
  return [String(d.getFullYear()).padStart(4,'0'),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');
};

// Presentational operations on already-supplied records, never a metering source.
// Input includes cached tokens; date boundaries follow the device calendar.
export function selectTokenRecords(records,start='',end=''){
  if(!Array.isArray(records)||start&&end&&start>end||records.some(r=>typeof r?.time!=='string'||!dateKey(r.time)||typeof r.model!=='string'||!count(r.input)||!count(r.output)||!count(r.cached)||r.cached>r.input))return null;
  return records.filter(r=>{
    const day=dateKey(r.time);
    return day&&(!start||day>=start)&&(!end||day<=end);
  });
}
export function tokenTotals(rows){
  if(!rows)return null;
  const totals=rows.reduce((a,r)=>[a[0]+r.input,a[1]+r.output,a[2]+r.cached],[0,0,0]);
  return [...totals,totals[0]?totals[2]/totals[0]:null];
}
// Protect spreadsheet consumers from interpreting model names as formulas.
const csvField=value=>{
  const text=String(value);
  return '"'+(/^[\s]*[=+\-@]|^[\t\r\n]/.test(text)?"'"+text:text).replaceAll('"','""')+'"';
};
export function tokenCsv(rows){
  return '\ufeff'+[['time','model','input_tokens','output_tokens','cached_tokens'],...rows.map(r=>[r.time,r.model,r.input,r.output,r.cached])].map(r=>r.map(csvField).join(',')).join('\r\n');
}

// A UI-only injection point for a future account-scoped read model. Production
// currently supplies no snapshot; missing data is never reported as a zero balance.
// Snapshot: {identityId, cloudStorage?:{usedBytes,totalBytes}, remainingTokens?,
// tokenRecords?:[{time: ISO string,model,input,output,cached}]}.
export function createAccountDataUI({t,locale,identity,authState,readData=()=>null,loadData,setLru}){
  const host=$('#accountDataPage'),toolbar=$('#toolbarHost'),shell=$('.shell');
  let visible=false,active='permission',start='',end='',billOpen=false,principal=null,snapshot=null;
  let previousFocus=null,rows=null,remote=null,request=null,attempted=null,lruJob=null,lruFailed=false;
  function resetRemote(){request?.controller.abort();request=null;lruJob?.controller.abort();lruJob=null;lruFailed=false;remote=null;attempted=null;}
  function loadUsage(id){
    if(!loadData||!id||active!=='usage'||!visible||attempted===id||request?.id===id)return;
    const controller=new AbortController(),job={id,controller};request=job;attempted=id;
    Promise.resolve().then(()=>loadData({identityId:id,signal:controller.signal})).then(value=>{if(request===job&&visible&&identity()?.id===id&&value?.identityId===id)remote=value;}).catch(()=>{}).finally(()=>{if(request===job){request=null;if(visible)refresh();}});
  }
  const el=id=>host.querySelector('#'+id);
  const number=n=>new Intl.NumberFormat(locale()).format(n);
  const percent=n=>new Intl.NumberFormat(locale(),{style:'percent',maximumFractionDigits:2}).format(n);
  const bytes=n=>{
    const units=['B','KB','MB','GB','TB','PB'];
    const i=n>0?Math.min(units.length-1,Math.floor(Math.log10(n)/3)):0;
    return new Intl.NumberFormat(locale(),{maximumFractionDigits:2}).format(n/1000**i)+' '+units[i];
  };
  function markup(){
    const label=t('accountData');
    host.innerHTML='<header class="account-data-header">'+UI.iconButton('back',t('toolBack'),{cls:'iconbtn account-data-back',extra:'data-account-action="back"'})+
      '<h1 class="ellipsis" title="'+esc(label)+'">'+esc(label)+'</h1><nav class="switch account-tabs" aria-label="'+esc(label)+'">'+tabs.map(([id,glyph,key])=>'<button type="button" data-account-tab="'+id+'" title="'+esc(t(key))+'" aria-label="'+esc(t(key))+'" aria-pressed="'+(active===id)+'" class="'+(active===id?'active':'')+'">'+icon(glyph)+'<span class="ellipsis">'+esc(t(key))+'</span></button>').join('')+'</nav></header>'+
      '<div class="account-data-scroll"><div class="account-data-content">'+
      '<section id="account-permission" class="account-card" aria-label="'+esc(t('accountName'))+'"><h2>'+esc(t('accountName'))+'</h2><div id="account-identity"></div></section>'+
      '<div id="account-usage" class="account-usage" hidden><section class="account-card"><h2>'+esc(t('accountCloud'))+'</h2><div id="account-storage"></div></section><section class="account-card"><h2>'+esc(t('accountTokens'))+'</h2><div id="account-tokens"></div></section></div>'+
      '<section id="account-billing" class="account-card" hidden><details id="account-bill"><summary><h2>'+esc(t('accountTokenBill'))+'</h2>'+icon('down')+'</summary><div class="account-bill-body">'+
      '<div class="account-metrics">'+metrics.map((key,i)=>'<div class="account-metric"><span class="small">'+esc(t(key))+'</span><strong id="account-metric-'+i+'">—</strong></div>').join('')+'</div>'+
      '<div class="account-date-row"><label>'+esc(t('accountStart'))+'<input id="account-start" type="date" value="'+esc(start)+'"></label><label>'+esc(t('accountEnd'))+'<input id="account-end" type="date" value="'+esc(end)+'"></label></div>'+
      '<div class="row account-date-meta"><span class="small grow">'+esc(t('accountLocalDates'))+'</span><button type="button" class="choice" data-account-action="reset">'+esc(t('accountAllDates'))+'</button></div>'+
      '<div id="account-record-status" class="small" role="status"></div>'+
      '<div class="row account-download"><strong class="grow">'+esc(t('accountHistory'))+'</strong>'+UI.iconButton('download',t('downloadMessage'),{id:'account-download',extra:'data-account-action="download" disabled'})+'</div></div></details></section></div></div>';
    host.setAttribute('aria-label',label);
    el('account-bill').open=billOpen;
    selectTab(active,false);
  }
  function selectTab(id,reset=true){
    if(!tabs.some(([key])=>key===id))return;
    if(reset&&active!==id){billOpen=false;el('account-bill').open=false;}
    active=id;
    for(const [key] of tabs)el('account-'+key).hidden=key!==id;
    for(const b of host.querySelectorAll('[data-account-tab]')){
      const on=b.dataset.accountTab===id;b.classList.toggle('active',on);b.setAttribute('aria-pressed',String(on));
    }
    if(reset)host.querySelector('.account-data-scroll').scrollTop=0;
  }
  function refresh(){
    if(!visible)return;
    const current=identity(),id=current?.id??null;
    if(authState().phase!=='checking'&&principal!==id){
      resetRemote();principal=id;start=end='';el('account-start').value=el('account-end').value='';
      billOpen=false;el('account-bill').open=false;
    }
    try{snapshot=current&&current.type!=='blacklist'?readData(id):null;}catch{snapshot=null;}
    if(snapshot?.identityId!==id)snapshot=null;
    if(remote?.identityId===id)snapshot={...snapshot,...remote};
    if(current?.type==='user'||current?.type==='member')loadUsage(id);
    const role=current?t(roleKey[current.type]??'accountUnverified'):t('accountUnverified');
    const name=current?.name||role;
    const detail=[current?.id,current?.memberName].filter(Boolean).join(' · ');
    el('account-identity').innerHTML='<div class="row">'+icon('visitor')+'<div class="grow"><strong class="ellipsis account-text" title="'+esc(name)+'">'+esc(name)+'</strong>'+(detail?'<span class="small ellipsis account-text" title="'+esc(detail)+'">'+esc(detail)+'</span>':'')+'</div><span class="badge account-role" title="'+esc(role)+'">'+esc(role)+'</span></div>';
    const cloud=snapshot?.cloudStorage;
    const storage=el('account-storage');storage.removeAttribute('aria-busy');
    if(['user','member'].includes(current?.type)&&count(cloud?.usedBytes)&&count(cloud?.totalBytes)&&cloud.totalBytes>0){
      const ratio=cloud.usedBytes/cloud.totalBytes;
      const used=t('accountStorageUsed').replace('{used}',bytes(cloud.usedBytes)).replace('{total}',bytes(cloud.totalBytes));
      storage.innerHTML='<progress class="account-storage-track" max="100" value="'+Math.min(100,ratio*100)+'" aria-label="'+esc(t('accountCloud'))+'" aria-valuetext="'+esc(used)+'"></progress><div class="row account-storage-label small"><span>'+esc(percent(ratio))+'</span><span>'+esc(used)+'</span></div>';
    }else if(request?.id===id){storage.textContent=t('loading');storage.setAttribute('aria-busy','true');}else{storage.textContent=current&&(current.type==='visitor'||current.type==='blacklist'||cloud?.totalBytes===0)?t('accountNotOpen'):t('accountNoData');storage.removeAttribute('aria-busy');}
    if(setLru&&remote?.identityId===id&&typeof cloud?.lruEnabled==='boolean'){
      const overLimit=count(cloud?.usedBytes)&&count(cloud?.totalBytes)&&cloud.totalBytes>0&&cloud.usedBytes>=cloud.totalBytes;
      const notice=lruJob?t('loading'):lruFailed?t('accountLruFailed'):(overLimit&&!cloud.lruEnabled?t('syncPausedQuota'):t('accountLruNotice'));
      storage.insertAdjacentHTML('beforeend','<div class="row account-lru"><label class="grow" for="account-lru">'+esc(t('accountLru'))+'</label><input id="account-lru" type="checkbox" '+(cloud.lruEnabled?'checked ':'')+(lruJob?'disabled ':'')+'></div><div class="small" role="status">'+esc(notice)+'</div>');
    }
    const tokens=el('account-tokens');
    tokens.className=count(snapshot?.remainingTokens)?'account-number':'small';
    tokens.textContent=count(snapshot?.remainingTokens)?number(snapshot.remainingTokens):t('accountNoData');
    updateBills();
  }
  function updateBills(){
    const invalid=!!(start&&end&&start>end);
    rows=selectTokenRecords(snapshot?.tokenRecords,start,end);
    const total=tokenTotals(rows);
    metrics.forEach((_,i)=>el('account-metric-'+i).textContent=total?.[i]!=null?(i===3?percent(total[i]):number(total[i])):'—');
    el('account-record-status').textContent=invalid?t('accountBadDates'):rows?t('accountRecordCount').replace('{n}',number(rows.length)):t('accountNoData');
    el('account-start').setAttribute('aria-invalid',String(invalid));
    el('account-end').setAttribute('aria-invalid',String(invalid));
    el('account-download').disabled=!rows?.length;
  }
  function syncRoute(){
    if(!window.location)return;
    const next=window.location.hash==='#account-data';
    if(next===visible)return;
    visible=next;
    document.body.classList.toggle('account-data-open',visible);
    toolbar.inert=shell.inert=visible;host.hidden=!visible;
    if(visible){
      previousFocus=document.activeElement;active='permission';start=end='';principal=null;billOpen=false;
      markup();refresh();host.querySelector('.account-data-back').focus({preventScroll:true});
    }else{
      resetRemote();snapshot=null;rows=null;principal=null;host.replaceChildren();
      if(previousFocus?.isConnected&&!previousFocus.closest('[inert]'))previousFocus.focus({preventScroll:true});
      else $('#settings').focus({preventScroll:true});
    }
  }
  function open(){
    if(visible)return;
    window.history.pushState({ccAccountData:true},'', '#account-data');syncRoute();
  }
  function back(){
    if(!visible)return;
    if(window.history.state?.ccAccountData)window.history.back();
    else{window.history.replaceState(window.history.state,'',window.location.pathname+window.location.search);syncRoute();}
  }
  host.addEventListener('click',e=>{
    const tab=e.target.closest('[data-account-tab]');
    if(tab){selectTab(tab.dataset.accountTab);refresh();return;}
    const action=e.target.closest('[data-account-action]')?.dataset.accountAction;
    if(action==='back')back();
    else if(action==='reset'){start=end='';el('account-start').value=el('account-end').value='';updateBills();}
    else if(action==='download'&&rows?.length)downloadLocal(new Blob([tokenCsv(rows)],{type:'text/csv;charset=utf-8'}),'ClusterCode-Token-'+(start||'all')+'_'+(end||'all')+'.csv');
  });
  host.addEventListener('change',e=>{
    if(e.target.id==='account-lru'){
      const id=identity()?.id;if(!setLru||!id||remote?.identityId!==id||lruJob)return;
      const enabled=e.target.checked,controller=new AbortController(),job={controller};lruJob=job;lruFailed=false;refresh();
      Promise.resolve().then(()=>setLru(id,enabled,controller.signal)).then(value=>{
        if(value?.enabled!==enabled)throw Error('Invalid LRU response');
        if(lruJob===job&&identity()?.id===id)remote={...remote,cloudStorage:{...remote.cloudStorage,lruEnabled:enabled}};
      }).catch(()=>{if(lruJob===job)lruFailed=true;}).finally(()=>{if(lruJob===job){lruJob=null;refresh();}});return;
    }
    if(!['account-start','account-end'].includes(e.target.id))return;
    start=el('account-start').value;end=el('account-end').value;updateBills();
  });
  window.addEventListener('popstate',syncRoute);
  window.addEventListener('hashchange',syncRoute);
  return {open,back,syncRoute,refresh,isOpen:()=>visible,localize(){if(visible){billOpen=el('account-bill').open;markup();refresh();}}};
}
