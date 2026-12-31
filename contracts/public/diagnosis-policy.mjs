const fail=(code,message)=>{throw Object.assign(Error(message),{code});};
export const ADMIN_ID='00000000-0000-4000-8000-000000000001';
export const uuid=s=>typeof s==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(s);
const humanScopes=['identity.read','log.read','agent.manage'];
const adminScopes=[...humanScopes,'system.read','parameter.read','parameter.write','iam.manage','net.read','task.read','task.run'];
export const storageDelegationScopes=Object.freeze(['storage.read','storage.write']);
export const permissions=role=>role==='admin'?adminScopes:['visitor','user','member'].includes(role)?humanScopes:[];
const publicActor=a=>({id:a.id,role:a.role,actorType:a.actorType,scopes:a.scopes,...(a.memberLevel!=null?{memberLevel:a.memberLevel,memberName:a.memberName}:{}),...(a.tokenId?{tokenId:a.tokenId}:{}),...(a.expiresAt?{expiresAt:a.expiresAt}:{})});
export {publicActor};
export function auditFilters(args){
 const hours=args.hours??12,limit=args.limit??20,cursor=args.cursor??null;
 if(!Number.isInteger(hours)||hours<1||hours>744||!Number.isInteger(limit)||limit<1||limit>100||cursor!==null&&!/^\d{1,19}$/.test(cursor))fail('INVALID_REQUEST','Invalid audit page.');
 if(args.user!=null&&!uuid(args.user)||args.tokenId!=null&&!uuid(args.tokenId)||args.traceId!=null&&!uuid(args.traceId)||args.actorType!=null&&!['user','admin','agent'].includes(args.actorType)||args.transport!=null&&!['web','mcp','internal'].includes(args.transport)||args.event!=null&&(typeof args.event!=='string'||args.event.length>80))fail('INVALID_REQUEST','Invalid audit filter.');
 if(args.provider!=null&&(typeof args.provider!=='string'||!/^[-a-z0-9.]{1,64}$/.test(args.provider)))fail('INVALID_REQUEST','Invalid provider filter.');
 if(args.consistency!==undefined&&!['strong','eventual'].includes(args.consistency))fail('INVALID_REQUEST','Invalid consistency.');
 if(args.at!==undefined&&(typeof args.at!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(args.at)||!Number.isFinite(Date.parse(args.at))))fail('INVALID_REQUEST','Use an ISO timestamp with timezone.');
 return {...args,hours,limit,cursor,at:args.at?new Date(args.at).toISOString():new Date().toISOString(),consistency:args.consistency??'strong'};
}
