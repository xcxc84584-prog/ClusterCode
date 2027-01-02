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

// Independent ratios share the same 0–100 scale; never sum unlike capacities.
export function storageUsageRatio(used,limit){
  return Number.isFinite(used)&&used>=0&&Number.isFinite(limit)&&limit>0?used/limit:null;
}
export function storageUsageSegments(local,browser){
  const clamp=ratio=>ratio===null?0:Math.min(100,Math.max(0,ratio*100));
  const a=clamp(local),b=clamp(browser),min=Math.min(a,b),max=Math.max(a,b);
  if(a===b)return max?[{kind:'both',width:max}]:[];
  return [{kind:a<b?'local':'browser',width:min},{kind:a<b?'browser':'local',width:max-min}].filter(s=>s.width>0);
}

// A UI-only injection point for a future account-scoped read model. Production
// currently supplies no snapshot; missing data is never reported as a zero balance.
// Snapshot: {identityId, cloudStorage?:{usedBytes,totalBytes}, remainingTokens?,
// tokenRecords?:[{time: ISO string,model,input,output,cached}]}.
export function createAccountDataUI({t,locale,identity,authState,readData=()=>null,readLocal=()=>null,progress=null,onRecoveryBusy=()=>{},onRestored=async()=>{}}){
  const host=$('#accountDataPage'),toolbar=$('#toolbarHost'),shell=$('.shell');
  let visible=false,active='permission',start='',end='',billOpen=false,principal=null,snapshot=null;
  let previousFocus=null,rows=null,storageOpen=false,mountBusy=null,usageEpoch=0,usageModel=null,recoveryDialog=null,catalogResult=null,recoveryProgress=null,usageDetailsOpen=false,capacityBusy=null;
  let actionsOpen=false,pendingAction=null,actionModel=null,actionBinding=null;
  const storageActions=[['verify','shield','storageVerify'],['sync','folder-sync','storageSync'],['move','folder-transfer','storageMove']];
  const el=id=>host.querySelector('#'+id);
  const number=n=>new Intl.NumberFormat(locale()).format(n);
  const percent=n=>new Intl.NumberFormat(locale(),{style:'percent',maximumFractionDigits:2}).format(n);
  const byteParts=n=>{
    const units=['B','KB','MB','GB','TB','PB'];
    const i=n>0?Math.min(units.length-1,Math.floor(Math.log10(n)/3)):0;
    return [new Intl.NumberFormat(locale(),{maximumFractionDigits:2}).format(n/1000**i),units[i]];
  };
  const bytes=n=>Number.isFinite(n)&&n>=0?byteParts(n).join(' '):'—';
  function markup(){
    const label=t('accountData');
    host.innerHTML='<header class="account-data-header">'+UI.iconButton('back',t('toolBack'),{cls:'iconbtn account-data-back',extra:'data-account-action="back"'})+
      '<h1 class="ellipsis" title="'+esc(label)+'">'+esc(label)+'</h1><nav class="switch account-tabs" aria-label="'+esc(label)+'">'+tabs.map(([id,glyph,key])=>'<button type="button" data-account-tab="'+id+'" title="'+esc(t(key))+'" aria-label="'+esc(t(key))+'" aria-pressed="'+(active===id)+'" class="'+(active===id?'active':'')+'">'+icon(glyph)+'<span class="ellipsis">'+esc(t(key))+'</span></button>').join('')+'</nav></header>'+
      '<div class="account-data-scroll"><div class="account-data-content">'+
      '<div id="account-permission" class="account-permission"><section class="account-card" aria-label="'+esc(t('accountName'))+'"><h2>'+esc(t('accountName'))+'</h2><div id="account-identity"></div></section>'+
      '<section class="account-card"><details id="account-local-folder"><summary><h2>'+esc(t('storageBackup'))+'</h2>'+icon('down')+'</summary><div class="account-folder-body"><div class="row account-folder-line"><div class="account-folder-base">'+icon('folder')+'<div class="grow account-folder-text"><strong>'+esc(t('localDeviceStorage'))+'</strong><span id="account-folder-status" class="small ellipsis" role="status"></span></div>'+UI.iconButton('folder-open',t('mountFolder'),{id:'account-folder-button',extra:'data-account-action="mount"'})+'</div><div class="account-folder-strip" inert aria-hidden="true">'+storageActions.map(([op,glyph,key])=>'<button type="button" class="choice" data-storage-op="'+op+'" title="'+esc(t(key))+'" aria-label="'+esc(t(key))+'" aria-pressed="false">'+icon(glyph)+'<span class="ellipsis">'+esc(t(key))+'</span></button>').join('')+'</div>'+UI.iconButton('more',t('storageActions'),{id:'account-folder-toggle',extra:'data-account-action="storage-actions" aria-expanded="false"'})+'</div><div id="account-folder-notice" class="account-folder-notice"><div class="account-folder-notice-inner"><div id="account-folder-feedback" class="small account-folder-feedback" aria-live="polite"></div><div class="row account-folder-maintenance" hidden>'+UI.iconButton('folder-minus',t('unmountFolder'),{id:'account-unmount-button',extra:'data-account-action="unmount"'})+UI.iconButton('past',t('adoptBackupFolder'),{id:'account-catalog-button',extra:'data-account-action="catalog"'})+'</div></div></div><div id="account-catalog-result" class="small account-catalog-result" role="status" hidden></div></div></details></section></div>'+
      '<div id="account-usage" class="account-usage" hidden><section class="account-card account-local-card"><h2 class="account-local-heading">'+icon('storage')+esc(t('localStorageUsage'))+'</h2><div id="account-local-usage" role="status">'+esc(t('accountNoData'))+'</div></section><section class="account-card"><h2>'+esc(t('accountCloud'))+'</h2><div id="account-storage"></div></section><section class="account-card"><h2>'+esc(t('accountTokens'))+'</h2><div id="account-tokens"></div></section></div>'+
      '<section id="account-billing" class="account-card" hidden><details id="account-bill"><summary><h2>'+esc(t('accountTokenBill'))+'</h2>'+icon('down')+'</summary><div class="account-bill-body">'+
      '<div class="account-metrics">'+metrics.map((key,i)=>'<div class="account-metric"><span class="small">'+esc(t(key))+'</span><strong id="account-metric-'+i+'">—</strong></div>').join('')+'</div>'+
      '<div class="account-date-row"><label>'+esc(t('accountStart'))+'<input id="account-start" type="date" value="'+esc(start)+'"></label><label>'+esc(t('accountEnd'))+'<input id="account-end" type="date" value="'+esc(end)+'"></label></div>'+
      '<div class="row account-date-meta"><span class="small grow">'+esc(t('accountLocalDates'))+'</span><button type="button" class="choice" data-account-action="reset">'+esc(t('accountAllDates'))+'</button></div>'+
      '<div id="account-record-status" class="small" role="status"></div>'+
      '<div class="row account-download"><strong class="grow">'+esc(t('accountHistory'))+'</strong>'+UI.iconButton('download',t('downloadMessage'),{id:'account-download',extra:'data-account-action="download" disabled'})+'</div></div></details></section></div></div>';
    host.setAttribute('aria-label',label);
    el('account-bill').open=billOpen;el('account-local-folder').open=storageOpen;
    selectTab(active,false);
  }
  function selectTab(id,reset=true){
    if(!tabs.some(([key])=>key===id))return;
    if(reset&&active!==id){actionsOpen=false;pendingAction=null;refreshMount();billOpen=false;el('account-bill').open=false;}
    active=id;
    for(const [key] of tabs)el('account-'+key).hidden=key!==id;
    for(const b of host.querySelectorAll('[data-account-tab]')){
      const on=b.dataset.accountTab===id;b.classList.toggle('active',on);b.setAttribute('aria-pressed',String(on));
    }
    if(reset)host.querySelector('.account-data-scroll').scrollTop=0;
    if(id==='usage')void refreshLocalUsage();
  }
  function refresh(){
    if(!visible)return;
    const current=identity(),id=current?.id??null;
    if(authState().phase!=='checking'&&principal!==id){
      principal=id;start=end='';storageOpen=false;usageDetailsOpen=false;catalogResult=null;actionsOpen=false;pendingAction=null;el('account-local-folder').open=false;closeRecovery();++usageEpoch;el('account-local-usage').textContent=t('accountNoData');if(active==='usage')void refreshLocalUsage();el('account-start').value=el('account-end').value='';
      billOpen=false;el('account-bill').open=false;
    }
    try{snapshot=current&&current.type!=='blacklist'?readData(id):null;}catch{snapshot=null;}
    if(snapshot?.identityId!==id)snapshot=null;
    const role=current?t(roleKey[current.type]??'accountUnverified'):t('accountUnverified');
    const name=current?.name||role;
    const detail=[current?.id,current?.memberName].filter(Boolean).join(' · ');
    el('account-identity').innerHTML='<div class="row">'+icon('visitor')+'<div class="grow"><strong class="ellipsis account-text" title="'+esc(name)+'">'+esc(name)+'</strong>'+(detail?'<span class="small ellipsis account-text" title="'+esc(detail)+'">'+esc(detail)+'</span>':'')+'</div><span class="badge account-role" title="'+esc(role)+'">'+esc(role)+'</span></div>';
    const cloud=snapshot?.cloudStorage;
    const storage=el('account-storage');
    if(current?.type==='member'&&count(cloud?.usedBytes)&&count(cloud?.totalBytes)&&cloud.totalBytes>0){
      const ratio=cloud.usedBytes/cloud.totalBytes;
      const used=t('accountStorageUsed').replace('{used}',bytes(cloud.usedBytes)).replace('{total}',bytes(cloud.totalBytes));
      storage.innerHTML='<progress class="account-storage-track" max="100" value="'+Math.min(100,ratio*100)+'" aria-label="'+esc(t('accountCloud'))+'" aria-valuetext="'+esc(used)+'"></progress><div class="row account-storage-label small"><span>'+esc(percent(ratio))+'</span><span>'+esc(used)+'</span></div>';
    }else storage.textContent=current&&current.type!=='member'?t('accountNotOpen'):t('accountNoData');
    const tokens=el('account-tokens');
    tokens.className=count(snapshot?.remainingTokens)?'account-number':'small';
    tokens.textContent=count(snapshot?.remainingTokens)?number(snapshot.remainingTokens):t('accountNoData');
    updateBills();refreshMount();const model=readLocal();if(model!==usageModel){usageModel=model;++usageEpoch;el('account-local-usage').textContent=t('accountNoData');if(active==='usage')void refreshLocalUsage();}
  }
  function refreshMount(){
    if(!visible)return;const model=readLocal(),value=model?.folder.status(),status=el('account-folder-status'),button=el('account-folder-button');
    const key={unmounted:'mountUnmounted',mounted:'mountMounted',checking:'backupCatalogWorking',unsupported:'mountUnsupported','permission-required':'mountPending',unavailable:'mountUnavailable','catalog-required':'rebuildBackupCatalog'}[value?.status]??'accountNoData';
    const lost=!value?.mountId&&['MOUNT_IDENTITY_MISMATCH','MOUNT_DATA_MISSING','NotFoundError','TypeMismatchError'].includes(value?.code);const label=t(lost?'mountDamagedDetached':key)+(value?.name?' · '+value.name:'');status.textContent=label;status.title=label;
    const recover=value?.status==='permission-required',bound=!!value?.mountId,action=t(bound?'rebindFolder':'mountFolder');
    const job=model?.storageSync?.status(),running=job?.status==='running',busy=!!model&&(mountBusy===model||running);
    const binding=value?.binding??value?.mountId??null;
    if(actionModel!==model||actionBinding!==binding||recover){actionsOpen=false;pendingAction=null;actionModel=model;actionBinding=binding;}
    if(running){actionsOpen=false;pendingAction=null;}
    button.setAttribute('aria-label',action);button.title=action;
    button.disabled=busy||!value||['loading','unsupported'].includes(value.status);
    const toggle=el('account-folder-toggle'),line=host.querySelector('.account-folder-line'),strip=host.querySelector('.account-folder-strip'),base=host.querySelector('.account-folder-base');
    const opLabel=t(recover?'recoverFolder':'storageActions');toggle.title=opLabel;toggle.setAttribute('aria-label',opLabel);toggle.innerHTML=icon(recover?'reset':'more');
    toggle.disabled=busy;toggle.setAttribute('aria-expanded',String(actionsOpen));
    line.classList.toggle('expanded',actionsOpen&&bound&&!recover);strip.inert=!(actionsOpen&&bound&&!recover);strip.setAttribute('aria-hidden',String(strip.inert));base.inert=!strip.inert;
    for(const b of strip.querySelectorAll('[data-storage-op]')){const selected=pendingAction===b.dataset.storageOp;b.disabled=busy||value?.status!=='mounted';b.classList.toggle('active',selected);b.setAttribute('aria-pressed',String(selected));}
    if(value?.status!=='permission-required')closeRecovery();
    const maintenance=host.querySelector('.account-folder-maintenance'),unmount=el('account-unmount-button'),catalog=el('account-catalog-button'),result=el('account-catalog-result'),catalogLabel=t(bound?'rebuildBackupCatalog':'adoptBackupFolder');
    // Keep detach and disaster recovery reachable without adding permanent row buttons.
    maintenance.hidden=!actionsOpen||running||recover;unmount.hidden=!bound;unmount.disabled=busy||!bound;
    catalog.title=catalogLabel;catalog.setAttribute('aria-label',catalogLabel);catalog.disabled=busy||!value||['loading','checking','unsupported','permission-required','unavailable'].includes(value.status);
    if(catalogResult?.model!==model)catalogResult=null;
    result.hidden=!catalogResult;result.textContent=catalogResult?t(catalogResult.label)+(catalogResult.detail?' · '+catalogResult.detail:''):'';
    const feedback=el('account-folder-feedback'),notice=el('account-folder-notice');
    if(recoveryProgress?.model===model){
      const {phase,done,total}=recoveryProgress,label=t(phase==='restore'?'backupDataRestoring':'backupCatalogWorking');
      const measured=Number.isFinite(done)&&Number.isFinite(total)&&total>0;
      feedback.innerHTML='<div class="row account-sync-status"><span class="grow">'+esc(label)+'</span>'+(measured?'<span>'+esc(done)+' / '+esc(total)+'</span>':'')+'</div><progress class="account-sync-progress" max="'+(measured?total:100)+'" '+(measured?'value="'+done+'"':'')+' aria-label="'+esc(label)+'"></progress>';
    }else if(running){
      const label=t(storageActions.find(([op])=>op===job.op)?.[2]??'storageActions')+' · '+t(({prepare:'storagePrepare',write:'storageWrite',verify:'storageValidate',evict:'storageEvict'})[job.phase]??'storagePrepare');
      const measured=Number.isFinite(job.done)&&Number.isFinite(job.total)&&job.total>0,ratio=measured?Math.min(1,job.done/job.total):null;
      feedback.innerHTML='<div class="row account-sync-status"><span class="grow">'+esc(label)+'</span>'+(measured?'<span>'+esc(percent(ratio))+'</span>':'')+'</div><progress class="account-sync-progress" max="100" '+(measured?'value="'+ratio*100+'"':'')+' aria-label="'+esc(label)+'"></progress>';
    }else if(pendingAction)feedback.textContent=t(pendingAction==='sync'?'storageConfirmSync':'storageConfirmMove');
    else if(job?.status==='complete'&&job.op==='verify')feedback.textContent=t('backupVerifiedOnly');
    else if(job?.status==='complete')feedback.textContent=t(storageActions.find(([op])=>op===job.op)?.[2]??'storageActions')+' · '+t('storageComplete')+(Number.isFinite(job.freed)?' · '+bytes(job.freed):'')+(job.liveCode?' · '+t('storageAuditIncomplete')+' · '+job.liveCode:'');
    else if(job?.status==='partial')feedback.textContent=t('storagePartial')+' · '+t('storageMissingBlocks')+': '+(job.missing??0)+(job.liveCode?' · '+t('storagePendingWork')+': '+(job.pendingWork??0)+' · '+job.liveCode:'');
    else if(job?.status==='unbacked')feedback.textContent=t('storageUnbacked');
    else if(job?.status==='failed'){
      const hint={MOUNT_SOURCE_REQUIRED:'storageSourceRequired',MOUNT_SOURCE_DAMAGED:'storageSourceDamaged',MOUNT_BUSY:'storageMountRetry',MOUNT_PERMISSION_REQUIRED:'mountRecoverText',MOUNT_REQUIRED:'mountUnmounted',BACKUP_CATALOG_REQUIRED:'rebuildBackupCatalog'}[job.code];
      feedback.textContent=(job.sourceId&&value?.status==='mounted'?t('storageMountHealthy'):t('storageFailed'))+' · '+job.code+(hint?' · '+t(hint):'')+(job.sourceId?' · ClusterCode-'+job.sourceId:'');
    }
    else feedback.textContent='';
    notice.classList.toggle('shown',!!feedback.textContent||running||!maintenance.hidden);
  }

  function storageTrack(local,browser){
    const labels=[['local',t('localCacheLimitLabel'),local],['browser',t('localBrowserStorage'),browser]];
    const description=labels.map(([,label,ratio])=>label+': '+(ratio===null?t('accountNoData'):percent(ratio))).join(' · ');
    const segments=storageUsageSegments(local,browser);
    return '<div class="account-storage-scale"><div class="account-storage-dual" role="img" aria-label="'+esc(description)+'">'+
      segments.map(({kind,width})=>'<span class="account-storage-segment '+kind+'" style="width:'+width+'%" aria-hidden="true"></span>').join('')+'</div>'+
      '<div class="account-storage-legend">'+labels.map(([kind,label])=>'<span><i class="'+kind+'" aria-hidden="true"></i>'+esc(label)+'</span>').join('')+'</div></div>';
  }
  async function refreshLocalUsage(){
    const model=readLocal(),epoch=++usageEpoch;if(!visible||active!=='usage'||!model)return;
    const job=progress?.start?.(t('loading'));
    try{const value=await model.usage();if(!visible||active!=='usage'||epoch!==usageEpoch||model!==readLocal())return;
      const target=el('account-local-usage'),details=el('account-usage-details');if(details)usageDetailsOpen=details.open;
      const total=value.account?.blobBytes+value.account?.encodedValueBytes,parts=Number.isFinite(total)&&total>=0?byteParts(total):['—',''];
      const c=value.cache,cap=c?.capacity??null;
      const local=storageUsageRatio(c?.localBytes,cap),browser=storageUsageRatio(value.usage,value.quota);
      const ratioText=ratio=>ratio===null?'—':percent(ratio);
      const saving=capacityBusy===model||model.storageSync?.status().status==='running';
      const prior=el('account-cache-capacity'),focused=prior===document.activeElement&&!prior?.disabled;
      const draft=focused?prior.value:null;
      const setting=c?'<form class="account-cache-limit" data-cache-form><label class="small" for="account-cache-capacity">'+esc(t('localCapacitySetting'))+'</label><div class="row"><input id="account-cache-capacity" type="number" min="0.001" step="any" placeholder="'+esc(t('localCacheAuto'))+'" value="'+esc(cap===null?'':String(cap/1e6))+'"'+(saving?' disabled':'')+'>'+UI.iconButton('save',t('save'),{extra:'data-cache-save'+(saving?' disabled':'')}).replace('type="button"','type="submit"')+'</div></form>':'<div class="small">'+esc(t('accountNoData'))+'</div>';
      const rows=[[t('localPayloadUsage'),bytes(total)],
        [t('localCacheLimitLabel'),bytes(c?.localBytes)+' / '+bytes(cap)+' · '+ratioText(local)],
        [t('localOriginQuota'),bytes(value.usage)+' / '+bytes(value.quota)+' · '+ratioText(browser)],
        [t('localCacheUsed'),bytes(c?.localBytes)],[t('localCacheEvicted'),bytes(c?.evictedBytes)],[t('localBackupBytes'),bytes(value.backup?.bytes)]];
      target.innerHTML='<div class="account-local-summary"><div class="account-local-logical"><span class="small">'+esc(t('localPayloadUsage'))+'</span><strong class="account-number">'+esc(parts[0])+' <span class="account-number-unit">'+esc(parts[1])+'</span></strong></div></div>'+storageTrack(local,browser)+
       '<details id="account-usage-details" class="account-usage-details"'+(usageDetailsOpen?' open':'')+'><summary>'+icon('toc')+'<strong>'+esc(t('localUsageDetails'))+'</strong>'+icon('down')+'</summary>'+setting+'<dl>'+rows.map(([label,amount])=>'<div><dt>'+esc(label)+'</dt><dd>'+esc(amount)+'</dd></div>').join('')+'</dl></details>'+
       '<div data-cache-error class="small account-cache-error" role="status">'+esc(saving?t('loading'):c?.lastEviction?.status==='blocked'?c.lastEviction.code:'')+'</div>';
      if(focused&&el('account-cache-capacity')){const input=el('account-cache-capacity');input.value=draft;input.focus({preventScroll:true});}
    }catch{if(visible&&epoch===usageEpoch&&active==='usage')el('account-local-usage').textContent=t('accountNoData');}
    finally{job?.finish?.();}
  }
  async function restoreMounted(model){
    onRecoveryBusy(model,true);
    let job=progress?.start(t('backupCatalogWorking')),phase;
    try{
      const value=await model.recoverMounted({onProgress:p=>{
        if(model!==readLocal())return;
        if(phase!==p.phase){job?.finish();phase=p.phase;job=progress?.start(t(phase==='restore'?'backupDataRestoring':'backupCatalogWorking'));}
        recoveryProgress={model,...p};job?.update(p.done,p.total);refreshMount();
      }});
      if(model!==readLocal())return;
      if(value.status==='RESTORED')await onRestored(model);
      catalogResult={model,label:value.status==='RESTORED'?'backupDataRestored':value.status==='UNBACKED'?'storageUnbacked':value.status==='LOCAL_PRESERVED'?'backupLocalPreserved':'backupCatalogReady'};
    }finally{job?.finish();if(recoveryProgress?.model===model)recoveryProgress=null;onRecoveryBusy(model,false);}
  }
  function mountError(model,error){
    const code=error.code??error.name;
    catalogResult={model,label:code==='MOUNT_SELECTION_REQUIRED'?'backupSelectRepository':'mountActionFailed',detail:code};
  }
  async function resumeMountRecovery(model=readLocal()){
    if(!model||model!==readLocal()||mountBusy===model||model.folder.status().status!=='catalog-required')return;
    mountBusy=model;refreshMount();
    try{await restoreMounted(model);}catch(error){mountError(model,error);}
    finally{if(mountBusy===model)mountBusy=null;refreshMount();}
  }
  async function mountAction(model=readLocal(),recover=false){
    if(!model||model!==readLocal()||mountBusy===model||model.storageSync?.status().status==='running')return;actionsOpen=false;pendingAction=null;mountBusy=model;refreshMount();
    try{
      catalogResult=null;
      const next=await (recover?model.folder.recover():model.folder.mount());
      if(next.status==='catalog-required')await restoreMounted(model);
    }catch(error){mountError(model,error);}
    finally{if(mountBusy===model)mountBusy=null;refreshMount();}
  }
  async function unmountAction(){
    const model=readLocal();if(!model||mountBusy===model)return;
    actionsOpen=false;pendingAction=null;mountBusy=model;catalogResult=null;closeRecovery();refreshMount();
    try{await model.folder.unmount();}catch(error){catalogResult={model,label:'mountActionFailed',detail:error.code??error.name};}
    finally{if(mountBusy===model)mountBusy=null;refreshMount();}
  }
  async function rebuildCatalog(){
    const model=readLocal();if(!model||mountBusy===model)return;actionsOpen=false;pendingAction=null;mountBusy=model;
    catalogResult={model,label:'backupCatalogWorking'};refreshMount();
    try{
      if(!model.folder.status().mountId){const status=await model.folder.adopt();if(!['mounted','catalog-required'].includes(status?.status)){catalogResult=null;return;}}
      if(model.folder.status().status==='catalog-required'){await restoreMounted(model);return;}
      const value=await model.backup.rebuildCatalog();if(model!==readLocal())return;
      const failures=Array.isArray(value.failed)?value.failed.length:Number(value.failed??0);
      catalogResult={model,label:failures?'backupCatalogFailed':'backupCatalogReady',detail:String(failures||value.valid||0)};
    }catch(error){catalogResult={model,label:'backupCatalogFailed',detail:error.code??error.message??error.name};}
    finally{if(mountBusy===model)mountBusy=null;if(model===readLocal())refreshMount();}
  }
  function closeRecovery(){if(recoveryDialog){recoveryDialog.close();recoveryDialog.remove();recoveryDialog=null;}}
  function offerRecovery(model){
    if(model!==readLocal()||recoveryDialog)return;
    const dialog=document.createElement('dialog');dialog.className='storage-permission-dialog';dialog.setAttribute('aria-labelledby','storage-recovery-title');
    dialog.innerHTML='<h2 id="storage-recovery-title">'+esc(t('mountRecoverTitle'))+'</h2><p>'+esc(t('mountRecoverText'))+'</p><div class="row"><button type="button" class="choice" data-recovery="later">'+esc(t('mountLater'))+'</button><button type="button" class="choice" data-recovery="restore">'+esc(t('mountRecover'))+'</button></div>';
    dialog.addEventListener('cancel',e=>{e.preventDefault();closeRecovery();});dialog.addEventListener('click',e=>{const action=e.target.closest('[data-recovery]')?.dataset.recovery;if(action==='restore'){closeRecovery();void mountAction(model,true);}else if(action==='later')closeRecovery();});
    document.body.append(dialog);recoveryDialog=dialog;dialog.showModal();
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
      previousFocus=document.activeElement;active='permission';storageOpen=false;start=end='';principal=null;billOpen=false;
      markup();refresh();host.querySelector('.account-data-back').focus({preventScroll:true});
    }else{
      snapshot=null;rows=null;principal=null;usageModel=null;actionsOpen=false;pendingAction=null;++usageEpoch;host.replaceChildren();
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
    if(tab){selectTab(tab.dataset.accountTab);return;}
    const op=e.target.closest('[data-storage-op]')?.dataset.storageOp;
    if(op){const model=readLocal();if(!model||model.storageSync.status().status==='running'||model.folder.status().status!=='mounted')return;
      if(op!=='verify'&&pendingAction!==op){pendingAction=op;refreshMount();return;}
      actionsOpen=false;pendingAction=null;refreshMount();
      try{void model.storageSync.run(op,{confirm:op!=='verify'}).catch(()=>{});}catch{}return;}
    const action=e.target.closest('[data-account-action]')?.dataset.accountAction;
    if(!action&&!e.target.closest('.account-folder-body')&&actionsOpen){actionsOpen=false;pendingAction=null;refreshMount();}

    if(action==='back')back();
    else if(action==='mount')void mountAction();
    else if(action==='storage-actions'){const model=readLocal();if(model?.folder.status().status==='permission-required'){void mountAction(model,true);return;}actionsOpen=!actionsOpen;pendingAction=null;refreshMount();}
    else if(action==='unmount')void unmountAction();
    else if(action==='catalog')void rebuildCatalog();
    else if(action==='reset'){start=end='';el('account-start').value=el('account-end').value='';updateBills();}
    else if(action==='download'&&rows?.length)downloadLocal(new Blob([tokenCsv(rows)],{type:'text/csv;charset=utf-8'}),'ClusterCode-Token-'+(start||'all')+'_'+(end||'all')+'.csv');
  });
  host.addEventListener('keydown',e=>{if(e.key==='Escape'&&actionsOpen){e.stopPropagation();actionsOpen=false;pendingAction=null;refreshMount();el('account-folder-toggle').focus();}});
  host.addEventListener('submit',async e=>{
    const form=e.target.closest('[data-cache-form]');if(!form)return;e.preventDefault();
    const model=readLocal(),input=form.querySelector('input'),button=form.querySelector('[data-cache-save]'),raw=input.value.trim(),cap=raw===''?null:Math.round(Number(raw)*1e6);
    if(!model||capacityBusy===model||model.storageSync?.status().status==='running'||cap!==null&&(!Number.isSafeInteger(cap)||cap<1))return;
    capacityBusy=model;button.disabled=input.disabled=true;
    const status=host.querySelector('[data-cache-error]');if(status)status.textContent=t('loading');
    let failure=null;
    try{await model.cache.capacity(cap);}
    catch(error){failure=error.code??error.message??error.name;}
    finally{
      if(capacityBusy===model)capacityBusy=null;
      if(model===readLocal()&&visible&&active==='usage'){
        await refreshLocalUsage();
        const current=host.querySelector('[data-cache-error]');if(failure&&current)current.textContent=failure;
      }
    }
  });
  host.addEventListener('change',e=>{
    if(!['account-start','account-end'].includes(e.target.id))return;
    start=el('account-start').value;end=el('account-end').value;updateBills();
  });
  window.addEventListener('popstate',syncRoute);
  window.addEventListener('hashchange',syncRoute);
  return {open,back,syncRoute,refresh,refreshMount,refreshLocalUsage,offerRecovery,closeRecovery,resumeMountRecovery,isOpen:()=>visible,localize(){if(visible){billOpen=el('account-bill').open;storageOpen=el('account-local-folder').open;usageDetailsOpen=el('account-usage-details')?.open??usageDetailsOpen;markup();refresh();}}};
}
