// Single command specification consumed by Diagnosis and the trusted backend.
const str=(name,required=false)=>({name,type:'string',required});
const list=(name,required=false)=>({name,type:'list',required});
const integer=(name,required=false)=>({name,type:'integer',required});
const choice=(name,values,required=false)=>({name,type:'enum',values,required});
const sw=name=>({name,type:'switch'});
const page=[integer('Limit'),str('Cursor')];
const filters=[list('Id'),list('Module'),list('Type'),list('Transport'),list('Status'),str('Search'),...page];
const format=[sw('Full'),choice('Format',['json'])];
const revisions=[integer('Revision',true),sw('Confirm')];
const resetParams=[sw('DryRun'),str('Plan'),integer('Revision'),sw('Confirm')];
const command=(suffix,description,params,operation=suffix)=>({path:'diagnosis system '+suffix,description,params,operation});
export const systemCommands=[
  command('api list','List real registered contracts, including declarations without active handlers.',filters),
  command('api search','Search registered contracts.',filters,'api list'),
  command('api describe','Read detailed contracts.',[...filters,...format]),
  command('api example','Read request and response examples.',[...filters,...format]),
  command('api status','Read contract binding status.',filters,'api list'),
  command('api dependency','Inspect declared API dependencies.',[...filters,...format]),
  command('api version','Inspect registered versions.',filters,'api list'),
  command('api validate','Check API dependency declarations.',filters),
  command('api identity list','Read identity and revision.',filters,'api list'),
  command('api identity get','Read exact API identities.',[list('Id',true),...page]),
  command('api identity set','Switch exact API identities. Requires revision and confirmation.',[list('Id',true),choice('Type',['sapi','mapi'],true),...revisions]),
  command('api identity reset','Restore exact API default identities.',[list('Id',true),...revisions]),
  command('reset list','List registered reset targets.',[list('Module'),...page]),
  command('reset describe','Describe exact reset targets.',[list('Target',true)]),
  command('reset precise','Preview or execute one functional reset.',[list('Target',true),...resetParams]),
  command('reset partial','Preview or execute module resets.',[list('Module',true),...resetParams]),
  command('reset global','Preview or execute global reset; requires additional confirmation.',[...resetParams,sw('ConfirmGlobal')]),
  command('reset status','Inspect reset job.',[str('Id',true)]),
  command('reset history','List reset jobs.',page)
];
