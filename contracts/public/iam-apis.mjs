import {apiContract} from './api-contract.mjs';
const contract=(id,description,request,response,example={})=>apiContract(id,description,request,response,{request:example,response:{}});
export const iamContracts=[
 contract('iam.visitor.ensure','Resolve current browser identity or issue a rolling visitor ticket.',{visitorToken:'opaque credential (gateway only)',userToken:'opaque credential (gateway only)',touch:'boolean'},{identity:'principal summary',visitorToken:'gateway-only credential'}),
 contract('iam.oauth.begin','Begin one-time OAuth authorization.',{providerId:'registered provider ID'},{location:'authorization URL',browserToken:'gateway-only credential'},{providerId:'google'}),
 contract('iam.oauth.complete','Verify OAuth callback and rotate user session.',{state:'one-time state',browserToken:'browser binding',code:'authorization code'},{identity:'principal summary',userToken:'gateway-only credential'}),
 contract('iam.session.revoke','Revoke user session and restore visitor identity.',{userToken:'gateway-only credential',visitorToken:'gateway-only credential'},{identity:'principal summary'}),
 contract('iam.provider.list','Enumerate configured identity providers.',{}, {providers:'string[]'}),
 contract('net.provider.list','List registered network route capabilities.',{}, {routes:'array'}),
 contract('net.request.execute','Execute allowlisted network service route (trusted host only).',{id:'registered route',body:'optional provider form',timeoutMs:'integer'},{response:'provider JSON'}),
 ...['policy','configure','visitor','put-flow','consume-flow','login','session','revoke','audit','logs','cleanup'].map(op=>contract('database.iam.'+op,'DB02 IAM storage capability: '+op,{payload:'trusted IAM store request'},{result:'IAM store result'}))
];
export const iamCommands=[
 {path:'diagnosis iam policy get',operation:'policy',description:'Read authoritative IAM/NET policy.',params:[]},
 {path:'diagnosis iam policy configure',operation:'configure',description:'Update IAM/NET policy via shared DB02 revision CAS.',mutation:true,params:[{name:'Revision',type:'integer',required:true},...['VisitorDays','VisitorTouchMin','SessionMinutes','OAuthSeconds','TimeoutMs'].map(name=>({name,type:'integer'})),{name:'Confirm',type:'switch'}]},
 {path:'diagnosis iam audit',operation:'logs',description:'Query persisted DB02 identity audit by principal or event.',params:[{name:'User',type:'string'},{name:'PrincipalType',type:'string'},{name:'Event',type:'string'},{name:'Hours',type:'integer'},{name:'Limit',type:'integer'},{name:'Cursor',type:'string'}]},
];
