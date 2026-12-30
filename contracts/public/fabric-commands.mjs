// Public command metadata only; executable Fabric remains server-side.
const auditParams=[{name:'Limit',type:'integer'},...['At','Window','From','To','Timezone','Cursor','Trace','Event','Id','Model','Api','Owner','Outcome','User','PrincipalType','Level','Search'].map(name=>({name,type:'string'})),{name:'Tag',type:'list'},{name:'Legacy',type:'switch'}];
export const fabricCommands=[
 {path:'diagnosis fabric topology',operation:'topology',description:'Inspect the validated Fabric module tree.',params:[]},
 {path:'diagnosis fabric topology check',operation:'topology.check',description:'Inspect actual route coverage, tree depth, and local Fabric availability.',params:[]},
 {path:'diagnosis fabric stats',operation:'stats',description:'Inspect actual per-port execution counters.',params:[]},
 {path:'diagnosis fabric resolve',operation:'resolve',description:'Resolve an exact registered API ID to its logical module route.',params:[{name:'Id',type:'string',required:true}]},
 {path:'diagnosis fabric audit',operation:'audit',description:'Query recent events, or page persisted hourly audit by time and exact labels; repeat filters with Cursor.',params:auditParams,example:'diagnosis fabric audit -At 12m10d -Window 12h -Model model-id -Limit 20'},
 {path:'diagnosis log event list',operation:'audit',alias:true,description:'Alias for Fabric audit, including persisted events and label filtering.',params:auditParams},
 {path:'diagnosis log system list',operation:'audit',alias:true,description:'Alias for backend system audit events; use Event or Owner filters.',params:auditParams},
 {path:'diagnosis fabric audit stats',operation:'audit.stats',description:'Inspect asynchronous audit sink counters.',params:[]},
 {path:'diagnosis fabric limit get',operation:'limit.get',description:'Read persistent per-port admission policy.',params:[]},
 {path:'diagnosis fabric limit configure',operation:'limit.configure',description:'Set database and extension port limits; 0 disables port-specific bound.',mutation:true,params:[{name:'Database',type:'integer'},{name:'Extension',type:'integer'},{name:'Revision',type:'integer',required:true},{name:'Confirm',type:'switch'}]}
];
