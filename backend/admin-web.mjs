import {createServer} from 'node:http';
import {randomBytes} from 'node:crypto';
import {readFileSync,readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join,extname} from 'node:path';

const root=fileURLToPath(new URL('..',import.meta.url));
const base='/ClusterCode/';
const cookieName='cc_admin_session',maxSessions=128;
const sessionToken=req=>req.headers.cookie?.match(/(?:^|; *)cc_admin_session=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1];
const cookie=(token,age,secure)=>cookieName+'='+token+'; Path=/admin/; HttpOnly; SameSite=Strict; Max-Age='+age+(secure?'; Secure':'');
const types={'.mjs':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.html':'text/html; charset=utf-8','.svg':'image/svg+xml','.woff2':'font/woff2','.txt':'text/plain; charset=utf-8'};
const transport=`import {mountDiagnosis} from '/ClusterCode/ui/diagnosis-ui.mjs';
async function post(path,request,{signal}={}){
  const response=await fetch('/admin/'+path,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify(request),signal});
  const result=await response.json();
  if(!response.ok)throw Object.assign(new Error(result.message),{code:result.code});
  return result;
}
mountDiagnosis({source:{
  login:(password,context)=>post('login',{password},context),
  logout:context=>post('logout',{},context),
  execute:(request,context)=>post('execute',request,context),
  query:(args,context)=>post('execute',{path:'diagnosis database metrics query',args:{x:args.x,y:args.y,range:args.range}},context)
}});`;
// A configured origin enables remote administrator access behind a trusted network/ingress.
export function createAdminWeb({source,origin,verifyPassword,audit=()=>{},now=Date.now,sessionDurationMs=3600000}){
  const configured=origin?new URL(origin):null;
  if(configured&&(!['http:','https:'].includes(configured.protocol)||configured.origin!==origin.replace(/\/$/,'')||configured.username||configured.password))throw new TypeError('Expected an HTTP(S) administrator origin.');
  const secure=configured?.protocol==='https:';
  if(configured&&!secure&&!['localhost','127.0.0.1'].includes(configured.hostname))throw Error('HTTPS required for remote administrator.');
  if(typeof verifyPassword!=='function'||!source?.execute||!Number.isSafeInteger(sessionDurationMs)||sessionDurationMs<1000)throw new TypeError('Management source and valid session duration required');
  const sessions=new Map();
  function prune(){const current=now();for(const [token,expires] of sessions)if(expires<=current)sessions.delete(token);}
  const assets=new Map();
  function publicFiles(dir,allowed,recursive=false,prefix=dir){
    for(const entry of readdirSync(join(root,dir),{withFileTypes:true})){
      const path=dir+'/'+entry.name,url=prefix+'/'+entry.name;
      if(entry.isDirectory()&&recursive)publicFiles(path,allowed,true,url);
      else if(entry.isFile()&&allowed(entry.name))assets.set(base+url,join(root,path));
    }
  }
  publicFiles('ui',n=>n==='favicon.svg'||/^[a-z0-9-]+\.(mjs|css)$/.test(n));
  publicFiles('contracts/public',n=>n.endsWith('.mjs'));
  publicFiles('client',n=>n.endsWith('.mjs'),true);
  const vendor=JSON.parse(readFileSync(join(root,'config/public-vendor-assets.json'),'utf8'));
  for(const [url,file] of Object.entries(vendor.files))assets.set(base+url,join(root,'node_modules',file));
  publicFiles('node_modules/'+vendor.fonts,n=>n.endsWith('.woff2'),false,'vendor/fonts');
  const html=readFileSync(join(root,'diagnosis/index.html'),'utf8').replace("connect-src 'none'","connect-src 'self'").replace('../ui/diagnosis-main.mjs','/admin/source.mjs');
  const error=(res,status,code,message)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify({code,message}));};
  const server=createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Frame-Options','DENY');
    const expected=configured??new URL('http://127.0.0.1:'+server.address()?.port);
    if(req.headers.host!==expected.host||(!configured&&req.socket.remoteAddress!=='127.0.0.1')){error(res,403,'INVALID_HOST','Use the configured administrator origin.');return;}
    const path=req.url;
    if(req.method==='GET'){
      if(path==='/'||path==='/diagnosis'||path==='/admin'||path==='/admin/'){res.writeHead(302,{Location:base+'diagnosis/'});res.end();return;}
      if(path===base||path===base+'index.html'){res.writeHead(200,{'Content-Type':types['.html']});res.end(readFileSync(join(root,'index.html')));return;}
      if(path===base+'diagnosis/'){res.writeHead(200,{'Content-Type':types['.html']});res.end(html);return;}
      if(path==='/admin/source.mjs'){res.writeHead(200,{'Content-Type':types['.mjs']});res.end(transport);return;}
      if(assets.has(path)){const file=assets.get(path);res.writeHead(200,{'Content-Type':types[extname(path)]??types['.mjs']});res.end(readFileSync(file));return;}
      error(res,404,'NOT_FOUND','Unknown route.');return;
    }
    if(req.method!=='POST'||!['/admin/login','/admin/logout','/admin/execute'].includes(path)){error(res,404,'NOT_FOUND','Unknown route.');return;}
    if(req.headers.origin!==expected.origin||req.headers['content-type']!=='application/json'||req.headers['sec-fetch-site']&&req.headers['sec-fetch-site']!=='same-origin'){
      error(res,403,'INVALID_ORIGIN','Same-origin JSON requests required.');return;
    }
    prune();
    const current=sessionToken(req);
    if(path==='/admin/execute'&&!sessions.has(current)){error(res,401,'ADMIN_LOGIN_REQUIRED','Enter /admin in the command window.');return;}
    let length=0;const chunks=[];
    try{
      for await(const chunk of req){length+=chunk.length;if(length>32768){error(res,413,'REQUEST_LIMIT','Request is too large.');return;}chunks.push(chunk);}
      let request;try{request=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{error(res,400,'INVALID_REQUEST','Invalid JSON.');return;}
      let result;
      if(path==='/admin/login'){
        if(!request||typeof request!=='object'||Object.keys(request).length!==1||typeof request.password!=='string'){error(res,400,'INVALID_REQUEST','Expected a password field.');return;}
        if(!await verifyPassword(request.password)){audit({event:'iam.admin.login',outcome:'failed',principalType:'admin'});error(res,401,'INVALID_CREDENTIALS','Invalid administrator credentials.');return;}
        audit({event:'iam.admin.login',outcome:'ok',principalId:'administrator',principalType:'admin'});
        sessions.delete(current);
        // Bound lifetime and memory; issue a fresh opaque token on each login.
        if(sessions.size>=maxSessions)sessions.delete(sessions.keys().next().value);
        const token=randomBytes(32).toString('base64url');
        sessions.set(token,now()+sessionDurationMs);
        res.setHeader('Set-Cookie',cookie(token,Math.floor(sessionDurationMs/1000),secure));
        result={status:'authenticated',mode:'administrator',role:'admin',expiresInSeconds:Math.floor(sessionDurationMs/1000)};
      }else if(path==='/admin/logout'){
        if(!request||typeof request!=='object'||Array.isArray(request)||Object.keys(request).length){error(res,400,'INVALID_REQUEST','Expected an empty object.');return;}
        if(sessions.delete(current))audit({event:'iam.admin.logout',outcome:'ok',principalId:'administrator',principalType:'admin'});
        res.setHeader('Set-Cookie',cookie('',0,secure));
        result={status:'signed-out'};
      }else{
        // Recheck after reading the body: the session may have expired or been revoked.
        if((sessions.get(current)??0)<=now()){error(res,401,'ADMIN_LOGIN_REQUIRED','Enter /admin in the command window.');return;}
        result=await source.execute(request);
      }
      res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(result));
    }catch(e){if(!res.headersSent)error(res,e.code==='PERMISSION_DENIED'?403:400,e.code??'ERROR',e.code?e.message:'Request failed.');}
  });
  server.requestTimeout=15000;server.headersTimeout=10000;
  return server;
}
