import {storageProtocol} from '../../contracts/public/storage-apis.mjs';
import {readTelemetry} from './telemetry.mjs';
const names={visitor:'__Host-cc_visitor',user:'__Host-cc_user',oauth:'__Host-cc_oauth',device:'__Host-cc_device'};
const cookies=req=>Object.fromEntries((req.headers.get('cookie')||'').split(';').map(s=>s.trim().split('=')).filter(([k,v])=>Object.values(names).includes(k)&&/^[A-Za-z0-9_-]{43}$/.test(v??'')));
const set=(name,value,age)=>name+'='+value+'; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age='+Math.max(0,Math.floor(age));
const storageError=(code)=>Object.assign(Error(code),{code});
async function boundedBody(req,max,signal){
 const length=req.headers.get('content-length');if(length!==null&&(!/^\d+$/.test(length)||Number(length)>max))throw storageError('BODY_LIMIT');
 const reader=req.body?.getReader();if(!reader)throw storageError('INVALID_REQUEST');
 const chunks=[];let size=0;const abort=()=>{void reader.cancel().catch(()=>{});};signal?.addEventListener('abort',abort,{once:true});
 try{while(true){if(signal?.aborted)throw storageError('CANCELLED');const {done,value}=await reader.read();if(signal?.aborted)throw storageError('CANCELLED');if(done)break;size+=value.byteLength;if(size>max){await reader.cancel();throw storageError('BODY_LIMIT');}chunks.push(value);}}
 finally{signal?.removeEventListener('abort',abort);reader.releaseLock();}
 const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}return bytes;
}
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
    const traceId=context.traceId??crypto.randomUUID(),url=new URL(req.url),ctx={...context,traceId,signal:context.signal??req.signal},jar=cookies(req);
    if(url.origin!==base.origin)return response(403,{code:'INVALID_ORIGIN'},{'X-CC-Trace-ID':traceId});
    if(req.method==='POST'&&(req.headers.get('origin')!==origin||req.headers.get('sec-fetch-site')==='cross-site'))return response(403,{code:'INVALID_ORIGIN'},{'X-CC-Trace-ID':traceId});
    let stage='PREPARE';
    try{
      await prepare(ctx);
      stage='DISPATCH';
      const args={visitorToken:jar[names.visitor],userToken:jar[names.user]};
      if(url.pathname.startsWith('/api/storage/')){
        const principal=(await invoke('iam.visitor.ensure',{...args,touch:false,readOnly:true},ctx)).identity;
        if(!principal||principal.type==='blacklist'||(req.headers.has('X-CC-Identity')&&req.headers.get('X-CC-Identity')!==principal.id)){
          return response(403,{code:'PERMISSION_DENIED'});
        }
        const rawDevTok=req.headers.get('X-CC-Device-Token')||jar[names.device]||null;
        const deviceToken=typeof rawDevTok==='string'&&/^[A-Za-z0-9_-]{32,128}$/.test(rawDevTok)?rawDevTok:null;
        const sc={...ctx,actor:principal,deviceToken};
        const op=url.pathname.slice('/api/storage/'.length);
        const readJson=async(max=65536)=>{
          let data;
          try{data=JSON.parse(new TextDecoder().decode(await boundedBody(req,max,ctx.signal)));}
          catch(e){throw storageError(e.code??'INVALID_REQUEST');}
          if(!data||typeof data!=='object'||Array.isArray(data))throw storageError('INVALID_REQUEST');
          return data;
        };
        try{
          if(op==='usage'&&req.method==='GET'){
            return response(200,await invoke('storage.account.usage',{},sc));
          }
          if(op==='block'&&req.method==='GET'){
            const result=await invoke('storage.block.read',{
              path:url.searchParams.get('path'),
              revision:url.searchParams.get('revision'),
              branchId:url.searchParams.get('branch')||null
            },sc);
            return new Response(result.bytes,{headers:{
              'Content-Type':'application/octet-stream',
              'Cache-Control':'no-store',
              'X-Content-Type-Options':'nosniff',
              'X-CC-Hash':result.hash,
              'X-CC-Revision':result.revision
            }});
          }
          if(op==='block'&&req.method==='POST'){
            let path;
            try{path=decodeURIComponent(req.headers.get('X-CC-Path')??'');}
            catch{throw storageError('INVALID_PATH');}
            let dependencyRefs=[];
            const rawDeps=req.headers.get('X-CC-Dependencies');
            if(rawDeps){try{dependencyRefs=JSON.parse(rawDeps);}catch{throw storageError('INVALID_REQUEST');}}
            const bytes=await boundedBody(req,storageProtocol.blockBytes,ctx.signal);
            return response(200,await invoke('storage.block.commit',{
              path,
              id:req.headers.get('X-CC-Operation'),
              expected:req.headers.get('X-CC-Expected')||null,
              hash:req.headers.get('X-CC-Hash'),
              recordOrder:req.headers.has('X-CC-Order')?Number(req.headers.get('X-CC-Order')):null,
              branchId:req.headers.get('X-CC-Branch')||null,
              deviceId:req.headers.get('X-CC-Device')||null,
              tombstone:req.headers.get('X-CC-Tombstone')==='1',
              contentHash:req.headers.get('X-CC-Content-Hash')||null,
              dependencyRefs,
              crudOp:req.headers.get('X-CC-Crud-Op')||null,
              forcePlan:req.headers.get('X-CC-Force-Plan')||null,
              bytes
            },sc));
          }
          if(op==='jobs'&&req.method==='GET'){
            const limit=url.searchParams.get('limit');
            const id=url.searchParams.get('id');
            if(id)return response(200,await invoke('storage.job.status',{id},sc));
            return response(200,await invoke('storage.job.list',{limit:limit?Number(limit):20},sc));
          }
          if(op==='pointer/op'&&req.method==='GET'){
            const id=url.searchParams.get('id');
            return response(200,await invoke('storage.pointer.op.status',{id},sc));
          }
          if(op==='device/list'&&req.method==='GET'){
            return response(200,await invoke('storage.device.list',{},sc));
          }
          if(req.method==='POST'){
            const jsonRoutes={
              index:['storage.index.page',8192],
              head:['storage.scope.head',8192],
              lru:['storage.lru.set',8192],
              'lru/plan':['storage.lru.plan',8192],
              'lru/reclaim':['storage.lru.reclaim',8192],
              'manifest/publish':['storage.manifest.publish',storageProtocol.blockBytes],
              'manifest/read':['storage.manifest.read',8192],
              'direct/authorize':['storage.direct.authorize',8192],
              'direct/finalize':['storage.direct.finalize',8192],
              'device/register':['storage.device.register',4096],
              'device/revoke':['storage.device.revoke',4096],
              'device/list':['storage.device.list',4096],
              'file/branches':['storage.file.branches',8192],
              'force/prepare':['storage.force.prepare',storageProtocol.blockBytes],
              'force/commit':['storage.force.commit',4096],
              'force/abort':['storage.force.abort',4096],
              'file/branch/archive':['storage.file.branch.archive',8192],
              'file/latest':['storage.file.latest',8192],
              'pointer/get':['storage.pointer.get',8192],
              'pointer/select':['storage.pointer.select',8192],
              'pointer/reset':['storage.pointer.reset',8192],
              'pointer/ack':['storage.pointer.ack',32768],
              'pointer/op':['storage.pointer.op.status',4096],
              'pointer/op/cancel':['storage.pointer.op.cancel',4096],
              'file/download':['storage.file.download',32768],
              'file/delete':['storage.file.delete',32768],
              'file/delete/ack':['storage.delete.ack',32768],
              'file/uploadrecover':['storage.file.uploadrecover',storageProtocol.maxBackupJsonBytes],
              jobs:['storage.job.list',8192],
              'jobs/cancel':['storage.job.cancel',8192]
            };
            if(Object.hasOwn(jsonRoutes,op)){
              const [apiId,maxBytes]=jsonRoutes[op];
              const result=await invoke(apiId,await readJson(maxBytes),sc);
              const extra=op==='device/register'&&result?.deviceToken
                ?{'Set-Cookie':set(names.device,result.deviceToken,31536000)}:{};
              return response(200,result,extra);
            }
          }
          return response(404,{code:'NOT_FOUND'});
        }catch(e){
          const codes={
            INVALID_REQUEST:400,INVALID_PATH:400,INVALID_BRANCH:400,FILE_SCOPE_REQUIRED:400,
            INVALID_MANIFEST:400,INVALID_BACKUP:400,INVALID_REVISION:400,BACKUP_LIMIT:413,
            BODY_LIMIT:413,PERMISSION_DENIED:403,QUOTA_UNAVAILABLE:403,DEVICE_REVOKED:403,
            DEVICE_UNREGISTERED:403,DEVICE_UNAUTHORIZED:403,
            QUOTA_EXCEEDED:409,REVISION_CONFLICT:409,OPERATION_CONFLICT:409,ALREADY_EXISTS:409,
            OPERATION_PENDING:409,OPERATION_EXPIRED:409,INDEX_SNAPSHOT_EXPIRED:409,
            STALE_FORCE_PLAN:409,FORCE_UNLOADED_BRANCHES:409,FORCE_FILE_LIMIT:413,STALE_RESTORE_PLAN:409,STALE_DELETE_PLAN:409,STALE_POINTER_PLAN:409,
            UNKNOWN_DELETE_PLAN:404,UNKNOWN_POINTER_PLAN:404,NOT_CANCELLABLE:409,
            AMBIGUOUS_PATH:409,MISSING_BLOCK:409,REFERENCED_BLOCK:409,PATH_ERASED:410,
            NOT_FOUND:404,BACKPRESSURE:429,CAPABILITY_UNAVAILABLE:503,OUTCOME_UNKNOWN:409,TIMEOUT:408,CANCELLED:408,
            DIRECT_UPLOAD_UNCONFIGURED:503,DIRECT_VERIFICATION_UNAVAILABLE:503,DUPLICATE_BLOCK:409,CORRUPT_BLOCK:500
          };
          const code=Object.hasOwn(codes,e.code)?e.code:'STORAGE_UNAVAILABLE';
          try{audit({event:'storage.request.failed',outcome:'failed',traceId:ctx.traceId,code,cause:e.admissionCause});}catch{}
          return response(codes[code]??503,{code},{'X-CC-Trace-ID':ctx.traceId,...(code==='BACKPRESSURE'?{'Retry-After':'5'}:{})});
        }
      }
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
      const cause=e.admissionCause??(/I\/O on behalf of a different request|different request/i.test(msg)?'EDGE_REQUEST_CONTEXT':/promise.*never complete|promise.*will never resolve/i.test(msg)?'EDGE_ORPHAN_PROMISE':typeof e?.code==='string'&&/^[A-Z0-9_]{1,40}$/.test(e.code)?e.code:'UNCLASSIFIED');
      try{audit({event:'iam.request.failed',outcome:'failed',traceId:ctx.traceId,code,status,stage,cause});}catch{}
      return response(status,{code},{'X-CC-Trace-ID':ctx.traceId,...(code==='BACKPRESSURE'?{'Retry-After':'5'}:{})});}
  };
}
