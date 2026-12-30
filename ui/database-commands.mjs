// Shared transport definitions. No provider code or credentials in the browser.
const str=(name,required=false)=>({name,type:'string',required});
const list=(name,required=false)=>({name,type:'list',required});
const num=(name,required=false)=>({name,type:'integer',required});
const sw=name=>({name,type:'switch'});
const choice=(name,values)=>({name,type:'enum',values});
const page=[num('Limit'),str('Cursor')],rev=[num('Revision',true),{name:'Confirm',type:'switch'}];
const cmd=(suffix,description,params=[],mutation=false)=>({path:'diagnosis database '+suffix,operation:suffix.replaceAll(' ','.'),description,params:mutation?[...params,...rev]:params,mutation});
export const databaseCommands=[
 cmd('provider list','List registered provider adapters.',page),
 cmd('cluster list','List the three cluster classes.',page),
 cmd('cluster describe','Describe a cluster and its nodes.',[str('Id',true)]),
 cmd('node list','List actual registered nodes.',[list('Id'),list('Cluster'),str('Search'),...page]),
 cmd('node describe','Read exact nodes and observations.',[list('Id',true),...page]),
 cmd('node register','Register metadata and an environment reference; does not connect.',[str('Id',true),str('Cluster',true),str('Provider'),str('Group',true),str('Project'),str('Branch'),str('Compute'),str('Endpoint',true),str('Credential',true),choice('Role',['primary','replica'])],true),
 cmd('node validate','Validate endpoint, role and storage identity; initialize managed schema.',[str('Id',true)],true),
 cmd('node health','Actively check one registered node.',[str('Id',true)]),
 cmd('node drain','Stop admission to a node; retain routes.',[str('Id',true)],true),
 cmd('node remove','Remove an unused drained node; does not delete database data.',[str('Id',true)],true),
 cmd('topology get','Read topology and revision.'),
 cmd('shard list','List allocated logical shards.',[str('Cluster'),...page]),
 cmd('shard locate','Locate a managed storage key.',[str('Cluster'),str('Namespace',true),str('Key',true)]),
 cmd('shard migrate','Quiesce operations, copy and verify shard, then update routing.',[str('Cluster',true),num('Shard',true),str('Target',true)],true),
 cmd('routing status','Read current routing parameters and observations.'),
 cmd('routing configure','Update bounded routing parameters.',[num('MaxActive'),num('HealthMs'),num('BreakerMs'),num('Failures'),str('Weights')],true),
 cmd('storage purge','Purge at most 1000 expired DB01 records.',[str('Id',true)],true),
 cmd('backup list','List indexed DB03 shard backups.',page),
 cmd('backup create','Create a complete managed DB02 shard or cluster backup.',[num('Shard'),sw('All'),str('Target')],true),
 cmd('backup verify','Check a stored backup checksum.',[str('Id',true)]),
 cmd('backup restore','Restore and verify a shard on a non-serving target; optional explicit activation of an older snapshot.',[str('Id',true),str('Target',true),num('Shard'),sw('Activate'),sw('AcceptDataLoss')],true),
 cmd('backup delete','Explicitly delete a selected backup.',[str('Id',true)],true),
 cmd('metrics query','Read observed database metrics.',[str('X',true),str('Y',true),str('Range',true),str('Node')])
];
export const databaseMetrics=[
 ['database.capacity.used','Database used size','bytes'],
 ['database.capacity.total','Database capacity total','bytes'],
 ['database.request.active','Database active requests','requests'],
 ['database.request.latency','Database request latency','ms'],
 ['database.request.count','Database request count','requests'],
 ['database.request.failure-rate','Database failure rate','%']
].map(([id,label,unit])=>({id,label,unit,kind:'number',dataset:'database',grain:['time','node']}));
