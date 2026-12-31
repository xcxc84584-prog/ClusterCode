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
