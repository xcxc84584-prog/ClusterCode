// Public command metadata only; executable Fabric remains server-side.
export const fabricCommands=[
 {path:'diagnosis fabric topology',operation:'topology',description:'Inspect the validated Fabric module tree.',params:[]},
 {path:'diagnosis fabric stats',operation:'stats',description:'Inspect actual per-port execution counters.',params:[]},
 {path:'diagnosis fabric resolve',operation:'resolve',description:'Resolve an exact registered API ID to its logical module route.',params:[{name:'Id',type:'string',required:true}]},
 {path:'diagnosis fabric audit',operation:'audit',description:'Query recent actual audit events in this runtime.',params:[{name:'Limit',type:'integer'},{name:'Trace',type:'string'},{name:'Event',type:'string'}]},
 {path:'diagnosis fabric audit stats',operation:'audit.stats',description:'Inspect asynchronous audit sink counters.',params:[]},
 {path:'diagnosis fabric limit get',operation:'limit.get',description:'Read persistent per-port admission policy.',params:[]},
 {path:'diagnosis fabric limit configure',operation:'limit.configure',description:'Set database and extension port limits; 0 disables port-specific bound.',mutation:true,params:[{name:'Database',type:'integer'},{name:'Extension',type:'integer'},{name:'Revision',type:'integer',required:true},{name:'Confirm',type:'switch'}]}
];
