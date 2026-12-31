const binary=value=>{if(value instanceof ArrayBuffer)return new Uint8Array(value);if(ArrayBuffer.isView(value))return new Uint8Array(value.buffer,value.byteOffset,value.byteLength);throw new TypeError('Binary chunk required');};
// Browser-safe data-plane primitives. Consumers pull; no unbounded intermediary queue.
export async function* readChunks(source,{signal}={}){
 const stream=source instanceof Blob?source.stream():source;
 if(!stream?.getReader)throw new TypeError('ReadableStream or Blob required');
 const reader=stream.getReader(),abort=()=>{void reader.cancel(signal.reason).catch(()=>{});};
 signal?.addEventListener('abort',abort,{once:true});
 try{while(true){signal?.throwIfAborted();const {done,value}=await reader.read();signal?.throwIfAborted();if(done)return;yield binary(value);}}
 finally{signal?.removeEventListener('abort',abort);void reader.cancel().catch(()=>{});reader.releaseLock();}
}
export async function pipeData(source,destination,{signal,onProgress=()=>{}}={}){
 let bytes=0;
 if(!destination?.getWriter)throw new TypeError('WritableStream required');
 const writer=destination.getWriter(),abort=()=>{void writer.abort(signal.reason).catch(()=>{});};
 signal?.addEventListener('abort',abort,{once:true});
 try{signal?.throwIfAborted();for await(const value of readChunks(source,{signal})){await writer.write(value);signal?.throwIfAborted();bytes+=value.byteLength;onProgress(bytes);}await writer.close();}
 catch(e){await writer.abort(e).catch(()=>{});throw e;}
 finally{signal?.removeEventListener('abort',abort);writer.releaseLock();}
 return bytes;
}
const encoder=new TextEncoder();
export async function sha256(value){
 const bytes=typeof value==='string'?encoder.encode(value):value;
 return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),v=>v.toString(16).padStart(2,'0')).join('');
}
// Fixed block boundaries form a versioned content digest (not a raw-file SHA-256).
export async function blobDigest(blob,{signal,onProgress=()=>{}}={}){
 const parts=[],size=1024*1024;
 for(let at=0;at<blob.size;at+=size){signal?.throwIfAborted();parts.push(await sha256(await blob.slice(at,at+size).arrayBuffer()));onProgress(Math.min(at+size,blob.size),blob.size);}
 return sha256(JSON.stringify(['cc-blob-v1',blob.size,parts]));
}
