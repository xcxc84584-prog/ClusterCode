const str=(name,required=false)=>({name,type:'string',required});
const list=(name,required=false)=>({name,type:'list',required});
const num=(name,required=false)=>({name,type:'integer',required});
const confirm={name:'Confirm',type:'switch'};
const page=[num('Limit'),str('Cursor')],filter=[list('Id'),list('Module'),...page];
const rev=[num('Revision',true),confirm];
const cmd=(name,description,params,mutation=false)=>({path:'diagnosis parameter '+name,operation:name.replaceAll(' ','.'),description,params,mutation});
export const parameterCommands=[
 cmd('list','List registered parameters with current owner revisions.',filter),
 cmd('describe','Inspect parameter contracts and effective values.',filter),
 cmd('get','Read exact current parameter values.',[list('Id',true),...page]),
 cmd('set','Set an exact batch in one owner group; Value is JSON.',[list('Id',true),str('Value',true),...rev],true),
 cmd('reset','Restore defaults for exact IDs in one owner group.',[list('Id',true),...rev],true),
 cmd('schedule','Schedule an exact batch at an ISO-8601 time with timezone.',[list('Id',true),str('Value',true),str('At',true),...rev],true),
 cmd('schedule list','List persisted scheduling jobs.',page),
 cmd('schedule cancel','Cancel one pending scheduling job.',[str('Id',true),...rev],true),
 cmd('export','Export current values and owner revisions as JSON.',filter),
 cmd('validate','Validate a JSON parameter map without changing values.',[str('Value',true)]),
 cmd('import','Apply a validated JSON parameter map atomically within one owner group.',[str('Value',true),...rev],true),
 cmd('history','List persisted schedule outcomes and parameter changes.',page)
];
