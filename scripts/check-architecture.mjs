import {parse} from 'acorn';
import {isBuiltin} from 'node:module';
import {readFileSync,readdirSync,statSync,existsSync} from 'node:fs';
import {resolve,relative,dirname,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createModuleTree} from '../dcam/module/dependency-tree.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const config=JSON.parse(readFileSync(resolve(root,'config/module-tree.json'),'utf8'));
const tree=createModuleTree(config);
const uiEntry=new Set(['ui/main.mjs','ui/diagnosis-main.mjs','ui/app.mjs','ui/diagnosis-ui.mjs']);
const uiController=new Set([
 'ui/attachment-controller.mjs','ui/storage-bridge.mjs','ui/auth.mjs','ui/auth-client.mjs','ui/account-data.mjs',
 'ui/diagnosis-client.mjs','ui/diagnosis-core.mjs','ui/diagnosis-command.mjs','ui/diagnosis-windows.mjs','ui/diagnosis-data.mjs',
 'ui/global-config.mjs','ui/telemetry-client.mjs','ui/logger.mjs','ui/room-store.mjs','ui/agent-index.mjs',
 'ui/preference-store.mjs','ui/work-mode.mjs','ui/fabric-commands.mjs','ui/database-commands.mjs','ui/system-commands.mjs','ui/parameter-commands.mjs'
]);
const uiShared=new Set([
 'ui/components.mjs','ui/locale.mjs','ui/progress.mjs','ui/attachment.mjs','ui/virtual-list.mjs','ui/interactions.mjs',
 'ui/starlight.mjs','ui/markdown-index.mjs','ui/markdown-math.mjs','ui/markdown-svg.mjs','ui/markdown-syntax.mjs','ui/markdown-syntax-config.mjs'
]);
const rules=[
 ['dcam/address/','address'],['dcam/data/','storage'],['providers/google/','account'],['providers/cloudflare/','net'],['providers/neon/','storage'],
 ['dcam/control/','parameter'],['dcam/module/','system'],['modules/database/','database'],['modules/iam/','iam'],['modules/diagnosis/','management'],['modules/net/','net'],['modules/task/','task'],
 ['client/model/','client-model'],['client/data/','client-data'],['contracts/public/','public-contract'],['contracts/','contract'],
 ['fabric/','fabric'],['config/','runtime'],['runtime/','runtime'],['infrastructure/','infrastructure'],
 ['backend/','entry']
];
const owner=file=>{
 if(file.startsWith('ui/')){
  if(uiEntry.has(file))return 'ui-entry';
  if(uiController.has(file))return 'ui-controller';
  if(uiShared.has(file))return 'ui-shared';
  return 'ui-view';
 }
 return rules.find(([prefix])=>file.startsWith(prefix))?.[1];
};
const uiLayerAllowed={
 'ui-entry':new Set(['ui-entry','ui-controller','ui-view','ui-shared','client-model','public-contract']),
 'ui-controller':new Set(['ui-controller','ui-view','ui-shared','client-model','public-contract']),
 'ui-view':new Set(['ui-view','ui-shared','client-model','public-contract']),
 'ui-shared':new Set(['ui-shared','public-contract'])
};
// Composition is confined to the exact host files, never available to features.
const composition={
 'runtime/core.mjs':new Set(['dcam/module/dependency-tree.mjs','dcam/address/api-address.mjs','dcam/module/api-registry.mjs','fabric/dispatch.mjs']),
 'runtime/database-profile.mjs':new Set(['modules/database/identity-capability.mjs','modules/database/index.mjs','providers/neon/neon.mjs','providers/neon/neon-control.mjs']),
 'runtime/iam-runtime.mjs':new Set(['modules/iam/telemetry.mjs','modules/task/cleanup.mjs','modules/database/identity-capability.mjs','modules/net/transport.mjs','modules/iam/service.mjs','providers/google/oidc.mjs','modules/net/gateway.mjs','modules/iam/diagnosis-identity.mjs','modules/diagnosis/engine.mjs','modules/net/diagnosis-gateway.mjs','modules/diagnosis/control.mjs','dcam/module/manifest-registry.mjs','modules/iam/edge-password.mjs']),
 'runtime/identity-profile.mjs':new Set(['dcam/address/identity-placement.mjs','dcam/address/routing.mjs','dcam/data/identity-router.mjs','providers/neon/identity-store.mjs']),
 'backend/cloudflare-worker.mjs':new Set(['runtime/iam-runtime.mjs','runtime/identity-profile.mjs','providers/cloudflare/entry.mjs']),
 'runtime/system.mjs':new Set(['dcam/module/api-registry.mjs','dcam/control/reset-registry.mjs','runtime/ui-catalog.mjs']),
 'backend/admin.mjs':new Set(['modules/iam/admin-password.mjs','modules/iam/management.mjs','runtime/identity-profile.mjs','runtime/system.mjs','dcam/control/parameter-system.mjs','runtime/database-profile.mjs','ui/diagnosis-core.mjs','backend/admin-web.mjs','infrastructure/persistence/state-file.mjs'])
};
export function allowed(from,to){
  const a=owner(from),b=owner(to);
  if(from==='ui/markdown.mjs'&&['vendor/marked.mjs','vendor/purify.mjs','vendor/katex.mjs'].includes(to))return true;
  if(!a||!b)return false;
  if(a==='public-contract')return b==='public-contract';
  if(a==='contract')return b==='contract'||b==='public-contract';
  if(uiLayerAllowed[a])return uiLayerAllowed[a].has(b);
  if(a==='client-model')return ['client-model','client-data','public-contract'].includes(b);
  if(a==='client-data')return ['client-data','public-contract'].includes(b);
  if(b==='public-contract'||b==='contract')return true;
  if(composition[from]?.has(to))return true;
  if(to.startsWith('providers/')&&!from.startsWith('providers/'))return false;
  if(a===b)return true;
  return Object.hasOwn(config.nodes,a)&&Object.hasOwn(config.nodes,b)&&tree.direct(a,b);
}
function files(dir){return readdirSync(dir,{withFileTypes:true}).flatMap(entry=>entry.isDirectory()?files(resolve(dir,entry.name)):entry.isFile()&&entry.name.endsWith('.mjs')?[resolve(dir,entry.name)]:[]);}
export function importReferences(source){
  const root=parse(source,{ecmaVersion:'latest',sourceType:'module',locations:true}),pending=[root],imports=[],errors=[];
  while(pending.length){
    const n=pending.pop();if(!n||typeof n!=='object')continue;
    if(['ImportDeclaration','ExportNamedDeclaration','ExportAllDeclaration','ImportExpression'].includes(n.type)&&n.source){
      if(n.source.type==='Literal'&&typeof n.source.value==='string')imports.push({spec:n.source.value,line:n.loc.start.line});
      else errors.push('Computed import at line '+n.loc.start.line);
    }
    if(n.type==='CallExpression'&&n.callee.type==='Identifier'&&['require','eval'].includes(n.callee.name)||n.type==='NewExpression'&&n.callee.type==='Identifier'&&n.callee.name==='Function')errors.push('Runtime code loader at line '+n.loc.start.line);
    for(const [key,value] of Object.entries(n))if(key!=='loc'&&value&&typeof value==='object'){if(Array.isArray(value))pending.push(...value);else if(value.type)pending.push(value);}
  }
  return {imports,errors};
}
function approvedExternal(from,spec){
  const own=owner(from);
  if(['public-contract','client-model','client-data'].includes(own)||own?.startsWith('ui-'))return false;
  if(spec.startsWith('node:'))return isBuiltin(spec);
  return from.startsWith('providers/neon/')&&spec==='@neondatabase/serverless';
}
export function inspect(){
  const errors=[],graph=new Map();let count=0,edges=0,serverFiles=0,clientFiles=0;
  for(const dir of ['backend','runtime','fabric','dcam','modules','providers','contracts','infrastructure','ui','client']){
    for(const path of files(resolve(root,dir))){
      count++;const from=relative(root,path).split(sep).join('/'),source=readFileSync(path,'utf8');graph.set(from,[]);
      const own=owner(from);
      if(own?.startsWith('ui-')||own?.startsWith('client-'))clientFiles++;else serverFiles++;
      let refs;try{refs=importReferences(source);}catch(error){errors.push(from+' parse error: '+error.message);continue;}
      for(const error of refs.errors)errors.push(from+': '+error);
      for(const {spec,line} of refs.imports){
        if(!spec.startsWith('.')){if(!approvedExternal(from,spec))errors.push(from+':'+line+' imports unapproved dependency '+spec);continue;}
        edges++;const to=relative(root,resolve(dirname(path),spec)).split(sep).join('/');
        if(!allowed(from,to))errors.push(from+' -> '+to);
        else if(owner(to)){if(!existsSync(resolve(root,to))||!statSync(resolve(root,to)).isFile())errors.push('Missing import: '+from+' -> '+to);else graph.get(from).push(to);}
      }
      if(!own)errors.push('Unowned source '+from);
    }
  }
  const visited=new Set(),active=new Set();
  function visit(id){if(active.has(id)){errors.push('Static dependency cycle: '+id);return;}if(visited.has(id))return;visited.add(id);active.add(id);for(const dep of graph.get(id)??[])visit(dep);active.delete(id);}
  for(const id of graph.keys())visit(id);
  return {count,serverFiles,clientFiles,edges,errors};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const result=inspect();
  if(result.errors.length){console.error(result.errors.join('\n'));process.exitCode=1;}
  else console.log('Architecture: '+result.count+' files (server binary tree: '+result.serverFiles+', client layered DAG: '+result.clientFiles+'), '+result.edges+' relative edges validated.');
}
