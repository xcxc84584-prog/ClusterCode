import {runtimePolicyContracts} from '../../contracts/public/runtime-policy-apis.mjs';
import {taskContracts,taskCommands} from '../../contracts/public/task-apis.mjs';
import {iamCommands,iamContracts,localAuthorityCommands} from '../../contracts/public/iam-apis.mjs';
import {controlContracts} from '../../contracts/public/control-apis.mjs';
import {apiContract} from '../../contracts/public/api-contract.mjs';
import {iamPolicyFields,runtimePolicyFields} from '../../contracts/public/iam-policy.mjs';
import {fail} from '../../contracts/primitives.mjs';
export function installIamManagement(system,store,parameters,bindIdentity=()=>undefined){
  const bounds=Object.fromEntries(iamPolicyFields.map(f=>[f.arg,[f.key,f.min,f.max]]));
  for(const c of iamContracts)system.registerApi(c,c.id.startsWith('database.iam.')?bindIdentity(c.id):undefined);
  const invoke=(op,args,ctx)=>system.invokeInternal('database.iam.'+op,args,ctx);
  if(store&&parameters){
    const group='iam.policy',read=async()=>{const p=await invoke('policy',{});return {revision:p.revision,values:Object.fromEntries(iamPolicyFields.map(f=>[group+'.'+f.key,p[f.key]]))};};
    const apply=async(patch,revision)=>{await invoke('configure',{revision,...Object.fromEntries(iamPolicyFields.filter(f=>Object.hasOwn(patch,group+'.'+f.key)).map(f=>[f.key,patch[group+'.'+f.key]]))});return read();};
    parameters.register(group,{contracts:iamPolicyFields.map(f=>({id:group+'.'+f.key,defaultValue:f.value,validate:v=>Number.isInteger(v)&&v>=f.min&&v<=f.max,description:f.description,mode:'dynamic',type:'integer'})),read,apply});
  }
  for(const c of runtimePolicyContracts)system.registerApi(c,bindIdentity(c.id));
  if(parameters&&store&&bindIdentity('database.runtime.get')){
    const group='runtime.edge',read=async()=>{const p=await system.invokeInternal('database.runtime.get',{});return {revision:p.revision,values:Object.fromEntries(runtimePolicyFields.map(f=>[group+'.'+f.key,p.values[f.key]]))};};
    const apply=async(patch,revision)=>{await system.invokeInternal('database.runtime.configure',{revision,patch:Object.fromEntries(runtimePolicyFields.filter(f=>Object.hasOwn(patch,group+'.'+f.key)).map(f=>[f.key,patch[group+'.'+f.key]]))});return read();};
    parameters.register(group,{contracts:runtimePolicyFields.map(f=>({id:group+'.'+f.key,defaultValue:f.value,validate:v=>Number.isInteger(v)&&v>=f.min&&v<=f.max,description:f.description,mode:'dynamic',type:'integer'})),read,apply});
  }
  for(const def of iamCommands){
    const id=def.path.slice(10).replaceAll(' ','.');
    const handler=system.registerManagement(def,async (args,ctx)=>{
      if(def.operation==='policy')return invoke('policy',{},ctx);
      if(def.operation==='logs')return invoke('logs',args,ctx);
      if(args.confirm!==true)fail('CONFIRM_REQUIRED','Add -Confirm.');
      const patch={revision:args.revision};for(const [key,[name,min,max]] of Object.entries(bounds))if(args[key]!==undefined){if(args[key]<min||args[key]>max)fail('INVALID_VALUE','Invalid '+key);patch[name]=args[key];}
      if(Object.keys(patch).length===1)fail('INVALID_REQUEST','Provide a policy value.');
      return invoke('configure',patch,ctx);
    });
    system.registerApi(apiContract(id,def.description,Object.fromEntries(def.params.map(p=>[p.name.toLowerCase(),{type:p.type,required:!!p.required}])),{result:'authoritative DB02 policy or audit page'},{request:{},response:{}}),handler);
  }
  const controlReads=new Set(['database.control.get','database.control.observationquery']);
  for(const c of controlContracts.filter(c=>controlReads.has(c.id)))system.registerApi(c,bindIdentity(c.id));
  for(const def of localAuthorityCommands){
    const id=def.path.slice(10).replaceAll(' ','.'),dependency=def.operation==='authority-status'?'database.control.get':'database.control.observationquery';
    const handler=system.registerManagement(def,async(args,ctx)=>{
      const value=await system.invokeInternal(dependency,args,ctx);
      return def.operation==='authority-status'?{profile:'node-local',db02:value,localApiAndGlobalReset:'separate-profile',sharedParameterReset:'parameter reset with DB02 revision; remote Diagnosis for global reset'}:value;
    });
    system.registerApi(apiContract(id,def.description,Object.fromEntries(def.params.map(p=>[p.name.toLowerCase(),{type:p.type,required:false}])),{result:'DB02 authority snapshot or observation page'},{request:{},response:{source:'db02'}},{dependencies:[dependency]}),handler);
  }
  for(const c of taskContracts){
    if(c.id==='task.status'){
      const handler=system.registerManagement(taskCommands[0],(args,ctx)=>system.invokeInternal('database.task.status',args,ctx));
      system.registerApi(c,handler);
    }else system.registerApi(c,c.id.startsWith('database.task.')?bindIdentity(c.id):undefined);
  }

}
