// Standalone browser-side ZIP32 writer, adapted from Chat history-zip.mjs.
// Only selected native files; no runtime dependencies.
const encoder = new TextEncoder();
const MAX_BYTES = 100 * 1024 * 1024;
const MAX_ENTRIES = 10_000;
const crcTable = Uint32Array.from({length: 256}, (_, value) => {
 for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
 return value;
});
const failure = code => Object.assign(new Error(code), {code});
const limited = () => failure('CHAT_HISTORY_ZIP_TOO_LARGE');
const corrupt = () => failure('CHAT_HISTORY_ZIP_INVALID_DATA');
function header(type, name, crc, size, offset) {
 const local = type === 'local', start = local ? 30 : 46;
 const result = new Uint8Array(start + name.length);
 const v = new DataView(result.buffer);
 v.setUint32(0, local ? 0x04034b50 : 0x02014b50, true);
 v.setUint16(4, 20, true);
 if (!local) v.setUint16(6, 20, true);
 const shift = local ? 0 : 2;
 v.setUint16(6 + shift, 0x800, true); // UTF-8
 v.setUint16(12 + shift, 0x21, true); // 1980-01-01; real timestamps live in metadata
 v.setUint32(14 + shift, crc, true);
 v.setUint32(18 + shift, size, true);
 v.setUint32(22 + shift, size, true);
 v.setUint16(26 + shift, name.length, true);
 if (!local) v.setUint32(42, offset, true);
 result.set(name, start);
 return result;
}

function writer(maxBytes, signal) {
 const local = [], central = [];
 let offset = 0, directoryBytes = 0;
 return {
  async add(name, size, chunks) {
   const path = encoder.encode(name);
   if (central.length >= MAX_ENTRIES || path.length > 65535 ||
     offset + directoryBytes + 76 + path.length * 2 + size + 22 > maxBytes) throw limited();
   let crc = 0xffffffff, received = 0, work = 0;
   const parts = [];
   for await (const bytes of chunks) {
    received += bytes.length;
    if (received > size) throw corrupt();
    signal?.throwIfAborted();
    for (let offset = 0; offset < bytes.length; offset += 256 * 1024) {
     const end = Math.min(bytes.length, offset + 256 * 1024);
     for (let i = offset; i < end; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]) & 255];
     work += end - offset;
     if (work >= 2 * 1024 * 1024) {
      await new Promise(resolve => setTimeout(resolve, 0));
      signal?.throwIfAborted();
      work = 0;
     }
    }
    parts.push(new Blob([bytes]));
   }
   if (received !== size) throw corrupt();
   const entry = header('local', path, (~crc) >>> 0, size, offset);
   const record = header('central', path, (~crc) >>> 0, size, offset);
   local.push(new Blob([entry, ...parts]));
   central.push(record);
   offset += entry.length + size;
   directoryBytes += record.length;
  },
  finish() {
   const end = new Uint8Array(22), d = new DataView(end.buffer);
   d.setUint32(0, 0x06054b50, true);
   d.setUint16(8, central.length, true);
   d.setUint16(10, central.length, true);
   d.setUint32(12, directoryBytes, true);
   d.setUint32(16, offset, true);
   return new Blob([...local, ...central, end], {type: 'application/zip'});
  },
 };
}

export function nativeFileNames(names) {
 const used=new Set(), nextSuffix=new Map();
 return names.map(value=>{
  const clean=String(value).normalize('NFC').replace(/[<>:"/\\|?*%\p{Cc}\p{Cf}]/gu,'_')
   .replace(/^[. ]+|[. ]+$/g,'')||'file';
  const dot=clean.lastIndexOf('.');
  const ext=dot>0&&clean.length-dot<=32?clean.slice(dot):'';
  const stem=ext?clean.slice(0,dot):clean;
  const base=/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(stem)?'_'+stem:stem;
  const prefix = Array.from(base).slice(0, 100 - ext.length);
  const first = prefix.join('') + ext;
  const firstKey = first.toLowerCase();
  if (!used.has(firstKey)) {
   used.add(firstKey);
   return first;
  }
  // Only share a cursor when suffix truncation produces the same candidates.
  const group = JSON.stringify([prefix.map(ch => ch.toLowerCase()), ext.toLowerCase()]);
  let i = nextSuffix.get(group) ?? 2;
  while (true) {
   const suffix = ' ('+i+')';
   const name = prefix.slice(0, 100 - ext.length - suffix.length).join('') + suffix + ext;
   const key = name.toLowerCase();
   i++;
   if (!used.has(key)) {
    used.add(key);
    nextSuffix.set(group, i);
    return name;
   }
  }
 });
}

// Abort pending reads, not just CPU work between chunks. Non-stream async
// iterables remain supported by the existing native ZIP contract.
async function* abortableChunks(chunks,signal){
 if(!signal||typeof chunks?.getReader!=='function'){yield* chunks;return;}
 const reader=chunks.getReader(),abort=()=>{void reader.cancel(signal.reason).catch(()=>{});};
 signal.addEventListener('abort',abort,{once:true});
 try{
  if(signal.aborted)abort();
  while(true){signal.throwIfAborted();const {done,value}=await reader.read();signal.throwIfAborted();if(done)return;yield value;}
 }finally{signal.removeEventListener('abort',abort);void reader.cancel().catch(()=>{});reader.releaseLock();}
}

// A plain native-files ZIP for selected files, not a Chat import archive.
export async function buildNativeFilesZip(files, readChunks, {maxBytes=MAX_BYTES, signal,onProgress=()=>{}}={}) {
 if (!Array.isArray(files) || !files.length) throw corrupt();
 if (files.length > MAX_ENTRIES) throw limited();
 signal?.throwIfAborted();
 const limit = Math.min(maxBytes, MAX_BYTES);
 let total = 22 + files.length * 76;
 for (const file of files) {
  if (!Number.isSafeInteger(file.size) || file.size < 0) throw corrupt();
  total += file.size;
 }
 if (total > limit) throw limited();
 const names = nativeFileNames(files.map(f => f.name));
 for (const name of names) total += 2 * encoder.encode(name).length;
 if (total > limit) throw limited();
 const zip = writer(limit, signal);
 for (const [i, file] of files.entries()) {
  if (i && i % 256 === 0) await new Promise(resolve => setTimeout(resolve, 0));
  signal?.throwIfAborted();
  await zip.add(names[i], file.size, abortableChunks(await readChunks(file),signal));
  onProgress(i+1,files.length);
 }
 signal?.throwIfAborted();
 return zip.finish();
}
