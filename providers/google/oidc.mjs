import {runtimePolicyDefaults as defaults} from '../../contracts/public/iam-policy.mjs';
import {fail} from '../../contracts/primitives.mjs';
const issuer='https://accounts.google.com';
const invalid=()=>fail('INVALID_IDENTITY','Google identity verification failed.');
const bytes=s=>Uint8Array.from(atob(s.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
const json=s=>JSON.parse(new TextDecoder().decode(bytes(s)));
export const googleRoutes=[['google.token','https://oauth2.googleapis.com/token','POST'],['google.jwks','https://www.googleapis.com/oauth2/v3/certs','GET']];
export function createGoogleProvider({clientId,clientSecret,redirectUri,request,now=Date.now,jwksCacheMs=defaults.jwksCacheMs,shareInflight=true}){
  if(!clientId||!clientSecret||!redirectUri||typeof request!=='function')fail('SERVICE_UNAVAILABLE','Google OAuth is not configured.');
  let cached=null,refresh=null;
  async function key(kid,timeoutMs,ctx){
    if(!cached||cached.expires<=now()||!cached.keys.some(k=>k.kid===kid)){
      const load=async()=>{
        const jwks=await request({id:'google.jwks',timeoutMs},{traceId:ctx?.traceId,signal:ctx?.signal});
        if(!Array.isArray(jwks.keys)||jwks.keys.length>32)invalid();
        cached={keys:jwks.keys,expires:now()+(typeof jwksCacheMs==='function'?jwksCacheMs():jwksCacheMs)};
      };
      if(!shareInflight)await load();
      else{if(!refresh)refresh=load().finally(()=>{refresh=null;});await refresh;}
    }
    const k=cached.keys.find(k=>k.kid===kid&&k.kty==='RSA'&&(!k.alg||k.alg==='RS256')&&(!k.use||k.use==='sig'));
    if(!k)invalid();return crypto.subtle.importKey('jwk',k,{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['verify']);
  }
  return {id:'google',authorize({state,nonce,challenge}){
    const url=new URL(issuer+'/o/oauth2/v2/auth');url.search=new URLSearchParams({client_id:clientId,redirect_uri:redirectUri,response_type:'code',scope:'openid profile email',state,nonce,code_challenge:challenge,code_challenge_method:'S256'}).toString();return url.href;
  },async exchange({code,verifier,nonce,timeoutMs},ctx){
    const reply=await request({id:'google.token',timeoutMs,body:new URLSearchParams({code,client_id:clientId,client_secret:clientSecret,redirect_uri:redirectUri,grant_type:'authorization_code',code_verifier:verifier}).toString()},ctx);
    try{
      if(typeof reply.id_token!=='string'||reply.id_token.length>16384)invalid();
      const parts=reply.id_token.split('.');if(parts.length!==3||parts.some(p=>!p||!/^[A-Za-z0-9_-]+$/.test(p)))invalid();
      const [h,p,s]=parts,header=json(h),payload=json(p);
      if(header.alg!=='RS256'||typeof header.kid!=='string'||header.kid.length>128)invalid();
      const publicKey=await key(header.kid,timeoutMs,ctx);
      if(!await crypto.subtle.verify('RSASSA-PKCS1-v1_5',publicKey,bytes(s),new TextEncoder().encode(h+'.'+p)))invalid();
      const t=Math.floor(now()/1000);
      if(!['https://accounts.google.com','accounts.google.com'].includes(payload.iss)||payload.aud!==clientId||(payload.azp!==undefined&&payload.azp!==clientId)||payload.nonce!==nonce||!Number.isSafeInteger(payload.exp)||payload.exp<=t||!Number.isSafeInteger(payload.iat)||payload.iat>t+60||payload.iat<t-3600||typeof payload.sub!=='string'||!payload.sub||payload.sub.length>255)invalid();
      return {issuer,subject:payload.sub,name:typeof payload.name==='string'?payload.name.slice(0,160):'',email:payload.email_verified===true&&typeof payload.email==='string'?payload.email.slice(0,254):null};
    }catch(e){if(e.code==='PROVIDER_FAILED')throw e;invalid();}
  }};
}
