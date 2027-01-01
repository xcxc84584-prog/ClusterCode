// User-selected portable directory. Only hashed file names are used for VPs and blobs.
// Writable.close() publishes a file; content-addressed payloads precede the index update.
import {sha256,blobDigest} from './stream.mjs';
import {prepareValue,decodeValue,blobRefs} from './version.mjs';
import {storagePath,isStorageHash} from '../../contracts/public/storage-apis.mjs';
const fail=code=>Object.assign(Error(code),{code});
const read=async(dir,name)=>{
  try{return await (await dir.getFileHandle(name)).getFile();}
  catch(e){if(e.name==='NotFoundError')return null;throw e;}
};
const json=async(dir,name)=>{const f=await read(dir,name);return f?JSON.parse(await f.text()):null;};
async function write(dir,name,data,signal){
  signal?.throwIfAborted();
  const file=await dir.getFileHandle(name,{create:true});
  const stream=await file.createWritable();
  try{await stream.write(data);signal?.throwIfAborted();await stream.close();}
  catch(e){await stream.abort().catch(()=>{});throw e;}
}
export async function openFolderStore(handle,account,{create=false,expectedId=null,signal}={}){
  signal?.throwIfAborted();
  const root=await handle.getDirectoryHandle('ClusterCode-storage',{create});
  let marker=await json(root,'identity.json');
  const initializing=!marker;
  if(initializing){
    if(!create)throw fail('FOLDER_NOT_FOUND');
    // Never adopt a nonempty folder without an authenticated account marker.
    for await(const name of root.keys())if(name!=='identity.json')throw fail('FOLDER_INVALID');
    marker={format:1,account,storageId:crypto.randomUUID()};
  }
  if(marker.format!==1||marker.account!==account||typeof marker.storageId!=='string')throw fail('FOLDER_ACCOUNT_MISMATCH');
  if(expectedId&&expectedId!==marker.storageId)throw fail('FOLDER_ID_MISMATCH');
  const records=await root.getDirectoryHandle('records',{create:initializing});
  const values=await root.getDirectoryHandle('values',{create:initializing});
  const blobs=await root.getDirectoryHandle('blobs',{create:initializing});
  if(initializing)await write(root,'identity.json',JSON.stringify(marker),signal);
  async function manifest(path){
    const name=await sha256(path)+'.json',row=await json(records,name);
    if(row){
      if(row.path!==path||row.format!==1)throw fail('FOLDER_INVALID');
      if(row.erased===true)return row;
      if(!Array.isArray(row.versions)||!isStorageHash(row.head))throw fail('FOLDER_INVALID');
      const ids=new Set();
      for(const v of row.versions){
        if(ids.has(v.id)||!isStorageHash(v.id)||v.hash!==null&&!isStorageHash(v.hash))throw fail('CORRUPT_VALUE');
        ids.add(v.id);
      }
      if(!row.versions.some(v=>v.id===row.head))throw fail('FOLDER_INVALID');
    }
    return row;
  }
  function validPath(path){return storagePath('vp/'+path)===path;}
  // Metadata only; attachment bytes are opened only when a VP is requested.
  async function* paths(){
    for await(const [name,entry] of records.entries()){
      signal?.throwIfAborted();
      if(entry.kind!=='file'||! /^[a-f0-9]{64}\.json$/.test(name))continue;
      const row=JSON.parse(await (await entry.getFile()).text());
      if(typeof row.path!=='string'||!validPath(row.path)||name!==await sha256(row.path)+'.json')throw fail('FOLDER_INVALID');
      yield row.path;
    }
  }
  async function value(v){
    if(v.hash===null)return null;
    const data=await json(values,v.hash);
    if(!data||await sha256(JSON.stringify(data))!==v.hash)throw fail('CORRUPT_VALUE');
    return decodeValue(data,async h=>{
      if(!isStorageHash(h))throw fail('CORRUPT_BLOB');
      return read(blobs,h);
    },{verify:true,signal});
  }
  async function prepare(id,val,expectedHash,parent=null){
    if(val===null)return {id,hash:null,parent};
    const prepared=await prepareValue(val,{signal});
    if(prepared.hash!==expectedHash)throw fail('CORRUPT_VALUE');
    for(const [hash,blob] of prepared.blobs){
      const existing=await read(blobs,hash);
      if(existing){if(await blobDigest(existing,{signal})!==hash)throw fail('CORRUPT_BLOB');}
      else await write(blobs,hash,blob,signal);
    }
    const stored=await json(values,prepared.hash);
    if(stored){if(await sha256(JSON.stringify(stored))!==prepared.hash)throw fail('CORRUPT_VALUE');}
    else await write(values,prepared.hash,JSON.stringify(prepared.data),signal);
    return {id,hash:prepared.hash,parent};
  }
  async function save(row){
    signal?.throwIfAborted();
    if(!validPath(row.path))throw fail('INVALID_PATH');
    await write(records,await sha256(row.path)+'.json',JSON.stringify(row),signal);
  }
  async function erase(path){
    await write(root,'gc.pending','1',signal);
    await save({format:1,path,erased:true});
  }
  const gcPending=async()=>Boolean(await read(root,'gc.pending'));
  // Only explicit erasures trigger a sweep; no eviction of retained history.
  async function collectGarbage(){
    const keepValues=new Set(),keepBlobs=new Set();
    for await(const path of paths()){
      const row=await manifest(path);
      for(const v of row?.versions??[])if(v.hash!==null)keepValues.add(v.hash);
    }
    for(const hash of keepValues){
      const data=await json(values,hash);
      if(!data||await sha256(JSON.stringify(data))!==hash)throw fail('CORRUPT_VALUE');
      blobRefs(data,keepBlobs);
    }
    for(const [dir,keep] of [[values,keepValues],[blobs,keepBlobs]]){
      for await(const name of dir.keys()){
        signal?.throwIfAborted();
        if(isStorageHash(name)&&!keep.has(name))await dir.removeEntry(name);
      }
    }
    if(await gcPending())await root.removeEntry('gc.pending');
  }
  return {storageId:marker.storageId,paths,manifest,value,prepare,save,erase,gcPending,collectGarbage};
}
