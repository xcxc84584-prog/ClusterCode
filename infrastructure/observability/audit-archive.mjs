import {mkdir,appendFile,open} from 'node:fs/promises';
import {join} from 'node:path';
import {gzip,gunzip} from 'node:zlib';
import {promisify} from 'node:util';
import {createHash} from 'node:crypto';
import {HOUR,filters,pageLimit,range,fingerprint,parseCursor,encodeCursor} from './audit-query.mjs';
import {fail} from '../../contracts/primitives.mjs';

const zip=promisify(gzip),unzip=promisify(gunzip);
const hash=raw=>createHash('sha256').update(raw).digest('hex');
const maxFrame=4*1024*1024,readBlock=64*1024,maxScanned=256,maxHours=48,maxRead=4*1024*1024;
const occurrence=new Set(['ts','traceId','id','durationMs','seq','sessionId']);
const hourName=hour=>new Date(hour*HOUR).toISOString().slice(0,13)+'.jsonl';

// Every occurrence keeps its original values. Only the identical body is interned;
// measurements and request IDs are never coalesced or discarded.
export async function encodeBatch(rows,created){
  const dictionary=[],index=new Map(),events=[];
  for(const row of rows){
    const body={},meta={};
    for(const key of Object.keys(row).sort())Object.defineProperty(occurrence.has(key)?meta:body,key,{value:row[key],enumerable:true});
    const text=JSON.stringify(body);let id=index.get(text);
    if(id===undefined){id=dictionary.length;index.set(text,id);dictionary.push(body);}
    events.push([id,meta]);
  }
  const raw=JSON.stringify({dictionary,events}),compressed=await zip(raw);
  const digest=hash(raw);
  const plain=JSON.stringify({v:1,created,digest,encoding:'dict',data:JSON.parse(raw)});
  const packed=JSON.stringify({v:1,created,digest,encoding:'gzip-dict',data:compressed.toString('base64')});
  return {line:(Buffer.byteLength(packed)<Buffer.byteLength(plain)?packed:plain)+'\n',unique:dictionary.length};
}
export async function decodeBatch(line){
  const frame=JSON.parse(line);
  if(frame.v!==1||!Number.isSafeInteger(frame.created))throw Error('Invalid frame');
  const data=frame.encoding==='dict'?frame.data:frame.encoding==='gzip-dict'?JSON.parse(await unzip(Buffer.from(frame.data,'base64'),{maxOutputLength:maxFrame})):null;
  if(!data||frame.digest!==hash(JSON.stringify(data)))throw Error('Audit checksum mismatch');
  if(!Array.isArray(data?.dictionary)||!Array.isArray(data.events)||data.events.length>128||data.dictionary.length>128)throw Error('Invalid frame');
  return {created:frame.created,rows:data.events.map(([id,meta])=>{
    if(!Number.isSafeInteger(id)||!Object.hasOwn(data.dictionary,id)||!meta||typeof meta!=='object')throw Error('Invalid occurrence');
    return {...data.dictionary[id],...meta};
  })};
}
// Find the preceding line without loading the entire hourly file. Blank
// separators isolate an interrupted append from its successor.
async function previousLine(file,end){
  let pos=end,parts=[],bytes=0;
  while(pos>0){
    const size=Math.min(pos,readBlock),start=pos-size,b=Buffer.alloc(size);
    const result=await file.read(b,0,size,start);
    if(result.bytesRead!==size)throw Error('Audit file changed while reading');
    const i=b.lastIndexOf(10, size-1);
    if(i>=0){const tail=b.subarray(i+1);if(tail.length)parts.unshift(tail);return {line:Buffer.concat(parts).toString('utf8'),next:start+i,bytes:bytes+size};}
    parts.unshift(b);bytes+=size;pos=start;
    if(bytes>maxFrame)throw Error('Oversize audit frame');
  }
  return {line:Buffer.concat(parts).toString('utf8'),next:0,bytes};
}
export function createAuditArchive(root,{now=Date.now}={}){
  const dir=join(root,'audit-v2');
  const counters={batches:0,originalBytes:0,storedBytes:0,occurrences:0,uniqueBodies:0};
  let latest=0,activeQueries=0;
  async function append(chunk){
    const groups=new Map();
    for(const line of chunk.trimEnd().split('\n')){
      const row=JSON.parse(line),time=Date.parse(row.ts);
      if(!Number.isFinite(time)||time<0)throw Error('Invalid audit timestamp');
      const hour=Math.floor(time/HOUR);
      if(!groups.has(hour))groups.set(hour,[]);
      groups.get(hour).push(row);
    }
    await mkdir(dir,{recursive:true,mode:0o700});
    let persisted=0,failed=0,writeErrors=0;
    for(const [hour,rows] of groups){
      try{
      const created=Math.max(now(),latest+1);latest=created;
      const frame=await encodeBatch(rows,created),payload='\n'+frame.line;
      await appendFile(join(dir,hourName(hour)),payload,{mode:0o600});
      counters.batches++;counters.occurrences+=rows.length;counters.uniqueBodies+=frame.unique;
      counters.originalBytes+=rows.reduce((n,r)=>n+Buffer.byteLength(JSON.stringify(r))+1,0);
      counters.storedBytes+=Buffer.byteLength(payload);persisted+=rows.length;
      }catch{failed+=rows.length;writeErrors++;}
    }
    return {persisted,failed,writeErrors};
  }
  async function query(args={},context={}){
    if(activeQueries>=4)fail('BACKPRESSURE','Audit query workers are busy.');
    activeQueries++;
    try{
      const limit=pageLimit(args.limit),match=filters(args),sig=fingerprint(args),legacy=args.legacy===true;
      const initial=args.cursor?parseCursor(args.cursor,sig):null;
      const span=initial??range(args,now());
      let {start,end}=span,hour=initial?.hour??Math.floor((end-1)/HOUR),offset=initial?.offset??null,skip=initial?.skip??0;
      const cutoff=initial?.cutoff??Math.max(now(),latest),first=Math.floor(start/HOUR);
      if(!initial)latest=Math.max(latest,cutoff);
      const items=[];let scanned=0,hours=0,bytesRead=0,corruptFrames=0,done=false;
      const cursor=()=>encodeCursor({v:1,sig,start,end,hour,offset,skip,cutoff});
      while(hour>=first&&items.length<limit&&scanned<maxScanned&&hours<maxHours&&bytesRead<maxRead){
        if(context.signal?.aborted)fail('CANCELLED','Audit query cancelled.');
        hours++;
        let file;
        try{file=await open(legacy?join(root,'audit.jsonl'):join(dir,hourName(hour)),'r');}
        catch(e){if(e.code!=='ENOENT')throw e;}
        if(file){
          try{
            const size=(await file.stat()).size;
            if(offset===null)offset=size;
            if(offset>size)fail('STALE_CURSOR','Audit file was truncated.');
            while(offset>0&&items.length<limit&&scanned<maxScanned&&bytesRead<maxRead){
              if(context.signal?.aborted)fail('CANCELLED','Audit query cancelled.');
              const frameOffset=offset,line=await previousLine(file,offset);bytesRead+=line.bytes;
              if(!line.line){offset=line.next;skip=0;continue;}
              scanned++;
              let batch;
              try{batch=legacy?{created:0,rows:[JSON.parse(line.line)]}:await decodeBatch(line.line);if(batch.rows.some(r=>!r||typeof r!=='object'||Array.isArray(r)||typeof r.ts!=='string'||!Number.isFinite(Date.parse(r.ts))))throw Error('Invalid audit event');}
              catch{corruptFrames++;offset=line.next;skip=0;continue;}
              if(batch.created>cutoff){offset=line.next;skip=0;continue;}
              if(skip>batch.rows.length)fail('INVALID_CURSOR','Invalid occurrence offset.');
              for(let i=batch.rows.length-1-skip;i>=0;i--){
                skip++;
                const row=batch.rows[i],ts=Date.parse(row.ts);
                if(ts>=start&&ts<end&&match(row))items.push(row);
                if(items.length===limit)break;
              }
              if(skip>=batch.rows.length){offset=line.next;skip=0;}else{offset=frameOffset;break;}
            }
          }finally{await file.close();}
        }else if(offset!==null)fail('STALE_CURSOR','Audit file no longer exists.');
        if(!file||offset===0){
          if(legacy){done=true;break;}
          hour--;offset=null;skip=0;
        }else break;
      }
      return {source:legacy?'legacy-jsonl':'archive',from:new Date(start).toISOString(),to:new Date(end).toISOString(),items,nextCursor:done||hour<first?null:cursor(),scan:{frames:scanned,hours,bytesRead,corruptFrames}};
    }finally{activeQueries--;}
  }
  return {append,query,stats:()=>({...counters,activeQueries})};
}
