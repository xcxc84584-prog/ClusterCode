import {taskCommands} from '../contracts/public/task-apis.mjs';
import {iamCommands,localAuthorityCommands} from '../contracts/public/iam-apis.mjs';
import {fabricCommands} from './fabric-commands.mjs';
import { createCommandRegistry } from './diagnosis-command.mjs';
import { createWindows,RANGES,TYPES } from './diagnosis-windows.mjs';
import {databaseCommands} from './database-commands.mjs';
import {systemCommands} from './system-commands.mjs';
import {parameterCommands} from './parameter-commands.mjs';

const str=(name,required=false)=>({name,type:'string',required});
const integer=(name,required=false)=>({name,type:'integer',required});
const choice=(name,values,required=true)=>({name,type:'enum',values,required});
const sw=name=>({name,type:'switch'});
const id=integer('Id',true);
const xy=[str('X',true),str('Y',true)];
const fail=(code,message)=>{throw Object.assign(new Error(message),{code});};
// Reserved transport commands, separate from the extensible diagnosis registry.
export const isAdminLogin=line=>/^\s*\/?admin(?=$|[\s"'])/i.test(line);
export const isAgentLogin=line=>/^\s*agent\s+(?:["']|[A-Za-z0-9_-]{43}(?:\s|$))/i.test(line);
export const isCredentialCommand=line=>isAdminLogin(line)||isAgentLogin(line);
const adminHelp='SYNTAX\n  /admin "password" (or /admin for password prompt)\n  /logout\n\nFull administrator session. Password authentication required.';
const table=(rows,columns)=>{
  if(!rows.length)return '—';
  const rendered=rows.map(r=>columns.map(c=>String(r[c]??'—')));
  const widths=columns.map((c,i)=>Math.min(70,Math.max(c.length,...rendered.map(r=>r[i].length))));
  const line=r=>r.map((v,i)=>v.slice(0,widths[i]).padEnd(widths[i])).join('  ').trimEnd();
  return [line(columns),line(widths.map(n=>'-'.repeat(n))),...rendered.map(line)].join('\n');
};

export function createDiagnosis({source,onChartChange,dataDefinitions,localExecute,isLocalCommand}={}){
  const registry=createCommandRegistry(),charts=createWindows({source,onChange:onChartChange,dataDefinitions});
  const add=(suffix,description,params,run,example)=>registry.register({path:'diagnosis '+suffix,description,params,run,example:example?'diagnosis '+example:undefined});
  add('chart window create','Create one chart (ID 1–9).',[integer('Id')],p=>charts.create(p.id),'chart window create -Id 1');
  add('chart window delete','Delete one chart.',[id],p=>charts.remove(p.id));
  add('chart window list','List chart windows. ',[],()=>table(charts.snapshot().windows,['id','x','y','type','range','status']));
  add('chart window clear','Delete all charts.',[],()=>charts.clear());
  add('chart window move','Move a window in custom 3×3 grid.',[id,integer('Row',true),integer('Column',true)],p=>charts.position(p.id,{row:p.row,col:p.column}));
  add('chart window resize','Change its row and column span in custom grid.',[id,integer('Rows',true),integer('Columns',true)],p=>charts.position(p.id,{rows:p.rows,cols:p.columns}));
  add('chart axis set','Assign compatible X and Y data IDs.',[id,...xy],p=>charts.setAxes(p.id,p.x,p.y),'chart axis set -Id 1 -X time -Y database.capacity');
  add('chart axis list','List available axes and units.',[],()=>table(charts.listData().map(x=>({...x,grain:x.grain.join(',')})),['id','kind','unit','dataset','grain']));
  add('chart type set','Set line, bar or scatter chart.',[id,choice('Type',TYPES)],p=>charts.setType(p.id,p.type));
  add('chart range set','Select chart query time range.',[id,choice('Range',RANGES)],p=>charts.setRange(p.id,p.range));
  add('chart layout set','Select automatic or custom grid.',[choice('Mode',['auto','custom'])],p=>charts.setLayout(p.mode));
  add('chart data refresh','Refresh a chart from its source.',[id],async(p)=>{await charts.refresh(p.id);return 'Chart '+p.id+': '+charts.snapshot().windows.find(w=>w.id===p.id)?.status;});
  add('data registry list','List registered data descriptors.',[],()=>table(charts.listData().map(x=>({...x,grain:x.grain.join(',')})),['id','kind','unit','dataset','grain']));
  add('data compatibility list','Find Y axes compatible with the supplied X.',[str('X',true)],p=>{if(!charts.listData().some(d=>d.id===p.x.toLowerCase()))fail('UNKNOWN_DATA',p.x);return table(charts.compatible(p.x),['id','label','unit']);});
  add('data compatibility check','Check X/Y join compatibility.',xy,p=>{const pair=charts.pair(p.x,p.y);return 'Compatible: '+pair.dataset+' / '+pair.grain;});
  add('data query run','Query actual observations from connected source.',[...xy,choice('Range',RANGES,false)],(p,ctx)=>charts.query(p.x,p.y,p.range||'24h',ctx.signal));
  // All remote management actions require an injected authenticated management adapter.
  const remote=(path,desc,params=[],mutating=false)=>{
    add(path,desc,mutating?[...params,sw('Confirm')]:params,async(p,ctx)=>{
      if(mutating&&!p.confirm)fail('CONFIRM_REQUIRED','Add -Confirm to explicitly request this change.');
      if(typeof source?.execute!=='function')fail('SOURCE_UNAVAILABLE','No management service connected.');
      return await source.execute({path:'diagnosis '+path,args:{...p}},{signal:ctx.signal});
    });
  };
  for(const definition of [...systemCommands,...databaseCommands,...parameterCommands,...fabricCommands,...iamCommands,...localAuthorityCommands,...taskCommands])registry.register({...definition,run:(args,{signal}={})=>{
    if(typeof source?.execute!=='function')fail('SOURCE_UNAVAILABLE','No management service connected.');
    return source.execute({path:definition.path,args:{...args}},{signal});
  }});
  const listParams=[integer('Limit'),str('Cursor'),str('Search')];
  remote('data summary list','Read rolling observations from the management source.',[str('Item',true),integer('Window')]);
  remote('log user list','List users.',listParams);
  remote('log user enable','Request user enable.',[str('Id',true),str('Revision',true)],true);
  remote('log user disable','Request user disable.',[str('Id',true),str('Revision',true)],true);
  remote('supplier provider list','List registered providers.',listParams);
  remote('supplier service list','List service-to-provider mappings.',listParams);
  remote('supplier service switch','Request validated supplier switch.',[str('Service',true),str('Provider',true),str('Revision',true)],true);
  remote('supplier node list','List provider resource nodes.',listParams);
  remote('database replication status','Inspect database replication.',[str('Cluster')]);
  remote('system health check','Request a real health check.',[str('Provider')]);
  remote('system resource list','List registered resources.',listParams);
  async function execute(line,context={}){
    if(localExecute&&isLocalCommand?.(line)){if(source?.mode&&source.mode()!=='user')fail('PERMISSION_DENIED','Switch to User Diagnosis first.');return localExecute(line,context);}
    if(isAdminLogin(line)){
      if(/^\s*\/?admin\s+-\?\s*$/i.test(line))return adminHelp;
      const match=line.trim().match(/^\/?admin(?:\s+(?:"([^"]*)"|'([^']*)'))?$/i);
      if(!match)fail('INVALID_SYNTAX','Use /admin "" or /admin.');
      if(typeof source?.login!=='function')fail('SOURCE_UNAVAILABLE','No administrator login service connected.');
      const password=match[1]??match[2]??await context.readPassword?.();
      if(!password)fail('PASSWORD_REQUIRED','Administrator password required.');
      return source.login(password,context);
    }
    if(isAgentLogin(line)){const m=/^agent\s+(?:"([A-Za-z0-9_-]{43})"|'([A-Za-z0-9_-]{43})')$/i.exec(line.trim());if(!m)fail('INVALID_SYNTAX','Use agent "token".');if(typeof source?.agent!=='function')fail('SOURCE_UNAVAILABLE','Agent login unavailable.');return source.agent(m[1]??m[2],context);}
    if(/^\s*(?:user|\/?logout)\s*$/i.test(line)){
      if(typeof source?.logout!=='function')fail('SOURCE_UNAVAILABLE','No administrator login service connected.');
      return source.logout(context);
    }
    if(/^\s*(?:help|get-help|\?)\s+\/(?:admin|logout)(?:\s+-(?:full|detailed|examples|\?))?\s*$/i.test(line))return adminHelp;
    if(source?.remote&&!/^\s*(?:(?:diagnosis\s+)?chart\s|(?:clear-host|cls)\s*$)/i.test(line))return source.executeLine(line,context);
    return registry.execute(line,context);
  }
  function complete(line){
    const reserved=['/admin','/logout'];
    if(localExecute&&(!source?.mode||source.mode()==='user')){const words=line.trim().toLowerCase();if(!words.includes(' ')&&words){const local=['version','storage'].filter(n=>n.startsWith(words));if(local.length)return local;}}
    if(/^\s*\/\S*$/i.test(line))return reserved.filter(cmd=>cmd.startsWith(line.trim().toLowerCase()));
    if(isCredentialCommand(line))return [];
    if(source?.remote){const prefix=line.trim().toLowerCase();if(!/\s/.test(prefix))return [...new Set([...source.complete(line),...['user','admin','agent','diagnosis','cls'].filter(x=>x.startsWith(prefix))])];if(!/^\s*(?:diagnosis\s+)?chart\s/i.test(line))return source.complete(line);}
    return registry.complete(line);
  }
  return {execute,complete,help:registry.help,registerCommand:registry.register,registerData:charts.registerData,snapshot:charts.snapshot,listCommands:registry.list,listData:charts.listData,query:charts.query,compatibility:charts.pair,resetChart(){charts.clear();charts.setLayout('auto');},dispose:charts.dispose};
}

export {apiContracts} from '../contracts/public/diagnosis-core-apis.mjs';
