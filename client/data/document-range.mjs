import {prepareBlockTree,spliceBlockTree,treeKey,verifyBlockTree,checkTreeKey} from './block-tree.mjs';
import {sha256} from './stream.mjs';
import {storageProtocolConstants} from '../../contracts/public/iam-policy.mjs';

export const WINDOW_BYTES=storageProtocolConstants.WINDOW_BYTES,MAX_WINDOW_BYTES=storageProtocolConstants.MAX_WINDOW_BYTES;
const fail=code=>Object.assign(Error(code),{code});
const encode=new TextEncoder(),decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
const normalize=text=>text.replace(/\r\n?/g,'\n');
const cont=b=>(b&192)===128;
export async function treeValue(tree){
 const key=await treeKey(tree.manifest),data=['tree-blob',key,tree.manifest.type,tree.manifest.size];
 return {hash:await sha256(JSON.stringify(data)),data,tree:{...tree,key}};
}
export async function createDocumentTree(source,{signal}={}){
 const blob=source instanceof Blob?source.slice(0,source.size,'text/plain'):new Blob([String(source)],{type:'text/plain'});
 // Validate UTF-8 incrementally (including split code points), without
 // concatenating the imported file into a JS string or ArrayBuffer.
 const check=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
 for(let at=0;at<blob.size;at+=WINDOW_BYTES){signal?.throwIfAborted();try{check.decode(await blob.slice(at,at+WINDOW_BYTES).arrayBuffer(),{stream:true});}catch{throw fail('INVALID_UTF8');}}
 try{check.decode();}catch{throw fail('INVALID_UTF8');}return treeValue(await prepareBlockTree(blob,{signal}));
}
export async function documentRef(it,value,{rangeOnly=false}={}){
 const data=await it.get('values',value);
 if(!data||await sha256(JSON.stringify(data))!==value||!['blob','tree-blob'].includes(data[0]))throw fail('CORRUPT_VALUE');
 const manifest=await it.blobManifest(data[1]);if(rangeOnly&&data[1].startsWith('tree:'))await checkTreeKey(data[1],manifest);else await verifyBlockTree(manifest);
 if(data[0]==='tree-blob'&&(data[3]!==manifest.size||data[2]!==manifest.type))throw fail('CORRUPT_VALUE');
 return {value,key:data[1],manifest};
}
export async function textRange(it,ref,{start=0,end,limit=WINDOW_BYTES,signal}={}){
 const size=ref.manifest.size;
 if(!Number.isSafeInteger(start)||start<0||start>size||!Number.isSafeInteger(limit)||limit<1||limit>MAX_WINDOW_BYTES)throw fail('INVALID_RANGE');
 end=end===undefined?Math.min(size,start+limit):end;
 if(!Number.isSafeInteger(end)||end<start||end>size||end-start>MAX_WINDOW_BYTES)throw fail('INVALID_RANGE');
 if(start===end&&size===start)return {start,end,size,text:''};
 const low=Math.max(0,start-3),high=Math.min(size,end+3),blob=await it.readBlobRange(ref.key,{start:low,end:high,signal});
 if(!(blob instanceof Blob))throw fail('MISSING_DATA');const a=new Uint8Array(await blob.arrayBuffer());
 let left=start-low,right=end-low;
 while(left>0&&cont(a[left]))left--;
 while(right>left&&cont(a[right]))right--;
 if(left>0&&a[left]===10&&a[left-1]===13)left--;
 if(right>left&&a[right]===10&&a[right-1]===13)right--;
 // Only for a tiny requested range ending inside its first code point.
 if(right===left&&end>start){right=Math.min(a.length,left+1);while(right<a.length&&cont(a[right]))right++;if(a[right]===10&&a[right-1]===13)right++;}
 return {start:low+left,end:low+right,size,text:decoder.decode(a.subarray(left,right))};
}
// Find the minimal edit against the browser's normalized textarea content.
// Map the changed range back to exact source UTF-8 offsets, preserving
// unchanged CRLF, lone CR, BOM and supplementary code points.
export function windowPatch(raw,next){
 const old=normalize(raw);next=normalize(String(next));if(next.isWellFormed&&!next.isWellFormed())throw fail('INVALID_UTF8');
 if(old===next)return null;
 let a=0,z=0;while(a<old.length&&a<next.length&&old[a]===next[a])a++;
 const lowSurrogate=(s,i)=>i<s.length&&s.charCodeAt(i)>=0xDC00&&s.charCodeAt(i)<=0xDFFF;
 while(a>0&&(lowSurrogate(old,a)||lowSurrogate(next,a)))a--;
 while(z<old.length-a&&z<next.length-a&&old[old.length-1-z]===next[next.length-1-z])z++;
 while(z>0&&(lowSurrogate(old,old.length-z)||lowSurrogate(next,next.length-z)))z--;
 function rawIndex(index){let n=0,r=0;while(n<index){if(raw[r]==='\r'&&raw[r+1]==='\n')r++;r++;n++;}return r;}
 const from=rawIndex(a),to=rawIndex(old.length-z);
 const style=raw.includes('\r\n')?'\r\n':raw.includes('\r')?'\r':'\n';
 const insert=next.slice(a,next.length-z).replace(/\n/g,style);
 const start=encode.encode(raw.slice(0,from)).byteLength,end=start+encode.encode(raw.slice(from,to)).byteLength;
 return {start,end,insert:new Blob([insert],{type:'text/plain'})};
}
export async function patchDocumentTree(ref,start,end,insert,{signal}={}){
 return treeValue(await spliceBlockTree(ref.manifest,start,end,insert,{signal}));
}
