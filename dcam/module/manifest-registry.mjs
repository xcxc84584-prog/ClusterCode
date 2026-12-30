// Derived from executable runtime registrations, not a second catalogue.
// Metrics are observed counters, never synthesized.
export function moduleManifest({apiList,commands,resetTargets,stats}){
 const apis=apiList({limit:100},'list');let rows=[...apis.items],cursor=apis.nextCursor;
 while(cursor){const page=apiList({limit:100,cursor},'list');rows.push(...page.items);cursor=page.nextCursor;}
 const modules=new Map();
 const get=id=>{if(!modules.has(id))modules.set(id,{id,apis:[],commands:[],log:{source:'fabric',events:['fabric.request','fabric.result','fabric.rejected']},reset:[]});return modules.get(id);};
 for(const r of rows)get(r.module).apis.push({id:r.id,status:r.status,identity:r.identity});
 for(const d of commands)get(d.apiId.split('.')[0]).commands.push({path:d.path,apiId:d.apiId});
 for(const r of resetTargets)get(r.module).reset.push(r.id);
 return {items:[...modules.values()].sort((a,b)=>a.id.localeCompare(b.id)),metrics:{source:'current-runtime',...stats()}};
}
