// Chat attachment identity is independent of its mutable name and room placement.
// The attachment record is metadata; the managed MAIN is the authoritative content.
import {textRange} from '../data/document-range.mjs';

const pathOf=file=>'cluster/local/documents/attachments/'+encodeURIComponent(String(file.id));
const fail=code=>Object.assign(Error(code),{code});
const missing=e=>e?.code==='FILE_NOT_FOUND';
export function createAttachmentDocuments(documents,{onEvent=()=>{}}={}){
 async function lookup(file){
  if(file.documentPath&&file.documentPath!==pathOf(file))throw fail('INVALID_DOCUMENT_PATH');
  try{const info=await documents.info(pathOf(file));if(info.deletedAt!=null)throw fail('FILE_DELETED');return info;}
  catch(e){if(missing(e)&&!file.documentPath)return null;throw e;}
 }
 async function materialize(file){
  if(!file?.id||(!file.documentPath&&!/\.(md|markdown|mdown|mkd|mkdn|mdtxt)(?:\.txt)?$/i.test(file.name??'')&&!/markdown/i.test(file.file?.type??'')))return file;
  const info=await lookup(file);if(!info)return file;
  const {size}=await documents.stat(pathOf(file),info.main);
  const {file:original,...metadata}=file;
  return {...metadata,documentPath:pathOf(file),size,mime:'text/markdown',lastModified:original?.lastModified??file.lastModified??0};
 }
 async function open(file,{signal}={}){
  const started=Date.now(),path=pathOf(file);
  let info=await lookup(file);
  if(!info){
   if(!(file.file instanceof Blob))throw fail('MISSING_DATA');
   try{await documents.create(path,file.file,{signal,readOnly:true});}catch(e){if(e.code!=='FILE_EXISTS')throw e;}
   info=await lookup(file);
  }
  signal?.throwIfAborted();
  const member=info.main;
  const log=(event,outcome='ok')=>{try{onEvent('viewer.document.'+event,{outcome,durationMs:Date.now()-started});}catch{}};
  log('open');
  let closed=false,selected=member,identity=null,claimed=false;
  const check=()=>{if(closed)throw fail('VIEWER_CLOSED');};
  const call=(method,...args)=>{check();return documents[method](path,selected,...args);};
  const handle={
   info:()=>{check();return documents.info(path);},
   get member(){return selected;},
   async select(id){check();await handle.release();selected=id;identity=null;return handle.status();},
   read:options=>call('readWindow',options),
   async status(){return identity=await call('status');},
   async request(){claimed=true;return identity=await call('request');},
   async advance(id){return identity=await call('advance',id);},
   async reject(id){return identity=await call('reject',id);},
   async sub(head){check();await handle.release();const result=await documents.createSub(path,selected,head);selected=result.member;claimed=true;return handle.status();},
   async release(){check();if(!claimed)return identity;const state=await handle.status();if(state.status==='EDITING'&&state.mode!=='long')identity=await call('release',state.epoch);else if(state.role==='requester'&&state.status==='PENDING')identity=await call('cancel',state.requestId);claimed=false;return identity;},
   stage:(epoch,page,text)=>call('stageWindow',epoch,page,text),
   async commit(epoch,revision){const result=await call('commit',epoch,revision);log('commit',result.dirty?'partial':'ok');return result;},
   copyTo:(sink,options)=>call('copyTo',null,sink,options),
   async currentFile(){check();return materialize({...file,documentPath:path});},
   subscribe(fn){check();return documents.subscribe(p=>{if(p===path&&!closed)fn();});},
   async close(){if(closed)return;try{await handle.release();}finally{closed=true;log('close');}}
  };
  return handle;
 }
 async function blob(file){
  const info=await lookup(file);if(!info){if(file.file instanceof Blob)return file.file;throw fail('MISSING_DATA');}
  return (await documents.read(pathOf(file),info.main)).blob;
 }
 return {open,materialize,blob};
}
// Read-only fallback for a non-persistent host, with the same bounded range contract.
export function previewAttachment(file){
 const blob=file.file;
 return {read:({start=0,end,signal}={})=>textRange({readBlobRange:async(_,range)=>blob.slice(range.start,range.end)},{key:'preview',manifest:{size:blob.size}},{start,end,signal}),copyTo:async(sink)=>{for(let at=0;at<blob.size;at+=128000)await sink.write(blob.slice(at,at+128000));},close:async()=>{}};
}
