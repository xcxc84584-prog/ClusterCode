import {createLocalStorageModel} from './local-storage.mjs';
import {createCloudStorageClient} from './cloud-storage.mjs';
import {createBlockSync} from './block-sync.mjs';
import {tokenize} from '../../contracts/public/command-parser.mjs';
import {storagePath} from '../../contracts/public/storage-apis.mjs';
const usage='version list [limit] [-Before HASH] | version show HASH | version files TIME|HASH <value> | version restore TIME|HASH <path|*> <value> [-Confirm] | version verify | version branch list|select|archive|recover <id> [-Confirm] | storage status|usage|verify | storage page <virtual path> [cursor] | storage sync <virtual path> | storage lru [on|off]';
export function renderFileDirectory(files){
 const root=new Map();
 for(const f of files){const parts=f.path.split('/');let node=root;for(const [i,part] of parts.entries()){if(!node.has(part))node.set(part,{children:new Map(),kind:null});const entry=node.get(part);if(i===parts.length-1)entry.kind=f.kind;node=entry.children;}}
 const lines=['/'];
 function walk(node,prefix){const entries=[...node].sort(([a],[b])=>a.localeCompare(b));entries.forEach(([name,v],i)=>{const last=i===entries.length-1;lines.push(prefix+(last?'└── ':'├── ')+name+(v.kind?' ['+v.kind+']':''));walk(v.children,prefix+(last?'    ':'│   '));});}
 walk(root,'');return lines.join('\n');
}
export const isLocalCommand=line=>/^\s*(?:diagnosis\s+)?(?:version|storage)(?:\s|$)|^\s*(?:help|get-help|\?)\s+(?:diagnosis\s+)?(?:version|storage)(?:\s|$)/i.test(line);
function waitForScope(scope,signal){
 if(!signal)return scope({});
 signal.throwIfAborted();
 return new Promise((resolve,reject)=>{
  const abort=()=>{signal.removeEventListener('abort',abort);reject(signal.reason);};
  signal.addEventListener('abort',abort,{once:true});
  Promise.resolve().then(()=>{signal.throwIfAborted();return scope({signal});}).then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));
 });
}
export function createVersionCLI(scope,options={}){
 let preview;
 return async(line,{signal}={})=>{
  signal?.throwIfAborted();const words=tokenize(line);if(/^help$|^get-help$|^\?$/i.test(words[0]))return usage;
  if(words[0]?.toLowerCase()==='diagnosis')words.shift();
  const [group,operation,mode,...args]=words,op=operation?.toLowerCase(),kind=group?.toLowerCase();
  if(!operation)return usage;
  const owner=await waitForScope(scope,signal);signal?.throwIfAborted();if(preview?.owner!==owner)preview=null;
  if(kind==='storage'&&op==='lru'){
   if(args.length||mode!==undefined&&!['on','off'].includes(mode))throw Error('Usage: storage lru [on|off]');
   if(owner==='static-preview')throw Error('Verified user identity required');
   const cloud=createCloudStorageClient({identityId:owner,fetcher:options.fetcher});
   return mode?cloud.setLru(mode==='on',{signal}):cloud.usage({signal});
  }
  if(kind==='storage'&&op==='sync'&&mode&&!args.length){
   const sync=await createBlockSync(owner,options);
   try{return await sync.observe(mode,{signal});}finally{sync.close();}
  }
  const local=await createLocalStorageModel(owner,options);
  try{
   signal?.throwIfAborted();
   if(kind==='storage'){
    if(op==='page'&&mode&&args.length<=1){const path=storagePath(mode,{root:true});const page=await local.readPage({prefix:path?path+'/':'',after:args[0]??null,metadataOnly:true,signal});return {generation:page.generation,head:page.head,nextCursor:page.nextCursor,items:page.rows.map(({path,hash})=>({path:'virtual path/'+path,hash}))};}
    if(words.length!==2)throw Error('Invalid storage arguments');
    if(op==='status')return await local.inspect({signal});if(op==='usage')return await local.usage({signal});if(op==='verify')return await local.verify({signal});
   }
   if(kind==='version'){
    if(op==='list'){
     const limit=mode===undefined?100:Number(mode);if((args.length!==0&&(args.length!==2||args[0]!=='-Before'))||!Number.isInteger(limit)||limit<1||limit>200)throw Error('Usage: version list [limit 1–200] [-Before HASH]');
     const rows=await local.list({limit,before:args[1],signal});const columns=['TIME','HASH','TYPE','BRANCH','SIZE','FILES'];
     const cells=rows.map(row=>columns.map(k=>String(row[k]))),widths=columns.map((c,i)=>Math.max(c.length,...cells.map(row=>row[i].length)));
     return [columns,...cells].map(row=>row.map((v,i)=>v.padEnd(widths[i])).join('  ').trimEnd()).join('\n');
    }
    if(op==='verify'&&words.length===2)return await local.verify({signal});
    if((op==='files'||op==='show')&&['TIME','HASH'].includes(mode?.toUpperCase())&&args.length===1){const r=await local.files(mode.toUpperCase(),args[0],{signal});return 'HASH: '+r.hash+'\nTIME: '+new Date(r.time).toISOString()+'\n'+renderFileDirectory(r.files)+'\nTOTAL: '+r.files.length;}
    if(op==='restore'&&['TIME','HASH'].includes(mode?.toUpperCase())&&(args.length===2||args.length===3&&args[2]==='-Confirm')){
     const key=JSON.stringify([mode.toUpperCase(),args[0],args[1]]);
     if(args[2]==='-Confirm'){const plan=preview;preview=null;if(!plan||plan.key!==key)throw Error('CONFIRM_REQUIRED: preview the same restore command first');return await local.restore(mode.toUpperCase(),args[1],args[0],{confirm:true,expectedHash:plan.hash,expectedGeneration:plan.generation,signal});}
     const result=await local.restore(mode.toUpperCase(),args[1],args[0],{signal});preview={...result,owner,key};return result;
    }
    if(op==='branch'&&mode==='list'&&!args.length)return await local.branch('list',undefined,{signal});
    if(op==='branch'&&['select','archive','recover'].includes(mode)&&args.length===2&&args[1]==='-Confirm')return await local.branch(mode,args[0],{confirm:true,signal});
   }
   throw Error(usage);
  }finally{await local.close();}
 };
}
