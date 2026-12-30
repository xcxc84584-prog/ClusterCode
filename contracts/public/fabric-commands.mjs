// Public command metadata only; executable Fabric remains server-side.
export const fabricCommands=[
 {path:'diagnosis fabric topology',operation:'topology',description:'Inspect the validated Fabric module tree.',params:[]},
 {path:'diagnosis fabric stats',operation:'stats',description:'Inspect actual per-port execution counters.',params:[]},
 {path:'diagnosis fabric resolve',operation:'resolve',description:'Resolve an exact registered API ID to its logical module route.',params:[{name:'Id',type:'string',required:true}]}
];
