import {identityType} from '../../contracts/public/identity-types.mjs';
import {fail} from '../../contracts/primitives.mjs';
const base64=b=>btoa(String.fromCharCode(...b)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
const secret=()=>base64(crypto.getRandomValues(new Uint8Array(32)));
const digest=async s=>base64(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s))));
const valid=s=>typeof s==='string'&&/^[A-Za-z0-9_-]{43}$/.test(s);
const publicIdentity=p=>p?{id:p.id,type:identityType(p),name:p.display_name||'',expiresAt:p.expires_at,...(identityType(p)==='member'?{memberLevel:p.member_level,memberName:p.level_name}:{})}:null;
export function createIam({call,providers,enabled=async()=>true,now=Date.now}){
  const registry=new Map();
  for(const provider of providers){if(!/^[a-z][a-z0-9-]{0,31}$/.test(provider.id)||registry.has(provider.id)||typeof provider.authorize!=='function'||typeof provider.exchange!=='function')fail('INVALID_PROVIDER','Invalid IAM provider.');registry.set(provider.id,provider);}
  const store=(op,args,ctx)=>call('database.iam.'+op,args,ctx);
  const log=async(event,outcome,p,ctx,provider)=>{await store('audit',{event,outcome,principalId:p?.id,principalType:p?.kind,provider,traceId:ctx.traceId},ctx);};
  async function visitor(token,policy,ctx,touch){
    let row=valid(token)?await store('visitor',{hash:await digest(token),days:policy.visitorDays,touchMin:policy.visitorTouchMin,create:false,touch,traceId:ctx.traceId},ctx):null;
    if(row)return {row,token};
    token=secret();row=await store('visitor',{hash:await digest(token),id:crypto.randomUUID(),days:policy.visitorDays,touchMin:policy.visitorTouchMin,create:true,traceId:ctx.traceId},ctx);
    if(!row)fail('SERVICE_UNAVAILABLE','Visitor creation failed.');
    return {row,token};
  }
  return {
    providers:async(_args,ctx)=>{const ids=[];for(const id of registry.keys())if(await enabled(id,ctx))ids.push(id);return ids;},
    async ensure({visitorToken,userToken,touch=true,readOnly=false},ctx){
      // A cookie-free read cannot have an identity. Existing registered
      // sessions do not need guest policy, reducing cold-start DB round trips.
      const user=valid(userToken)?await store('session',{hash:await digest(userToken)},ctx):null;
      if(user)return {identity:publicIdentity(user)};
      if(readOnly&&!valid(visitorToken))return {identity:null,clearUser:!!userToken};
      const policy=await store('policy',{},ctx);
      if(readOnly){const row=valid(visitorToken)?await store('visitor',{hash:await digest(visitorToken),days:policy.visitorDays,touchMin:policy.visitorTouchMin,create:false,touch:false},ctx):null;return {identity:publicIdentity(row),clearUser:!!userToken};}
      const guest=await visitor(visitorToken,policy,ctx,touch);
      return {identity:publicIdentity(guest.row),visitorToken:guest.token,visitorMaxAge:Math.max(1,Math.floor((Date.parse(guest.row.expires_at)-now())/1000)),clearUser:!!userToken};
    },
    async begin({providerId},ctx){
      const provider=registry.get(providerId);if(!provider||!await enabled(providerId,ctx))fail('UNKNOWN_PROVIDER','Identity provider not available.');
      const policy=await store('policy',{},ctx),state=secret(),browser=secret(),nonce=secret(),verifier=secret();
      await store('put-flow',{stateHash:await digest(state),browserHash:await digest(browser),provider:providerId,nonce,verifier,seconds:policy.oauthSeconds},ctx);
      return {location:provider.authorize({state,nonce,challenge:await digest(verifier)}),browserToken:browser,maxAge:policy.oauthSeconds};
    },
    async complete({providerId:expectedProvider,state,browserToken,code,oldUserToken,denied=false},ctx){
      let providerId;
      try{
        if(!valid(state)||!valid(browserToken))fail('INVALID_IDENTITY','Invalid OAuth state.');
        const flow=await store('consume-flow',{stateHash:await digest(state),browserHash:await digest(browserToken)},ctx);
        if(!flow)fail('INVALID_IDENTITY','OAuth state expired or consumed.');
        providerId=flow.provider;if(expectedProvider&&expectedProvider!==providerId)fail('INVALID_IDENTITY','OAuth callback provider mismatch.');
        if(denied||typeof code!=='string'||!code||code.length>4096)fail('INVALID_IDENTITY','OAuth authorization denied.');
        const provider=registry.get(providerId);if(!provider||!await enabled(providerId,ctx))fail('UNKNOWN_PROVIDER','Identity provider not available.');
        const policy=await store('policy',{},ctx),person=await provider.exchange({code,nonce:flow.nonce,verifier:flow.verifier,timeoutMs:policy.timeoutMs},ctx);
        const token=secret();
        const user=await store('login',{...person,id:crypto.randomUUID(),hash:await digest(token),minutes:policy.sessionMinutes,oldHash:valid(oldUserToken)?await digest(oldUserToken):null,provider:providerId,traceId:ctx.traceId},ctx);
        if(!user)fail('SERVICE_UNAVAILABLE','Login session not created.');

        return {identity:publicIdentity(user),userToken:token,maxAge:policy.sessionMinutes*60};
      }catch(error){try{await log('iam.login','failed',null,ctx,providerId);}catch{}throw error;}
    },
    async logout({userToken,visitorToken},ctx){
      const user=valid(userToken)?await store('revoke',{hash:await digest(userToken),traceId:ctx.traceId},ctx):null;

      const policy=await store('policy',{},ctx),guest=await visitor(visitorToken,policy,ctx,true);
      return {identity:publicIdentity(guest.row),visitorToken:guest.token,visitorMaxAge:Math.max(1,Math.floor((Date.parse(guest.row.expires_at)-now())/1000)),clearUser:true};
    }
  };
}
