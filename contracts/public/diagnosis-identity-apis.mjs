import {apiContract} from './api-contract.mjs';
const str=(name,required=false)=>({name,type:'string',required});
const num=(name,required=false)=>({name,type:'integer',required});
const list=(name,required=false)=>({name,type:'list',required});
const choice=(name,values)=>({name,type:'enum',values});
const sw=name=>({name,type:'switch'});
const cmd=(suffix,description,params,scope,apiId,admin=false,human=false)=>({path:'diagnosis '+suffix,description,params,scope,apiId,admin,human});
export const diagnosisCommands=[
 cmd('whoami','Current verified principal and actor.',[],'identity.read','diagnosis.identity.get'),
 cmd('agent token create','Issue a bounded delegated token. Shown only once.',[str('Name'),str('TTL'),list('Scope')],'agent.manage','iam.agent.token.create',false,true),
 cmd('agent token list','List own delegated tokens, never secret values.',[num('Limit'),str('Cursor')],'agent.manage','iam.agent.token.list',false,true),
 cmd('agent token describe','Read own delegated token metadata.',[str('Id',true)],'agent.manage','iam.agent.token.describe',false,true),
 cmd('agent token revoke','Revoke owned token(s).',[str('Id'),sw('All')],'agent.manage','iam.agent.token.revoke',false,true),
 cmd('agent token history','Read own agent audit records.',[str('Id',true),num('Hours'),num('Limit'),str('Cursor')],'agent.manage','iam.agent.token.history',false,true),
 cmd('log event list','Read bounded identity audit records.',[sw('Self'),str('User'),str('ActorType'),str('Agent'),str('Trace'),str('Transport'),str('Window'),str('At'),str('Event'),str('Provider'),num('Limit'),str('Cursor'),choice('Consistency',['strong','eventual'])],'log.read','diagnosis.log.query'),
 cmd('database identity topology','Inspect DB02 identity authority placement and node metrics.',[],'system.read','database.identity.topology',true),
 cmd('database identity shard plan','Plan an identity virtual bucket relocation (not execution).',[num('Shard',true),str('Target',true),num('Revision',true)],'system.read','database.identity.plan',true),
 cmd('net provider list','List active edge provider routes.',[],'net.read','net.provider.list',true),
 cmd('system health check','Inspect current runtime and authoritative identity policy.',[],'system.read','diagnosis.health',true),
 cmd('parameter list','List edge runtime and IAM tunable parameters.',[str('Module')],'parameter.read','diagnosis.parameter.list',true),
 cmd('parameter get','Read parameter value and revision.',[str('Id',true)],'parameter.read','diagnosis.parameter.get',true),
 cmd('parameter set','Compare-and-swap an edge parameter.',[str('Id',true),str('Value',true),num('Revision',true),sw('Confirm')],'parameter.write','diagnosis.parameter.set',true),
];
export const diagnosisContract=(id,description,request,response,example,reply,dependencies=[])=>apiContract(id,description,request,response,{request:example,response:reply},{dependencies,errors:['INVALID_REQUEST','INVALID_IDENTITY','PERMISSION_DENIED','INVALID_CREDENTIALS','SERVICE_UNAVAILABLE','BACKPRESSURE','REVISION_CONFLICT','CANCELLED','UNKNOWN_COMMAND','CONFIRM_REQUIRED']});
const c=diagnosisContract,owner={id:'UUID',role:'member|user|visitor|admin',memberLevel:'integer?',memberName:'string?',actorType:'user|admin|agent',scopes:'string[]',tokenId:'UUID?'};
const opaque='high entropy opaque credential, never logged';
const meta={id:'UUID',name:'string',scopes:'string[]',expiresAt:'ISO timestamp',createdAt:'ISO timestamp',revokedAt:'ISO timestamp|null'};
const tokenRequest={name:'string?',ttl:'duration?',scope:'string[]?'};
const page={items:'metadata[]',nextCursor:'UUID|null'};
export const diagnosisIdentityContracts=[
 c('database.identity.topology','Inspect DB02 identity authorities, buckets, and observed node statistics.',{},{revision:'integer',control:'group ID',groups:'group metadata[]',buckets:'256 group IDs',observations:'node observations[]'},{},{revision:0,control:'db02-main',groups:[{id:'db02-main',primary:'db02-primary',buckets:256}]}),
 c('database.identity.plan','Preview a virtual identity bucket relocation; no data or route mutation.',{shard:'integer 0–255',target:'registered group ID',revision:'integer'},{revision:'integer',shard:'integer',source:'group ID',target:'group ID',executable:'false',requires:'string[]'},{shard:5,target:'db02-other',revision:0},{revision:0,shard:5,source:'db02-main',target:'db02-other',executable:false,requires:['fenced-writes']}),
 c('iam.admin.authenticate','Validate independently configured administrator password.',{password:opaque,replaceToken:'opaque admin cookie?'},{token:opaque,expiresAt:'ISO timestamp'},{password:'<redacted>'},{token:'<redacted>',expiresAt:'<timestamp>'},['database.diagnosis.issue','database.diagnosis.audit']),
 c('iam.admin.logout','Revoke current administrator session.',{token:opaque},{revoked:'boolean'},{token:'<redacted>'},{revoked:true},['database.diagnosis.revoke']),
 c('iam.diagnosis.resolve','Resolve server-verified browser, administrator or delegated actor.',{mode:'user|admin|agent',token:opaque,visitorToken:'opaque?',userToken:'opaque?'},owner,{mode:'user'},{id:'<uuid>',role:'visitor',actorType:'user',scopes:[]},['database.iam.policy','database.iam.session','database.iam.visitor','database.diagnosis.resolve']),
 c('iam.agent.token.create','Create scoped delegation, maximum 24 hours.',tokenRequest,{token:opaque,...meta},{ttl:'12h'},{token:'<redacted>',id:'<uuid>',expiresAt:'<timestamp>'},['database.diagnosis.issue']),
 c('iam.agent.token.validate','Resolve live delegated principal.',{token:opaque},owner,{token:'<redacted>'},{id:'<uuid>',role:'user',actorType:'agent'},['database.diagnosis.resolve']),
 c('iam.agent.token.list','List delegations owned by authenticated human.',{limit:'integer?',cursor:'UUID?'},page,{}, {items:[],nextCursor:null},['database.diagnosis.list']),
 c('iam.agent.token.describe','Read own token metadata.',{id:'UUID'},meta,{id:'<uuid>'},{id:'<uuid>'},['database.diagnosis.describe']),
 c('iam.agent.token.revoke','Revoke owned delegation or all owned delegations.',{id:'UUID?',all:'boolean?'},{revoked:'integer'},{all:true},{revoked:1},['database.diagnosis.revoke']),
 c('iam.agent.token.history','Read own token history.',{id:'UUID',hours:'integer?',limit:'integer?',cursor:'string?'},{items:'audit records[]',nextCursor:'string|null'},{id:'<uuid>'},{items:[],nextCursor:null},['database.diagnosis.logs']),
 c('database.diagnosis.issue','Atomically allocate a bounded active credential slot.',{hash:'digest',id:'UUID',owner:'UUID',role:'role',kind:'admin|agent',scopes:'string[]',seconds:'integer',generation:'digest?',maxActive:'integer',name:'string',replaceHash:'digest?'},meta,{kind:'agent',seconds:3600},{id:'<uuid>'}),
 c('database.diagnosis.resolve','Resolve an unexpired credential and live owner.',{hash:'digest',kind:'admin|agent'},'credential metadata or null',{hash:'<digest>',kind:'agent'},null),
 c('database.diagnosis.list','Page owned delegated credentials.',{owner:'UUID',role:'role',limit:'integer',cursor:'UUID?'},page,{limit:20},{items:[],nextCursor:null}),
 c('database.diagnosis.describe','Read owned delegation.',{owner:'UUID',role:'role',id:'UUID'},'metadata or null',{id:'<uuid>'},null),
 c('database.diagnosis.revoke','Revoke by verified ownership or exact credential digest.',{owner:'UUID?',role:'role?',id:'UUID?',all:'boolean?',hash:'digest?',kind:'admin|agent'},{revoked:'integer'},{id:'<uuid>',kind:'agent'},{revoked:1}),
 c('database.diagnosis.audit','Persist actor-aware audit without raw command arguments.',{principalId:'UUID?',principalType:'role?',actorType:'string?',tokenId:'UUID?',targetId:'UUID?',provider:'string?',transport:'string',operation:'string',outcome:'string',traceId:'UUID'},'void',{operation:'diagnosis.identity.get',outcome:'ok'},null),
 c('database.diagnosis.logs','Bounded paginated actor audit.',{user:'UUID?',actorType:'string?',tokenId:'UUID?',traceId:'UUID?',transport:'string?',event:'string?',provider:'string?',at:'ISO 8601 timestamp?',consistency:'strong|eventual',hours:'integer',limit:'integer',cursor:'string?'},{items:'audit records[]',nextCursor:'string|null'},{hours:12,limit:20},{items:[],nextCursor:null})
];
