import {readFileSync,readdirSync,existsSync} from 'node:fs';
import {resolve,relative,dirname,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createModuleTree} from '../dcam/module/dependency-tree.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const config=JSON.parse(readFileSync(resolve(root,'config/module-tree.json'),'utf8'));
const tree=createModuleTree(config);
const rules=[
 ['dcam/address/','address'],['dcam/data/','storage'],['providers/google/','account'],['providers/cloudflare/','net'],['providers/neon/','storage'],
 ['dcam/control/','parameter'],['dcam/module/','system'],['modules/database/','database'],['modules/iam/','iam'],['modules/diagnosis/','management'],['modules/net/','net'],['modules/task/','task'],
 ['ui/','ui'],['contracts/public/','public-contract'],['contracts/','contract'],
 ['fabric/','fabric'],['config/','runtime'],['runtime/','runtime'],['infrastructure/','infrastructure'],
 ['backend/','entry']
];
const owner=file=>rules.find(([prefix])=>file.startsWith(prefix))?.[1];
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
  if(a==='ui')return b==='ui'||b==='public-contract';
  if(b==='public-contract'||b==='contract')return true;
  if(composition[from]?.has(to))return true;
  if(to.startsWith('providers/')&&!from.startsWith('providers/'))return false;
  if(a===b)return true;
  return Object.hasOwn(config.nodes,a)&&Object.hasOwn(config.nodes,b)&&tree.direct(a,b);
}
function files(dir){return readdirSync(dir,{withFileTypes:true}).flatMap(entry=>entry.isDirectory()?files(resolve(dir,entry.name)):entry.isFile()&&entry.name.endsWith('.mjs')?[resolve(dir,entry.name)]:[]);}
export function inspect(){
  const errors=[],graph=new Map();let count=0,edges=0;
  for(const dir of ['backend','runtime','fabric','dcam','modules','providers','contracts','infrastructure','ui']){
    for(const path of files(resolve(root,dir))){
      count++;const from=relative(root,path).split(sep).join('/'),source=readFileSync(path,'utf8');graph.set(from,[]);
      // Static import, export-from and literal import(). Dynamic imports in the
      // existing Neon driver are external packages, not path-based locators.
      for(const m of source.matchAll(/(?:\bfrom\s+|\bimport\s+(?=['\"])|\bimport\s*\(\s*)['"]([^'"]+)['"]/g)){
        const spec=m[1];if(!spec.startsWith('.')){if(owner(from)==='public-contract'||owner(from)==='ui')errors.push(from+' imports non-browser dependency '+spec);continue;}
        edges++;const to=relative(root,resolve(dirname(path),spec)).split(sep).join('/');
        if(!allowed(from,to))errors.push(from+' -> '+to);
        else if(owner(to)){if(!existsSync(resolve(root,to)))errors.push('Missing import: '+from+' -> '+to);else graph.get(from).push(to);}
      }
      if(!owner(from))errors.push('Unowned source '+from);
    }
  }
  const visited=new Set(),active=new Set();
  function visit(id){if(active.has(id)){errors.push('Static dependency cycle: '+id);return;}if(visited.has(id))return;visited.add(id);active.add(id);for(const dep of graph.get(id)??[])visit(dep);active.delete(id);}
  for(const id of graph.keys())visit(id);
  return {count,edges,errors};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const result=inspect();
  if(result.errors.length){console.error(result.errors.join('\n'));process.exitCode=1;}
  else console.log('Architecture: '+result.count+' files, '+result.edges+' relative edges validated.');
}
