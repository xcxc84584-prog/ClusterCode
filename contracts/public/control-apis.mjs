import {apiContract} from './api-contract.mjs';
import {systemCommands} from './system-commands.mjs';
const p=(name,type='string',required=false)=>({name,type,required});
const command=(suffix,description,params=[],write=false)=>({path:'diagnosis '+suffix,description,params,scope:write?'parameter.write':'system.read',admin:true,human:write,apiId:'diagnosis.'+suffix.replaceAll(' ','.')});
export const controlCommands=[
 ...systemCommands.filter(d=>d.operation.startsWith('reset ')||['api identity set','api identity reset'].includes(d.operation)).map(d=>({...d,scope:'parameter.write',admin:true,human:true,apiId:'diagnosis.'+d.operation.replaceAll(' ','.')})),
 command('system config status','Read committed control revisions and effective runtime state.'),
 command('system module list','Read bound API, command, log and reset registrations.'),
 command('iam level list','Read extensible member level registry.',[p('After','integer'),p('Limit','integer')]),
 command('iam level register','Register an immutable member level ID and name.',[p('Id','integer',true),p('Name','string',true),p('Confirm','switch')],true),
 command('iam identity get','Inspect current principal identity and revision.',[p('Id','string',true)]),
 command('iam identity set','CAS assign membership or blacklist a principal.',[p('Id','string',true),p('Type','string',true),p('Level','integer'),p('Revision','integer',true),p('Confirm','switch')],true),
 command('supplier provider list','Inspect registered provider capabilities and observed metrics.'),
 command('supplier provider probe','Run a read-only probe on an enabled provider capability.',[p('Capability','string',true),p('Provider')]),
 {...command('log observation list','Read durable operational observations (client reports and sampled provider events).',[p('Kind'),p('User'),p('PrincipalType'),p('Event'),p('Provider'),p('Capability'),p('Outcome'),p('At'),p('Hours','integer'),p('Limit','integer'),p('Cursor')]),scope:'log.read',human:true},
 command('supplier observations durable','Read persisted sampled provider observations across runtime instances.',[p('Minutes','integer',true)]),
 command('supplier observations query','Read bounded current-runtime provider latency and operation samples.',[p('Minutes','integer',true)]),
 command('supplier metrics query','Read provider-labelled persisted audit counts, not total traffic.',[p('Minutes','integer',true)]),
 command('supplier capability status','Inspect a capability without secrets.',[p('Capability','string',true)]),
 command('supplier capability switch','Select a configured registered provider.',[p('Capability','string',true),p('Provider','string',true),p('Revision','integer',true),p('Confirm','switch')],true),
 command('supplier capability disable','Disable a registered capability when permitted.',[p('Capability','string',true),p('Provider','string',true),p('Revision','integer',true),p('Confirm','switch')],true),
 command('supplier capability enable','Re-enable an existing configured capability.',[p('Capability','string',true),p('Provider','string',true),p('Revision','integer',true),p('Confirm','switch')],true),
 {path:'diagnosis storage branch list',description:'List file-level branches for a virtual path.',params:[p('Path','string',true),p('Account'),p('Archived','switch')],scope:'identity.read',admin:false,human:false,apiId:'diagnosis.storage.branch.list'},
 {path:'diagnosis storage pointer get',description:'Inspect device or account pointer for a virtual path.',params:[p('Path','string',true),p('Scope'),p('Device'),p('Account')],scope:'identity.read',admin:false,human:false,apiId:'diagnosis.storage.pointer.get'},
 {path:'diagnosis storage pointer select',description:'Select a file-level branch or revision for device or account scope.',params:[p('Path','string',true),p('Branch','string',true),p('Revision'),p('Scope'),p('Device'),p('Account'),p('Plan'),p('Confirm','switch')],scope:'identity.read',admin:false,human:false,apiId:'diagnosis.storage.pointer.select'},
 {path:'diagnosis storage pointer reset',description:'Reset device or account pointer for a virtual path back to latest.',params:[p('Path','string',true),p('Scope'),p('Device'),p('Account'),p('Plan'),p('Confirm','switch')],scope:'identity.read',admin:false,human:false,apiId:'diagnosis.storage.pointer.reset'},
 {path:'diagnosis storage pointer status',description:'Inspect a durable pointer operation status.',params:[p('Id','string',true),p('Account')],scope:'identity.read',admin:false,human:false,apiId:'diagnosis.storage.pointer.status'},
 {path:'diagnosis storage pointer cancel',description:'Cancel a pending non-completed pointer operation.',params:[p('Id','string',true),p('Account')],scope:'identity.read',admin:false,human:false,apiId:'diagnosis.storage.pointer.cancel'},
 {path:'diagnosis storage device list',description:'List registered devices for the scoped account.',params:[p('Account')],scope:'identity.read',admin:false,human:false,apiId:'diagnosis.storage.device.list'},
 {path:'diagnosis storage device revoke',description:'Revoke a registered device and clear its sparse pointers.',params:[p('Device','string',true),p('Account'),p('Confirm','switch')],scope:'identity.read',admin:false,human:false,apiId:'diagnosis.storage.device.revoke'}
];
const c=(op,description,request,response,example)=>apiContract('database.control.'+op,description,request,response,{request:example,response:{revision:0}});
export const controlContracts=[
 c('memberlevels','Read member level registry.',{after:'integer?',limit:'integer?'},{items:'level mapping[]',nextCursor:'integer|null'},{}),
 c('memberregister','Register unique level ID and name.',{id:'integer',name:'string'},{id:'integer',name:'string'},{id:4,name:'enterprise'}),
 c('principal','Read current identity policy.',{id:'UUID'},{type:'blacklist|member|user|visitor',revision:'integer'},{id:'<uuid>'}),
 c('principalset','CAS membership or blacklist state.',{id:'UUID',type:'string',level:'integer?',revision:'integer'},{type:'string',revision:'integer'},{id:'<uuid>',type:'member',level:1,revision:0}),
 c('get','Read authoritative global configuration revision vector.',{},{revision:'integer',runtimeRevision:'integer',iamRevision:'integer',identities:'map',disabled:'map',selected:'map',passwordEpoch:'integer'},{}),
 c('configure','CAS existing API identity or capability configuration.',{revision:'integer',identities:'map?',disabled:'map?',selected:'map?'},{revision:'integer'},{revision:0,identities:{}}),
 c('plan','Persist trusted reset preview.',{id:'UUID',owner:'UUID',plan:'validated reset plan',seconds:'integer'},{id:'UUID',expiresAt:'timestamp'},{id:'<uuid>',owner:'<uuid>',plan:{},seconds:300}),
 c('reset','Commit exact preview atomically to configuration authority.',{id:'UUID',owner:'UUID',revision:'integer',scope:'string',selectors:'string[]'},{id:'UUID',status:'committed',desired:'revision vector'},{id:'<uuid>',owner:'<uuid>',revision:0,scope:'global',selectors:[]}),
 c('status','Read durable reset status.',{id:'UUID',owner:'UUID'},{id:'UUID',status:'string'},{id:'<uuid>',owner:'<uuid>'}),
 c('metrics','Aggregate actual provider-labelled audit events.',{minutes:'integer 5–43200'},{items:'provider audit counts[]'},{minutes:60}),
 c('observationappend','Append one bounded validated operational event batch.',{traceId:'UUID',kind:'ui|provider',rows:'safe observation records[]'},{inserted:'integer'},{traceId:'<uuid>',kind:'ui',rows:[]}),
 c('observationquery','Query persisted bounded operational records.',{kind:'ui|provider?',user:'UUID?',event:'string?',hours:'integer?',at:'ISO timestamp?',limit:'integer?',cursor:'string?'},{items:'observation[]',nextCursor:'string|null',at:'ISO timestamp'},{hours:12,limit:50}),
 c('observationmetrics','Aggregate sampled provider observations, without estimating total traffic.',{minutes:'integer'},{items:'provider observation metrics[]'},{minutes:60}),
 c('observationcleanup','Delete one bounded batch of expired operational observations only.',{batch:'integer'},{deleted:'integer',more:'boolean'},{batch:1000}),
 c('history','Page durable reset plans and results.',{owner:'UUID',limit:'integer?',cursor:'UUID?'},{items:'job[]',nextCursor:'UUID|null'},{owner:'<uuid>',limit:20})
];
