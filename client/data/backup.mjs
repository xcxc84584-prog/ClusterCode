// Portable projected version graph. No base64 or whole-payload ArrayBuffer.
import {storagePath,isStorageHash} from '../../contracts/public/storage-apis.mjs';
import {sha256,blobDigest} from './stream.mjs';
import {revision,verifyRevision,blobRefs,applyChanges} from './version.mjs';
const bad=code=>Object.assign(Error(code),{code});
const magic='CCB1';
const encoder=new TextEncoder(),decoder=new TextDecoder('utf-8',{fatal:true});
export const backupFormat=Object.freeze({maxManifestBytes:16*1024*1024,maxSelections:200});
const check=(condition,code='INVALID_BACKUP')=>{if(!condition)throw bad(code);};
const cancelled=signal=>signal?.throwIfAborted();
// Room-level closure avoids restoring a message without its owner or attachments.
export function backupSelection(paths){
 check(Array.isArray(paths)&&paths.length>0&&paths.length<=backupFormat.maxSelections,'INVALID_PATH');
 const selectors=new Set();
 for(const path of paths){
  const key=storagePath(path,{root:true}),parts=key.split('/');
  if(!key){selectors.add('');continue;}
  if(parts[0]==='chat'&&parts.length>1||parts[0]==='agents'&&parts.length===2){
   const room=parts[1];selectors.add('chat/'+room+'/');if(room!=='~draft')selectors.add('agents/'+room);continue;
  }
  if(key==='chat'||key==='agents'){selectors.add('chat/');selectors.add('agents/');continue;}
  selectors.add(key+(path.endsWith('/')?'/':''));
 }
 const all=[...selectors].sort();
 const result=all.filter((key,i)=>!all.slice(0,i).some(p=>p===''||p.endsWith('/')&&key.startsWith(p)));check(result.length<=backupFormat.maxSelections,'INVALID_PATH');return result;
}
export const selectBackupPath=(selectors,path)=>selectors.some(p=>p===''||p.endsWith('/')?path.startsWith(p):path===p);

// Exact dependency-closed selection plan (does not silently expand a single chat
// message/attachment to the entire room). Returns added dependencies with reasons.
export async function planBackupSelection(paths,{refs=new Map(),readValue=async()=>null,resolver=null,exact=true,signal}={}){
  check(Array.isArray(paths)&&paths.length>0&&paths.length<=backupFormat.maxSelections,'INVALID_PATH');
  if(!exact){
    const selectors=backupSelection(paths);
    return {selectors,requested:paths,expansions:[],scope:'room-closure'};
  }
  const selectors=new Set();
  const expansions=[];
  const addExpansion=(path,reason)=>{
    if(!selectors.has(path)){
      selectors.add(path);
      expansions.push({path:'virtual path/'+path,reason});
    }
  };
  for(const raw of paths){
    cancelled(signal);
    const resolved=resolver?resolver.resolve(raw,{root:true}):null;
    const key=resolved?resolved.replace(/\/$/,''):storagePath(raw,{root:true});
    const trailing=raw.endsWith('/');
    if(!key){selectors.add('');continue;}
    const parts=key.split('/');
    if(parts[0]==='chat'&&parts.length>=2){
      const room=parts[1];
      if(trailing||parts.length===2){
        selectors.add('chat/'+room+'/');
        if(room!=='~draft')addExpansion('agents/'+room,'owning-agent');
        continue;
      }
      if(parts[2]==='messages'&&parts.length===4){
        selectors.add(key);
        if(room!=='~draft')addExpansion('agents/'+room,'owning-agent');
        const hash=refs.get(key);
        if(hash){
          const msg=await readValue(hash,false,signal);
          for(const fid of msg?.files??[]){
            addExpansion('chat/'+room+'/files/'+encodeURIComponent(fid),'message-attachment');
          }
        }
        continue;
      }
      if(parts[2]==='files'&&parts.length===4){
        const fid=decodeURIComponent(parts[3]);
        selectors.add(key);
        if(room!=='~draft')addExpansion('agents/'+room,'owning-agent');
        for(const [k,h] of refs){
          if(!k.startsWith('chat/'+room+'/messages/'))continue;
          const msg=await readValue(h,false,signal);
          if(msg?.files?.includes(fid)){
            addExpansion(k,'owning-message');
            break;
          }
        }
        continue;
      }
      if(parts[2]==='draft'){
        selectors.add(key);
        if(room!=='~draft')addExpansion('agents/'+room,'owning-agent');
        continue;
      }
    }
    if(parts[0]==='agents'&&parts.length===2&&!trailing){
      selectors.add(key);
      continue;
    }
    selectors.add(key+(trailing?'/':''));
  }
  const all=[...selectors].sort();
  const result=all.filter((key,i)=>!all.slice(0,i).some(p=>p===''||p.endsWith('/')&&key.startsWith(p)));
  check(result.length<=backupFormat.maxSelections*2,'INVALID_PATH');
  return {selectors:result,requested:paths,expansions,scope:'exact-closure'};
}

function verifyCoverage(selectors,keys){
  for(const p of selectors){
    if(keys.some(k=>selectBackupPath([p],k)))continue;
    const pair=p==='chat/'?'agents/':p==='agents/'?'chat/':p.startsWith('chat/')&&p.endsWith('/')&&p.split('/').length===3?'agents/'+p.slice(5,-1):p.startsWith('agents/')?'chat/'+p.slice(7)+'/':null;
    check(pair&&selectors.includes(pair)&&keys.some(k=>selectBackupPath([pair],k)),'FILE_NOT_FOUND');
  }
}
const portablePath=(key)=>{check(typeof key==='string'&&storagePath('virtual path/'+key)===key);return key;};
function validateEncoded(data){
 let count=0;const visit=(n,depth)=>{
  check(depth<=64&&++count<=100000&&Array.isArray(n)&&typeof n[0]==='string','CORRUPT_VALUE');
  const [tag,v,type,name,modified]=n;
  if(tag==='undefined'||tag==='negative-zero'){check(n.length===1);return;}
  if(tag==='scalar'){check(n.length===2&&(v===null||typeof v==='string'||typeof v==='boolean'||typeof v==='number'&&Number.isFinite(v)));return;}
  if(tag==='blob'){check(n.length===5&&isStorageHash(v)&&typeof type==='string'&&(name===null||typeof name==='string')&&(modified===null||Number.isFinite(modified)));return;}
  check(n.length===2&&Array.isArray(v)&&(tag==='object'||tag==='array'));
  if(tag==='array'){for(const child of v)visit(child,depth+1);return;}
  let previous=null;for(const row of v){check(Array.isArray(row)&&row.length===2&&typeof row[0]==='string'&&(previous===null||row[0]>previous));previous=row[0];visit(row[1],depth+1);}
 };visit(data,0);
}
async function project(meta,load,selectors,signal){
 const mapped=new Map([[null,null]]),nodes=[],values=new Set(),matched=new Set();let metadataBytes=0;
 for(const branch of Object.values(meta.branches)){
  const chain=[],seen=new Set();let at=branch.head;
  while(!mapped.has(at)){cancelled(signal);check(!seen.has(at),'CORRUPT_CHAIN');seen.add(at);
   const n=await load(at);check(n?.hash===at&&await verifyRevision(n),'CORRUPT_VERSION');chain.push({...n,changes:n.changes.filter(c=>selectBackupPath(selectors,c.key))});at=n.parent;}
  while(chain.length){cancelled(signal);const n=chain.pop(),changes=n.changes;
   for(const c of changes){portablePath(c.key);matched.add(c.key);if(c.before)values.add(c.before);if(c.after)values.add(c.after);}
   const parent=mapped.get(n.parent);
   if(!changes.length){mapped.set(n.hash,parent);continue;}
   const projected=await revision(parent,changes,{time:n.time,nonce:n.nonce,branch:n.branch});metadataBytes+=encoder.encode(JSON.stringify(projected)).length;check(metadataBytes<=backupFormat.maxManifestBytes,'BACKUP_MANIFEST_LIMIT');nodes.push(projected);mapped.set(n.hash,projected.hash);
  }
 }
 check(matched.size>0,'FILE_NOT_FOUND');verifyCoverage(selectors,[...matched]);
 return {nodes,values,metadataBytes,branches:Object.entries(meta.branches).map(([id,b])=>({id,head:mapped.get(b.head),state:b.state})),main:meta.main};
}
export async function createBackup({meta,load,get,selectors,signal,onProgress=()=>{}}){
 const graph=await project(meta,load,selectors,signal),values=[],blobs=[],blobKeys=new Set(),payload=[];
 for(const hash of graph.values){cancelled(signal);const data=await get('values',hash);check(data&&await sha256(JSON.stringify(data))===hash,'CORRUPT_VALUE');graph.metadataBytes+=encoder.encode(JSON.stringify(data)).length;check(graph.metadataBytes<=backupFormat.maxManifestBytes,'BACKUP_MANIFEST_LIMIT');blobRefs(data,blobKeys);values.push([hash,data]);}
 let bytes=0;
 for(const hash of blobKeys){cancelled(signal);const blob=await get('blobs',hash);check(blob instanceof Blob&&await blobDigest(blob,{signal})===hash,'CORRUPT_BLOB');blobs.push({hash,size:blob.size});payload.push(blob);bytes+=blob.size;onProgress(bytes);}
 const manifest={format:magic,selectors,nodes:graph.nodes,branches:graph.branches,main:graph.main,values,blobs};
 const header=encoder.encode(JSON.stringify(manifest));check(header.length<=backupFormat.maxManifestBytes,'BACKUP_MANIFEST_LIMIT');
 const length=new Uint8Array(4);new DataView(length.buffer).setUint32(0,header.length);
 return {file:new Blob([magic,length,header,...payload],{type:'application/octet-stream'}),versions:graph.nodes.length,paths:selectors.map(p=>'virtual path/'+p),blobs:blobs.length};
}
export async function readBackup(file,{signal,onProgress=()=>{}}={}){
 cancelled(signal);check(file instanceof Blob&&file.size>=8);
 const prefix=new Uint8Array(await file.slice(0,8).arrayBuffer());check(decoder.decode(prefix.slice(0,4))===magic);
 const length=new DataView(prefix.buffer).getUint32(4);check(length>0&&length<=backupFormat.maxManifestBytes&&8+length<=file.size);
 const raw=new Uint8Array(await file.slice(8,8+length).arrayBuffer()),m=JSON.parse(decoder.decode(raw));
 check(m.format===magic&&Array.isArray(m.selectors)&&Array.isArray(m.nodes)&&Array.isArray(m.branches)&&Array.isArray(m.values)&&Array.isArray(m.blobs));
 check(m.selectors.length>0&&m.selectors.length<=backupFormat.maxSelections*2);
  // Input is already a dependency-closed, normalized selection (exact or room-closure).
  check(m.selectors.every(p=>p===''||storagePath('virtual path/'+p,{root:true})===p.replace(/\/$/,'')),'INVALID_PATH');
  const sortedUnique=[...new Set(m.selectors)].sort();
  check(JSON.stringify(sortedUnique)===JSON.stringify(m.selectors),'INVALID_BACKUP');
 const values=new Map(),blobs=new Map(),requiredBlobs=new Set(),usedValues=new Set();
 let offset=8+length;
 for(const {hash,size} of m.blobs){cancelled(signal);check(isStorageHash(hash)&&!blobs.has(hash)&&Number.isSafeInteger(size)&&size>=0&&size<=file.size-offset);
  const blob=file.slice(offset,offset+size);check(await blobDigest(blob,{signal})===hash,'CORRUPT_BLOB');blobs.set(hash,blob);offset+=size;onProgress(offset,file.size);
 }
 check(offset===file.size);
 for(const row of m.values){cancelled(signal);check(Array.isArray(row)&&row.length===2);
  const [hash,data]=row;check(isStorageHash(hash)&&!values.has(hash)&&await sha256(JSON.stringify(data))===hash,'CORRUPT_VALUE');
  validateEncoded(data);blobRefs(data,requiredBlobs);values.set(hash,data);
 }
 check(requiredBlobs.size===blobs.size&&[...requiredBlobs].every(h=>blobs.has(h)));
 const nodes=new Map(),children=new Map(),refs=new Map(),matched=new Set();
 for(const n of m.nodes){cancelled(signal);check(isStorageHash(n.hash)&&!nodes.has(n.hash)&&(n.parent===null||nodes.has(n.parent))&&Number.isSafeInteger(n.time)&&n.time>=0&&n.time<=8640000000000000&&typeof n.nonce==='string'&&typeof n.branch==='string'&&Array.isArray(n.changes)&&n.changes.length>0&&await verifyRevision(n),'CORRUPT_VERSION');
  const seen=new Set();for(const c of n.changes){check(portablePath(c.key)&&selectBackupPath(m.selectors,c.key)&&!seen.has(c.key)&&c.before!==c.after);seen.add(c.key);matched.add(c.key);
   for(const hash of [c.before,c.after])if(hash!==null){check(values.has(hash),'CORRUPT_VALUE');usedValues.add(hash);}}
  nodes.set(n.hash,n);const list=children.get(n.parent)??[];list.push(n);children.set(n.parent,list);
 }
 check(usedValues.size===values.size&&nodes.size>0);verifyCoverage(m.selectors,[...matched]);
 // Walk each edge once, using reversible deltas, not a snapshot for every node.
 const walk=[{items:children.get(null)??[],i:0,node:null}];
 while(walk.length){cancelled(signal);const f=walk.at(-1);if(f.i===f.items.length){if(f.node)applyChanges(refs,f.node.changes,true);walk.pop();continue;}
  const n=f.items[f.i++];applyChanges(refs,n.changes);walk.push({items:children.get(n.hash)??[],i:0,node:n});}
 const ids=new Set(),reachable=new Set();
 for(const b of m.branches){check(typeof b.id==='string'&&b.id.length>0&&b.id.length<=256&&!ids.has(b.id)&&['MAIN','ACTIVE','ARCHIVED'].includes(b.state));ids.add(b.id);let at=b.head;
  check(at===null||nodes.has(at));while(at!==null&&!reachable.has(at)){reachable.add(at);at=nodes.get(at).parent;}}
 check(reachable.size===nodes.size&&m.branches.filter(b=>b.state==='MAIN').length===1&&m.branches.some(b=>b.id===m.main&&b.state==='MAIN'));
 return {manifest:m,values,blobs,hash:await sha256(raw)};
}
