import {esc,UI} from './components.mjs';
import {portalMarkup} from './portal.mjs';
const texts={
 'zh-TW':['登入','登出','訪客','使用 Google 登入','繼續以訪客登入','身份服務無法使用','登入失敗'],
 en:['Sign in','Sign out','Visitor','Sign in with Google','Continue as visitor','Identity service unavailable','Sign-in failed'],
 fr:['Connexion','Déconnexion','Visiteur','Se connecter avec Google','Continuer comme visiteur','Service indisponible','Échec de connexion'],
 ja:['ログイン','ログアウト','ゲスト','Google でログイン','ゲストとして続ける','認証サービス利用不可','ログイン失敗'],
 es:['Iniciar sesión','Cerrar sesión','Visitante','Iniciar sesión con Google','Continuar como visitante','Servicio no disponible','Error de inicio'],
 hi:['लॉग इन','लॉग आउट','अतिथि','Google से लॉग इन','अतिथि के रूप में जारी रखें','पहचान सेवा अनुपलब्ध','लॉग इन विफल']
};
export function createAuthUI({enabled=false,locale=()=> 'zh-TW',fetcher=globalThis.fetch,navigate=url=>location.assign(url),loader={start:()=>({finish(){}})}}={}){
  let identity=null,error=false,busy=false,inflight;
  let callbackFailed=globalThis.location?.search&&new URLSearchParams(location.search).get('auth')==='failed';
  const t=()=>texts[locale()]??texts.en;
  async function request(path,method='POST'){
    const r=await fetcher('/api/auth/'+path,{method,credentials:'same-origin',cache:'no-store',signal:AbortSignal.timeout(15000),headers:method==='POST'?{'Content-Type':'application/json'}:{},...(method==='POST'?{body:'{}'}:{})});
    if(!r.ok)throw Error('AUTH_UNAVAILABLE');return r.json();
  }
  function ensure(){
    if(!enabled)return Promise.resolve();
    if(inflight)return inflight;
    const run=async()=>{try{const result=await request('visitor');identity=result.identity;error=false;}catch{error=true;}};
    inflight=Promise.resolve(globalThis.navigator?.locks?.request?globalThis.navigator.locks.request('cc-visitor-bootstrap',{signal:AbortSignal.timeout(15000)},run):run()).catch(()=>{error=true;}).finally(()=>{inflight=null;});return inflight;
  }
  function markup(){const w=t();return UI.item('key',identity?.type==='user'?w[1]:w[0],'account')+'<p class="small">'+esc(identity?.type==='user'?(identity.name||identity.id):identity?.id?w[2]+' · '+identity.id:'')+(error||!enabled?(identity?.id?' · ':'')+esc(w[5]):'')+'</p>';}
  function show(){
    const w=t(),user=identity?.type==='user';
    const svg=(type)=>'<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+(type==='visitor'?'<circle cx="12" cy="7" r="4"/><path d="M4 21v-2a8 8 0 0 1 16 0v2"/>':'<path d="M13 4h7v16h-7M3 12h12m-4-4 4 4-4 4"/>')+'</svg>';
    const button=(label,action,type)=>'<button data-act="'+action+'"'+(!enabled?' disabled':'')+'>'+svg(type)+'<span>'+esc(label)+'</span></button>';
    UI.modal(UI.btn('close','×','close','iconbtn auth-close')+'<div class="auth-entry-page"><div class="auth-brand"><div data-portal-host>'+portalMarkup('boot')+'</div><h1>Cluster Code</h1></div><div class="auth-entry"><div class="auth-actions">'+(user?button(w[1],'authLogout','logout'):button(w[3],'authGoogle','google')+button(w[4],'authVisitor','visitor'))+'</div><p role="status">'+esc(!enabled||error?w[5]:callbackFailed?w[6]:user?identity.name||identity.id:'')+'</p></div><footer>Cluster Code</footer></div>',false,'auth-screen');
  }
  async function action(op){if(!enabled||busy)return;callbackFailed=false;busy=true;const job=loader.start(op==='authLogout'?t()[1]:t()[0]);try{
    if(op==='authGoogle'){const result=await request('google/start');navigate(result.location);return;}
    if(op==='authLogout'){const result=await request('logout');identity=result.identity;error=false;}
    if(op==='authVisitor'){await ensure();if(!error){UI.close();return;}}
    show();
  }catch{error=true;show();}finally{busy=false;job.finish();}}
  return {ensure,markup,show,action,callbackFailed:()=>callbackFailed};
}
