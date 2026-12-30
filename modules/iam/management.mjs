import {iamCommands,iamContracts} from '../../contracts/public/iam-apis.mjs';
import {apiContract} from '../../contracts/public/api-contract.mjs';
import {fail} from '../../contracts/primitives.mjs';
export function installIamManagement(system,store){
  const get=()=>{if(!store)fail('SERVICE_UNAVAILABLE','DB02 IAM store not configured.');return store;};
  const bounds={visitordays:['visitorDays',1,30],visitortouchmin:['visitorTouchMin',1,60],sessionminutes:['sessionMinutes',5,43200],oauthseconds:['oauthSeconds',60,600],timeoutms:['timeoutMs',1000,60000]};
  for(const c of iamContracts)system.registerApi(c);
  for(const def of iamCommands){
    const id=def.path.slice(10).replaceAll(' ','.');
    const handler=system.registerManagement(def,async args=>{
      if(def.operation==='policy')return get().policy();
      if(def.operation==='logs')return get().logs(args);
      if(args.confirm!==true)fail('CONFIRM_REQUIRED','Add -Confirm.');
      const patch={revision:args.revision};for(const [key,[name,min,max]] of Object.entries(bounds))if(args[key]!==undefined){if(args[key]<min||args[key]>max)fail('INVALID_VALUE','Invalid '+key);patch[name]=args[key];}
      if(Object.keys(patch).length===1)fail('INVALID_REQUEST','Provide a policy value.');
      return get().configure(patch);
    });
    system.registerApi(apiContract(id,def.description,Object.fromEntries(def.params.map(p=>[p.name.toLowerCase(),{type:p.type,required:!!p.required}])),{result:'authoritative DB02 policy or audit page'},{request:{},response:{}}),handler);
  }
}
