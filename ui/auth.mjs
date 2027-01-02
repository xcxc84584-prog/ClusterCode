import {createAuthClient} from './auth-client.mjs';
import {$,esc,icon,UI} from './components.mjs';
import {portalMarkup} from './portal.mjs';
import {translations,localePackIssues} from './locale.mjs';
const preview={
 'zh-TW':'靜態預覽不提供身份服務，請使用正式站',en:'Sign-in is unavailable in the static preview. Open the deployed site.',fr:'Connexion indisponible dans cet aperçu statique. Ouvrez le site déployé.',ja:'静的プレビューでは認証できません。正式サイトを開いてください。',es:'La vista previa estática no admite el acceso. Abre el sitio desplegado.',hi:'स्थिर पूर्वावलोकन में साइन-इन उपलब्ध नहीं है। तैनात साइट खोलें।'
};
const texts={
 'zh-TW':['登入','登出','訪客','使用 Google 登入','繼續以訪客登入','身份服務無法使用','登入失敗'],
 en:['Sign in','Sign out','Visitor','Sign in with Google','Continue as visitor','Identity service unavailable','Sign-in failed'],
 fr:['Connexion','Déconnexion','Visiteur','Se connecter avec Google','Continuer comme visiteur','Service indisponible','Échec de connexion'],
 ja:['ログイン','ログアウト','ゲスト','Google でログイン','ゲストとして続ける','認証サービス利用不可','ログイン失敗'],
 es:['Iniciar sesión','Cerrar sesión','Visitante','Iniciar sesión con Google','Continuar como visitante','Servicio no disponible','Error de inicio'],
 hi:['लॉग इन','लॉग आउट','अतिथि','Google से लॉग इन','अतिथि के रूप में जारी रखें','पहचान सेवा अनुपलब्ध','लॉग इन विफल']
};
const blockedLabels={'zh-TW':'黑名單：服務已停用',en:'Blacklisted: service blocked',fr:'Accès bloqué',ja:'利用停止',es:'Acceso bloqueado',hi:'सेवा अवरुद्ध'};
const states={
 'zh-TW':['正在驗證身份…','重新驗證','身份尚未驗證'],
 en:['Verifying identity…','Retry verification','Identity not verified'],
 fr:['Vérification de l’identité…','Réessayer','Identité non vérifiée'],
 ja:['認証を確認中…','再確認','認証未確認'],
 es:['Verificando identidad…','Reintentar verificación','Identidad sin verificar'],
 hi:['पहचान की जाँच…','फिर जाँचें','पहचान सत्यापित नहीं']
};
const offlineLabels={
 'zh-TW':['離線檢視本機資料','離線唯讀身份（本機資料可用）'],
 en:['Unlock local offline data','Offline unlocked (local data only)'],
 fr:['Ouvrir les données locales hors ligne','Déverrouillé hors ligne (données locales uniquement)'],
 ja:['オフラインでローカルデータを表示','オフライン解除中（ローカルデータのみ）'],
 es:['Abrir datos locales sin conexión','Desbloqueado sin conexión (solo datos locales)'],
 hi:['ऑफ़लाइन स्थानीय डेटा खोलें','ऑफ़लाइन अनलॉक (केवल स्थानीय डेटा)']
};
export const authLocalizationIssues=()=>[...localePackIssues(preview),...localePackIssues(texts,7),...localePackIssues(blockedLabels),...localePackIssues(states,3),...localePackIssues(offlineLabels,2)];
export function createAuthUI({enabled=false,locale=()=> 'zh-TW',fetcher=globalThis.fetch,navigate=url=>location.assign(url),loader={start:()=>({finish(){}})},onChange,onState=()=>{},offlineMaxHours}={}){
  let offlineAvailable=false;
  const checkOffline=()=>{
    if(!enabled||client.state().phase!=='unavailable'){offlineAvailable=false;return;}
    void client.hasOfflineSnapshot().then(ok=>{if(offlineAvailable!==ok){offlineAvailable=ok;syncVisible();}},()=>{});
  };
  const client=createAuthClient({enabled,fetcher,onChange,offlineMaxHours,onState:()=>{checkOffline();syncVisible();onState();}});
  let callbackFailed=globalThis.location?.search&&new URLSearchParams(location.search).get('auth')==='failed';
  const t=()=>texts[locale()]??texts.en;
  const ensure=client.ensure;
  const st=()=>states[locale()]??states.en;
  const ol=()=>offlineLabels[locale()]??offlineLabels.en;
  const statusText=()=>{const {phase}=client.state();return !enabled?(preview[locale()]??preview.en):phase==='checking'?st()[0]:phase==='offline-unlocked'?ol()[1]:phase==='unavailable'?t()[5]:phase!=='verified'?st()[2]:'';};
  function diagnostic(){const {code,trace}=client.state();return [code,trace?'Trace '+trace:null].filter(Boolean).join(' · ');}
  function syncVisible(){
    if(!$('#overlay')?.classList.contains('show'))return;
    const dialog=$('#settingsDialog');
    if(dialog?.classList.contains('settings-menu')){
      const account=dialog.querySelector('.account-section');if(account){const focused=account.contains(document.activeElement);account.outerHTML=markup();if(focused)dialog.querySelector('[data-act=account]')?.focus({preventScroll:true});}
    }else if(dialog?.classList.contains('auth-screen')&&!busy)show();
  }
  function open(){checkOffline();show();}

  function markup(){
    const {identity,error}=client.snapshot(),w=t(),user=identity&&identity.type!=='visitor';
    const name=identity?.type==='blacklist'?(blockedLabels[locale()]??blockedLabels.en):user?([identity.name||identity.id,identity.memberName].filter(Boolean).join(' · ')):identity?.id?w[2]+' · '+identity.id:'';
    const status=statusText(),summary=[name,status,diagnostic()].filter(Boolean).join(' · ');
    const detail=summary?'<span class="account-identity ellipsis" aria-live="polite" title="'+esc(summary)+'">'+esc(status||name)+'</span>':'';
    return '<div class="account-section">'+UI.item(user?'exit':'login',user?w[1]:w[0],'account',detail)+'</div>';
  }
  function show(){
    const {identity,error}=client.snapshot();const w=t(),user=identity&&identity.type!=='visitor';
    const button=(label,action,type)=>'<button data-act="'+action+'"'+(!enabled||busy?' disabled':'')+'>'+icon(type)+'<span>'+esc(label)+'</span></button>';
    UI.modal(UI.btn('close',translations(locale()).t('close'),'close','iconbtn auth-close')+'<div class="auth-entry-page"><div class="auth-brand"><div data-portal-host>'+portalMarkup('boot')+'</div><h1>Cluster Code</h1></div><div class="auth-entry"><div class="auth-actions">'+(user?button(w[1],'authLogout','exit'):button(w[3],'authGoogle','login')+button(w[4],'authVisitor','visitor'))+(error?button(st()[1],'authRetry','reset'):'')+(error&&offlineAvailable?button(ol()[0],'authOffline','storage'):'')+'</div><p role="status">'+esc(statusText()|| (callbackFailed?w[6]:identity?.type==='blacklist'?(blockedLabels[locale()]??blockedLabels.en):user?[identity.name||identity.id,identity.memberName].filter(Boolean).join(' · '):''))+ (diagnostic()?'<br><span>'+esc(diagnostic())+'</span>':'')+'</p></div><footer>Cluster Code</footer></div>',false,'auth-screen');
  }
  let busy=false;
  async function action(op){if(!enabled||busy)return;callbackFailed=false;busy=true;const job=loader.start(op==='authLogout'?t()[1]:t()[0]);try{
    if(op==='authGoogle'){const result=await client.request('google/start');navigate(result.location);return;}
    if(op==='authLogout'){await client.logout();}
    if(op==='authOffline'){await client.unlockOffline();UI.close();return;}
    if(op==='authVisitor'||op==='authRetry'){await ensure();if(op==='authVisitor'&&client.snapshot().identity){UI.close();return;}}
  }catch(e){client.markError(e);}finally{busy=false;job.finish();syncVisible();}}
  return {ensure,markup,show:open,action,state:client.state,hasOfflineSnapshot:client.hasOfflineSnapshot,unlockOffline:client.unlockOffline,isBlocked:()=>client.state().blocked,callbackFailed:()=>callbackFailed,getIdentity:()=>client.snapshot().identity};
}
