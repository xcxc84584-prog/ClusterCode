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

// Account-scoped usage comes from the existing storage adapter and optional
// supplied token records. Missing data is never reported as a zero balance.
// Snapshot: {identityId, cloudStorage?:{usedBytes,totalBytes}, remainingTokens?,
// tokenRecords?:[{time: ISO string,model,input,output,cached}]}.
export function createAccountDataUI({t,locale,identity,authState,readData=()=>null,loadData,setLru,readSyncStatus=()=>null,storageModel=()=>null,onStorageChanged=()=>{}}){
  const host=$('#accountDataPage'),toolbar=$('#toolbarHost'),shell=$('.shell');
  let visible=false,active='permission',start='',end='',billOpen=false,cleanupOpen=false,backupOpen=false,principal=null,snapshot=null;
  let backupBusy=false,backupError=null,forceNotice='',backupDialog=null;
  let previousFocus=null,rows=null,remote=null,request=null,attempted=null,lruJob=null,lruFailed=false;
  function resetRemote(){request?.controller.abort();request=null;lruJob?.controller.abort();lruJob=null;lruFailed=false;remote=null;attempted=null;}
  function loadUsage(id){
    if(!loadData||!id||!['user','member'].includes(identity()?.type)||!['usage','permission'].includes(active)||!visible||attempted===id||request?.id===id||lruJob)return;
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
      '<div id="account-permission" class="account-permission"><section class="account-card" aria-label="'+esc(t('accountName'))+'"><h2>'+esc(t('accountName'))+'</h2><div id="account-identity"></div></section>'+
      '<section id="account-cleanup-card" class="account-card" hidden><details id="account-cleanup"><summary><h2>'+esc(t('accountCleanup'))+'</h2>'+icon('down')+'</summary><div class="account-cleanup-body"><div class="row account-lru" id="account-lru-row" hidden>'+icon('cloud')+'<label class="grow" for="account-lru">'+esc(t('accountCleanupCloud'))+'</label><input id="account-lru" type="checkbox" role="switch" aria-label="'+esc(t('accountLru'))+'"></div><div class="small account-cleanup-notice" id="account-lru-notice" role="status"></div></div></details></section>'+
      '<section id="account-backup-card" class="account-card" hidden><details id="account-backup"><summary><h2>'+esc(t('accountBackup'))+'</h2>'+icon('down')+'</summary><div class="account-cleanup-body">'+
      '<div class="row account-lru">'+icon('cloud')+'<label class="grow" for="account-cloud-sync">'+esc(t('accountSync'))+'</label><input id="account-cloud-sync" type="checkbox" role="switch"></div>'+
      '<div class="row account-lru">'+icon('upload')+'<span class="grow">'+esc(t('accountForceSync'))+'</span>'+UI.iconButton('arrow-right',t('accountForceSync'),{id:'account-force',extra:'data-account-action="force" '})+'</div><div id="account-force-status" class="small" role="status"></div>'+
      '<div class="row account-lru account-backup-folder">'+icon('folder')+'<div class="grow ellipsis"><span>'+esc(t('accountFolder'))+'</span><div id="account-folder-name" class="small ellipsis"></div></div>'+
      UI.iconButton('folder-plus',t('accountFolderMount'),{id:'account-folder-button',extra:'data-account-action="folder" '})+'</div><div id="account-folder-status" role="status" class="small account-cleanup-notice"></div></div></details></section></div>'+
      '<div id="account-usage" class="account-usage" hidden><section class="account-card"><div class="account-storage-heading"><h2 class="ellipsis" title="'+esc(t('accountCloud'))+'">'+esc(t('accountCloud'))+'</h2><div id="account-sync" class="account-sync" hidden role="status"></div></div><div id="account-storage"></div><p id="account-sync-notice" class="small account-sync-notice" hidden></p></section><section class="account-card"><h2>'+esc(t('accountTokens'))+'</h2><div id="account-tokens"></div></section></div>'+
      '<section id="account-billing" class="account-card" hidden><details id="account-bill"><summary><h2>'+esc(t('accountTokenBill'))+'</h2>'+icon('down')+'</summary><div class="account-bill-body">'+
      '<div class="account-metrics">'+metrics.map((key,i)=>'<div class="account-metric"><span class="small">'+esc(t(key))+'</span><strong id="account-metric-'+i+'">—</strong></div>').join('')+'</div>'+
      '<div class="account-date-row"><label>'+esc(t('accountStart'))+'<input id="account-start" type="date" value="'+esc(start)+'"></label><label>'+esc(t('accountEnd'))+'<input id="account-end" type="date" value="'+esc(end)+'"></label></div>'+
      '<div class="row account-date-meta"><span class="small grow">'+esc(t('accountLocalDates'))+'</span><button type="button" class="choice" data-account-action="reset">'+esc(t('accountAllDates'))+'</button></div>'+
      '<div id="account-record-status" class="small" role="status"></div>'+
      '<div class="row account-download"><strong class="grow">'+esc(t('accountHistory'))+'</strong>'+UI.iconButton('download',t('downloadMessage'),{id:'account-download',extra:'data-account-action="download" disabled'})+'</div></div></details></section></div></div>';
    host.setAttribute('aria-label',label);
    el('account-bill').open=billOpen;el('account-cleanup').open=cleanupOpen;el('account-backup').open=backupOpen;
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
      billOpen=false;cleanupOpen=false;backupOpen=false;backupError=null;forceNotice='';el('account-bill').open=false;el('account-cleanup').open=false;el('account-backup').open=false;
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
    const eligible=Boolean(setLru&&['user','member'].includes(current?.type));
    el('account-cleanup-card').hidden=!eligible;
    const lruAvailable=eligible&&remote?.identityId===id&&typeof cloud?.lruEnabled==='boolean';
    el('account-lru-row').hidden=!lruAvailable;
    const lru=el('account-lru');lru.disabled=!lruAvailable||Boolean(lruJob)||request?.id===id;
    if(lruAvailable)lru.checked=cloud.lruEnabled;
    const overLimit=count(cloud?.usedBytes)&&count(cloud?.totalBytes)&&cloud.totalBytes>0&&cloud.usedBytes>=cloud.totalBytes;
    el('account-lru-notice').textContent=lruJob||request?.id===id?t('loading'):lruFailed?t('accountLruFailed'):lruAvailable?(overLimit&&!cloud.lruEnabled?t('syncPausedQuota'):t('accountLruNotice')):t('accountNoData');
    paintBackup();
    paintSync();

    const tokens=el('account-tokens');
    tokens.className=count(snapshot?.remainingTokens)?'account-number':'small';
    tokens.textContent=count(snapshot?.remainingTokens)?number(snapshot.remainingTokens):t('accountNoData');
    updateBills();
  }
  function backupMessage(code,force=false){
    const key=({FOLDER_PERMISSION_DENIED:'accountFolderDenied',FOLDER_PICKER_BLOCKED:'accountFolderBlocked',FOLDER_UNSUPPORTED:'accountFolderUnsupported',FOLDER_HANDLE_UNSUPPORTED:'accountFolderHandleUnsupported',FORCE_NO_LOCAL_DATA:'accountForceNoLocal',FORCE_FILE_LIMIT:'accountForceLimit',FORCE_UNLOADED_BRANCHES:'accountForceUnloadedBranches',FORCE_SYNC_CONTRACT_UNAVAILABLE:'accountForceUnavailable'})[code];
    return key?t(key):typeof code==='string'&&/^[A-Z][A-Z0-9_]{1,64}$/.test(code)?t(force?'accountForceUnavailable':'accountFolderError')+' · '+code:t(force?'accountForceUnavailable':'accountFolderError');
  }
  function paintBackup(){
    if(!visible)return;
    const model=storageModel(),eligible=['user','member'].includes(identity()?.type);
    el('account-backup-card').hidden=!eligible;
    const toggle=el('account-cloud-sync'),folder=model?.folderStatus?.()??{};
    toggle.disabled=!model||backupBusy;toggle.checked=model?.cloudEnabled?.()===true;
    el('account-force').disabled=!model||backupBusy;el('account-force-status').textContent=forceNotice;
    const button=el('account-folder-button');
    const action=folder.state==='mounted'?'accountFolderDetach':folder.state==='permission'?'accountFolderRestore':'accountFolderMount';
    button.innerHTML=icon(folder.state==='mounted'?'unplug':folder.state==='permission'?'sync':'folder-plus');
    button.title=t(action);button.setAttribute('aria-label',t(action));
    button.disabled=backupBusy||!model||!folder.supported&&!folder.name;
    el('account-folder-name').textContent=folder.name??t('accountFolderNone');
    el('account-folder-name').title=folder.name??'';
    el('account-folder-status').textContent=backupError??(folder.code?backupMessage(folder.code):!folder.supported&&!folder.name?t('accountFolderUnsupported'):folder.state==='mounted'?t('accountFolderMounted'):folder.state==='permission'?t('accountFolderPermission'):folder.state==='error'?t('accountFolderError'):'');
  }
  function dialog(title,description,action,confirm,details=''){
    if(backupDialog)return;
    const model=storageModel(),id=identity()?.id;
    if(!model||!id)return;
    const d=document.createElement('dialog');backupDialog=d;d.className='account-backup-dialog';
    d.innerHTML='<div class="row"><strong class="grow">'+esc(t(title))+'</strong>'+UI.iconButton('close',t('close'),{extra:'data-backup-close'})+'</div><p>'+esc(t(description))+'</p>'+(details?'<p>'+esc(details)+'</p>':'')+
      '<div class="row"><span class="grow"></span>'+UI.iconButton('check',t(action),{extra:'data-backup-confirm'})+'</div>';
    const close=()=>d.close();
    d.addEventListener('close',()=>{if(backupDialog===d)backupDialog=null;d.remove();},{once:true});
    d.querySelector('[data-backup-close]').onclick=close;
    d.querySelector('[data-backup-confirm]').onclick=()=>{
      if(storageModel()!==model||identity()?.id!==id){close();return;}
      // Start permission/picker directly inside the gesture, before any await.
      runBackup(confirm,model,close,title!=='accountForceSync',title==='accountForceSync');
    };
    document.body.append(d);d.showModal();
  }
  function runBackup(work,model=storageModel(),done=()=>{},notify=true,force=false){
    if(!model||backupBusy)return;
    backupBusy=true;backupError=null;paintBackup();
    let pending;
    try{pending=work(model);}catch(e){pending=Promise.reject(e);}
    Promise.resolve(pending).then(()=>{if(notify&&storageModel()===model)onStorageChanged(model);}).catch(e=>{
      if(storageModel()===model&&e.name!=='AbortError'){
        if(force)forceNotice=backupMessage(e.code,true);
        else backupError=backupMessage(e.code??e.name);
      }
    }).finally(()=>{backupBusy=false;done();paintBackup();});
  }
  function folderPermissionLost(){dialog('accountFolderRestore','accountFolderNotice','accountFolderRestore',m=>m.restoreFolderPermission());}
  function forcePreview(){
    const model=storageModel();
    forceNotice=t('accountForceReview');
    runBackup(async m=>{
      const plan=await m.previewForceSync();
      if(storageModel()!==m)return;
      const stats=t('accountForceStats').replace('{same}',plan.same).replace('{changed}',plan.changed)
        .replace('{upload}',plan.upload).replace('{unloaded}',plan.unloaded);
      forceNotice=stats;
      if(!plan.canCommit){forceNotice=backupMessage(plan.code,true)+' · '+stats;return;}
      dialog('accountForceSync','accountForceWarning','accountForceSync',async current=>{
        const result=await current.confirmForceSync(plan,{onProgress:({done,total})=>{
          if(storageModel()===current){forceNotice=t('accountForceSync')+' · '+done+'/'+total;paintBackup();}
        }});
        if(storageModel()!==current)return;
        forceNotice=(result.jobId?t('accountForceCleaning'):t('accountSyncComplete'))+' · '+stats+(result.localPending?' · '+t('accountSyncQueued'):'');
        onStorageChanged(current);
      },stats+' · '+t('accountForceBranches').replace('{n}',plan.branches));
    },model,()=>{},false,true);
  }
  function paintSync(){
    if(!visible)return;
    const host=el('account-sync'),notice=el('account-sync-notice');
    const current=identity(),status=['user','member'].includes(current?.type)?readSyncStatus():null;
    const warning=status?.state==='paused'||status?.state==='partial';
    const measured=status&&count(status.done)&&count(status.total)&&status.total>0&&status.state!=='queued'&&!warning;
    const ratio=measured?Math.min(1,status.done/status.total):null;
    const show=Boolean(status&&(status.state!=='idle'||measured));
    const label=status?.state==='paused'
      ?status.code==='QUOTA_EXCEEDED'?t('syncPausedQuota'):status.code==='REVISION_CONFLICT'?t('syncConflictNotice'):t('accountSyncPaused')+(status.code?' · '+status.code:'')
      :status?.state==='partial'?t('accountSyncPartial').replace('{n}',number(status.count??0)):status?.state==='idle'?t('accountSyncComplete'):status?.state==='queued'?t('accountSyncQueued'):t('accountSync');
    host.hidden=!show;
    notice.hidden=!warning;
    notice.textContent=notice.hidden?'':label;
    if(!show){host.replaceChildren();return;}
    const value=ratio===null?'—':new Intl.NumberFormat(locale(),{style:'percent',maximumFractionDigits:0}).format(ratio);
    const detail=measured?label+' · '+number(status.done)+'/'+number(status.total):label;
    host.setAttribute('title',detail);
    host.innerHTML=icon('sync')+(warning?'':('<progress class="account-sync-track" max="100"'+(ratio===null?'':' value="'+ratio*100+'"')+' aria-label="'+esc(t('accountSync'))+'" aria-valuetext="'+esc(detail)+'"></progress>'))+'<span class="account-sync-value">'+esc(warning?'!':value)+'</span>';
    host.setAttribute('aria-label',detail);
  }
  function syncChanged({usageChanged=false}={}){
    if(!visible)return;
    paintSync();
    if(usageChanged){
      attempted=null;
      if(!request)loadUsage(identity()?.id);
    }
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
      previousFocus=document.activeElement;active='permission';start=end='';principal=null;billOpen=false;cleanupOpen=false;backupOpen=false;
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
    else if(action==='force')forcePreview();
    else if(action==='folder'){
      const model=storageModel(),folder=model?.folderStatus?.();
      if(folder?.state==='permission')folderPermissionLost();
      else if(folder?.state==='mounted')runBackup(m=>m.unmountFolder(),model);
      else runBackup(m=>m.mountFolder(),model);
    }
    else if(action==='download' &&rows?.length)downloadLocal(new Blob([tokenCsv(rows)],{type:'text/csv;charset=utf-8'}),'ClusterCode-Token-'+(start||'all')+'_'+(end||'all')+'.csv');
  });
  host.addEventListener('change',e=>{
    if(e.target.id==='account-cloud-sync'){
      const enabled=e.target.checked;
      runBackup(m=>m.setCloudEnabled(enabled));return;
    }
    if(e.target.id==='account-lru'){
      const id=identity()?.id;if(!setLru||!id||remote?.identityId!==id||lruJob||request?.id===id)return;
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
  return {open,back,syncRoute,refresh,syncChanged,folderPermissionLost,closeStorageDialog:()=>backupDialog?.close(),isOpen:()=>visible,localize(){if(visible){billOpen=el('account-bill').open;cleanupOpen=el('account-cleanup').open;backupOpen=el('account-backup').open;markup();refresh();}}};
}
