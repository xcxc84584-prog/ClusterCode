import {readTelemetry} from './telemetry.mjs';
const names={visitor:'__Host-cc_visitor',user:'__Host-cc_user',oauth:'__Host-cc_oauth'};
const cookies=req=>Object.fromEntries((req.headers.get('cookie')||'').split(';').map(s=>s.trim().split('=')).filter(([k,v])=>Object.values(names).includes(k)&&/^[A-Za-z0-9_-]{43}$/.test(v??'')));
const set=(name,value,age)=>name+'='+value+'; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age='+Math.max(0,Math.floor(age));
export function createGateway({origin,invoke,audit=()=>{},prepare=async()=>{}}){
  const base=new URL(origin);
  if(base.protocol!=='https:'||base.origin!==origin)throw Error('Canonical HTTPS origin required.');
  const response=(status,data,extra={})=>new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff',...extra}});
  function identityResponse(result,ctx){
    try{audit({event:'iam.identity.resolved',outcome:'ok',traceId:ctx.traceId,principalId:result.identity?.id,principalType:result.identity?.type});}catch{}const res=response(200,{identity:result.identity},{'X-CC-Trace-ID':ctx.traceId});
    if(result.visitorToken)res.headers.append('Set-Cookie',set(names.visitor,result.visitorToken,result.visitorMaxAge));
    if(result.clearUser)res.headers.append('Set-Cookie',set(names.user,'',0));return res;}
  async function redirect(location,cookie){const res=new Response(null,{status:303,headers:{Location:location,'Cache-Control':'no-store','Referrer-Policy':'no-referrer'}});for(const c of cookie)res.headers.append('Set-Cookie',c);return res;}
  return async (req,context={})=>{
    const traceId=context.traceId??crypto.randomUUID(),url=new URL(req.url),ctx={...context,traceId,signal:req.signal},jar=cookies(req);
    if(url.origin!==base.origin)return response(403,{code:'INVALID_ORIGIN'},{'X-CC-Trace-ID':traceId});
    if(req.method==='POST'&&(req.headers.get('origin')!==origin||req.headers.get('sec-fetch-site')==='cross-site'))return response(403,{code:'INVALID_ORIGIN'},{'X-CC-Trace-ID':traceId});
    let stage='PREPARE';
    try{
      await prepare(ctx);
      stage='DISPATCH';
      const args={visitorToken:jar[names.visitor],userToken:jar[names.user]};
      if(url.pathname==='/api/auth/telemetry'&&req.method==='POST'){
        const rows=await readTelemetry(req);if(!rows)return response(400,{code:'INVALID_REQUEST'});
        return response(200,await invoke('iam.telemetry.accept',{...args,rows},ctx));
      }
      if(url.pathname==='/api/auth/session'&&req.method==='GET')return identityResponse(await invoke('iam.visitor.ensure',{...args,touch:false,readOnly:true},ctx),ctx);
      if(url.pathname==='/api/auth/visitor'&&req.method==='POST')return identityResponse(await invoke('iam.visitor.ensure',{...args,touch:true},ctx),ctx);
      if(url.pathname==='/api/auth/config'&&req.method==='GET')return response(200,await invoke('iam.config.get',{},ctx));
      if(url.pathname==='/api/auth/provider'&&req.method==='GET')return response(200,{providers:await invoke('iam.provider.list',{},ctx)});
      const route=/^\/api\/auth\/([a-z][a-z0-9-]{0,31})\/(start|callback)$/.exec(url.pathname);
      if(route?.[2]==='start'&&req.method==='POST'){
        const result=await invoke('iam.oauth.begin',{providerId:route[1]},ctx);
        return response(200,{location:result.location},{'Set-Cookie':set(names.oauth,result.browserToken,result.maxAge)});
      }
      if(route?.[2]==='callback'&&req.method==='GET'){
        try{
          const result=await invoke('iam.oauth.complete',{providerId:route[1],state:url.searchParams.get('state'),code:url.searchParams.get('code'),denied:url.searchParams.has('error'),browserToken:jar[names.oauth],oldUserToken:jar[names.user]},ctx);
          return redirect(origin+'/',[set(names.user,result.userToken,result.maxAge),set(names.oauth,'',0)]);
        }catch{return redirect(origin+'/?auth=failed',[set(names.oauth,'',0)]);}
      }
      if(url.pathname==='/api/auth/logout'&&req.method==='POST')return identityResponse(await invoke('iam.session.revoke',args,ctx),ctx);
      return response(404,{code:'NOT_FOUND'});
    }catch(e){const code=['INVALID_IDENTITY','BACKPRESSURE','UNKNOWN_PROVIDER'].includes(e.code)?e.code:'SERVICE_UNAVAILABLE';
      const status=code==='INVALID_IDENTITY'?401:code==='BACKPRESSURE'?429:code==='UNKNOWN_PROVIDER'?404:503;
      // Only fixed error codes and trace identifiers; never include cookies,
      // provider messages or request payloads.
      const msg=typeof e?.message==='string'?e.message:'';
      const cause=/I\/O on behalf of a different request|different request/i.test(msg)?'EDGE_REQUEST_CONTEXT':/promise.*never complete|promise.*will never resolve/i.test(msg)?'EDGE_ORPHAN_PROMISE':typeof e?.code==='string'&&/^[A-Z0-9_]{1,40}$/.test(e.code)?e.code:'UNCLASSIFIED';
      try{audit({event:'iam.request.failed',outcome:'failed',traceId:ctx.traceId,code,status,stage,cause});}catch{}
      return response(status,{code},{'X-CC-Trace-ID':ctx.traceId});}
  };
}
