import {storagePath,storageProtocol,syncState} from '../../contracts/public/storage-apis.mjs';

export function createCloudStorageClient({fetcher=globalThis.fetch,identityId}={}){
 const identityHeaders=identityId?{'X-CC-Identity':identityId}:{};
 async function json(route,body,signal){
   const response=await fetcher('/api/storage/'+route,{method:body===undefined?'GET':'POST',credentials:'same-origin',cache:'no-store',signal,headers:{...identityHeaders,...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});
   const value=await response.json();
   if(!response.ok)throw Object.assign(Error(value.code??'STORAGE_UNAVAILABLE'),{code:value.code??'STORAGE_UNAVAILABLE'});
   return value;
 }
 return {
  usage:({signal}={})=>json('usage',undefined,signal),
  page:(prefix='virtual path/',{after=null,limit=storageProtocol.defaultPage,signal}={})=>{storagePath(prefix,{root:true});return json('index',{prefix,after,limit},signal);},
  head:(path,{signal}={})=>{storagePath(path);return json('head',{path},signal);},
  state:syncState,
  setLru:(enabled,{signal}={})=>json('lru',{enabled},signal),
  async commit(path,bytes,{expected=null,id=crypto.randomUUID(),signal}={}){
   storagePath(path);if(!(bytes instanceof Uint8Array)||bytes.byteLength>storageProtocol.blockBytes||!bytes.byteLength)throw Error('Invalid block');
   const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),v=>v.toString(16).padStart(2,'0')).join('');
   const headers={...identityHeaders,'Content-Type':'application/octet-stream','X-CC-Path':encodeURIComponent(path),'X-CC-Expected':expected??'','X-CC-Operation':id,'X-CC-Hash':hash};
   const response=await fetcher('/api/storage/block',{method:'POST',credentials:'same-origin',cache:'no-store',headers,body:bytes,signal});
   const value=await response.json();if(!response.ok)throw Object.assign(Error(value.code??'STORAGE_UNAVAILABLE'),{code:value.code??'STORAGE_UNAVAILABLE'});return value;
  },
  async read(path,{revision,signal}={}){
   storagePath(path);const query=new URLSearchParams({path,...(revision?{revision}:{})});const response=await fetcher('/api/storage/block?'+query,{credentials:'same-origin',cache:'no-store',headers:identityHeaders,signal});
   if(!response.ok)throw Object.assign(Error('STORAGE_UNAVAILABLE'),{code:(await response.json()).code??'STORAGE_UNAVAILABLE'});
   const data=new Uint8Array(await response.arrayBuffer()),hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',data)),v=>v.toString(16).padStart(2,'0')).join('');
   if(data.byteLength>storageProtocol.blockBytes||hash!==response.headers.get('X-CC-Hash')||revision&&revision!==response.headers.get('X-CC-Revision'))throw Error('CORRUPT_BLOCK');
   return data;
  }
 };
}
