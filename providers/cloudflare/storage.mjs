// Provider boundary: business code does not know R2 bindings or bucket names.
export function createR2BlockStore(bucket,{directSigner}={}){
  if(!bucket)return null;
  return {
    async put(key,bytes){
      await bucket.put(key,bytes,{httpMetadata:{contentType:'application/octet-stream'}});
    },
    async get(key,expected){
      const object=await bucket.get(key);
      if(!object)return null;
      if(expected!==undefined&&object.size!==expected){
        await object.body?.cancel();
        return null;
      }
      return new Uint8Array(await object.arrayBuffer());
    },
    async head(key){
      if(typeof bucket.head!=='function')return null;
      const meta=await bucket.head(key);
      if(!meta)return null;
      return {
        size:meta.size,
        etag:meta.etag??null,
        customMetadata:meta.customMetadata??{}
      };
    },
    async delete(key){
      await bucket.delete(key);
    },
    async list(prefix='',{cursor=undefined,limit=200}={}){
      if(typeof bucket.list!=='function')return {keys:[],nextCursor:null};
      const bounded=Math.max(1,Math.min(1000,Number.isInteger(limit)?limit:200));
      const result=await bucket.list({prefix,cursor:cursor??undefined,limit:bounded});
      const objects=Array.isArray(result?.objects)?result.objects:[];
      return {
        keys:objects.map(obj=>({key:obj.key,size:obj.size,uploaded:obj.uploaded??null})),
        nextCursor:result?.truncated&&result.cursor?result.cursor:null
      };
    },
    async probe(){
      if(typeof bucket.head==='function'){
        await bucket.head('__health_probe__');
        return {ok:true};
      }
      if(typeof bucket.list==='function'){
        await bucket.list('__health_probe__',{limit:1});
        return {ok:true};
      }
      return {ok:true};
    },
    async authorizeDirectUpload({key,size,hash,expiresAt}){
      if(typeof directSigner!=='function'){
        throw Object.assign(Error('Direct upload signer not configured'),{code:'DIRECT_UPLOAD_UNCONFIGURED'});
      }
      return directSigner({key,size,hash,expiresAt});
    }
  };
}

// R2's S3-compatible data plane for a non-Worker process. Credentials remain
// server-side and are never forwarded to clients. Direct signing is deliberately
// absent until an immutable checksum-verifying upload flow is configured.
export function createR2S3Store({endpoint,bucket,accessKeyId,secretAccessKey,fetcher=fetch}={}){
  if(!endpoint||!bucket||!accessKeyId||!secretAccessKey)return null;
  const base=new URL(endpoint);
  if(base.protocol!=='https:'||base.username||base.password||base.pathname!=='/'||base.search||base.hash)throw Error('Invalid R2 endpoint');
  const enc=new TextEncoder(),hex=b=>Array.from(new Uint8Array(b),v=>v.toString(16).padStart(2,'0')).join('');
  const hash=async b=>hex(await crypto.subtle.digest('SHA-256',b));
  const sign=async(k,s)=>new Uint8Array(await crypto.subtle.sign('HMAC',await crypto.subtle.importKey('raw',k,{name:'HMAC',hash:'SHA-256'},false,['sign']),enc.encode(s)));
  const escape=s=>encodeURIComponent(s).replace(/[!'()*]/g,c=>'%'+c.charCodeAt(0).toString(16).toUpperCase());
  async function request(method,key='',body,params={}){
    const uri='/'+escape(bucket)+(key?'/'+key.split('/').map(escape).join('/'):'');
    const query=Object.entries(params).map(([k,v])=>[escape(k),escape(String(v))]).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>k+'='+v).join('&');
    const date=new Date().toISOString().replace(/[:-]|\.\d{3}/g,''),day=date.slice(0,8);
    const payload=await hash(body??new Uint8Array());
    const canonicalHeaders='host:'+base.host+'\nx-amz-content-sha256:'+payload+'\nx-amz-date:'+date+'\n';
    const signed='host;x-amz-content-sha256;x-amz-date',scope=day+'/auto/s3/aws4_request';
    const canonical=[method,uri,query,canonicalHeaders,signed,payload].join('\n');
    let k=await sign(enc.encode('AWS4'+secretAccessKey),day);
    for(const part of ['auto','s3','aws4_request'])k=await sign(k,part);
    const signature=hex(await sign(k,['AWS4-HMAC-SHA256',date,scope,await hash(enc.encode(canonical))].join('\n')));
    const res=await fetcher(base.origin+uri+(query?'?'+query:''),{method,body,redirect:'error',signal:AbortSignal.timeout(30000),headers:{
      'x-amz-date':date,'x-amz-content-sha256':payload,
      Authorization:'AWS4-HMAC-SHA256 Credential='+accessKeyId+'/'+scope+', SignedHeaders='+signed+', Signature='+signature
    }});
    if(!res.ok&&res.status!==404)throw Object.assign(Error('R2 request failed'),{code:'STORAGE_UNAVAILABLE'});
    return res;
  }
  return {
    async put(key,bytes){const res=await request('PUT',key,bytes);if(!res.ok)throw Error('R2 write failed');},
    async get(key,expected){const res=await request('GET',key);if(!res.ok)return null;const size=Number(res.headers.get('content-length'));if(expected!==undefined&&size!==expected){await res.body?.cancel();return null;}return new Uint8Array(await res.arrayBuffer());},
    async head(key){const res=await request('HEAD',key);return res.ok?{size:Number(res.headers.get('content-length')),etag:res.headers.get('etag')}:null;},
    async delete(key){await request('DELETE',key);},
    async probe(){const res=await request('HEAD');if(!res.ok)throw Error('R2 bucket unavailable');return {ok:true};},
    async list(prefix='',{cursor,limit=200}={}){
      const params={'list-type':2,prefix,'max-keys':Math.min(200,limit),'encoding-type':'url'};
      if(cursor)params['continuation-token']=cursor;
      const res=await request('GET','',undefined,params);if(!res.ok)throw Error('R2 list failed');
      const xml=await res.text(),field=(s,name)=>s.match(new RegExp('<'+name+'>([^<]*)</'+name+'>'))?.[1];
      const unxml=s=>s?.replace(/&(?:amp|lt|gt|quot|apos);/g,v=>({'&amp;':'&','&lt;':'<','&gt;':'>','&quot;':'"','&apos;':"'"}[v]));
      const keys=[...xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)].map(([,row])=>({key:decodeURIComponent(unxml(field(row,'Key'))),size:Number(field(row,'Size')),uploaded:field(row,'LastModified')}));
      return {keys,nextCursor:unxml(field(xml,'NextContinuationToken'))??null};
    }
  };
}
