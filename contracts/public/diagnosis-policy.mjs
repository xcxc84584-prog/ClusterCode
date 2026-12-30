const fail=(code,message)=>{throw Object.assign(Error(message),{code});};
export const ADMIN_ID='00000000-0000-4000-8000-000000000001';
export const uuid=s=>typeof s==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(s);
const humanScopes=['identity.read','log.read','agent.manage'];
const adminScopes=[...humanScopes,'system.read','parameter.read','parameter.write','iam.manage','net.read','task.read','task.run'];
export const permissions=role=>role==='admin'?adminScopes:humanScopes;
const publicActor=a=>({id:a.id,role:a.role,actorType:a.actorType,scopes:a.scopes,...(a.tokenId?{tokenId:a.tokenId}:{}),...(a.expiresAt?{expiresAt:a.expiresAt}:{})});
export {publicActor};
export function auditFilters(args){
 const hours=args.hours??12,limit=args.limit??20,cursor=args.cursor??null;
 if(!Number.isInteger(hours)||hours<1||hours>744||!Number.isInteger(limit)||limit<1||limit>100||cursor!==null&&!/^\d{1,19}$/.test(cursor))fail('INVALID_REQUEST','Invalid audit page.');
 if(args.user!=null&&!uuid(args.user)||args.tokenId!=null&&!uuid(args.tokenId)||args.actorType!=null&&!['user','admin','agent'].includes(args.actorType)||args.transport!=null&&!['web','mcp','internal'].includes(args.transport)||args.event!=null&&(typeof args.event!=='string'||args.event.length>80))fail('INVALID_REQUEST','Invalid audit filter.');
 return {...args,hours,limit,cursor};
}
