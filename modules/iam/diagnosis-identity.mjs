import {loginKind} from '../../contracts/public/identity-types.mjs';
import {fail} from '../../contracts/primitives.mjs';
import {createEdgeVerifier,digest,secret,validSecret} from './edge-password.mjs';
import {ADMIN_ID,uuid,permissions,storageDelegationScopes,auditFilters} from '../../contracts/public/diagnosis-policy.mjs';
const adminScopes=permissions('admin');
const allowedTokenScopes=role=>role==='visitor'||role==='blacklist'?permissions(role):[...permissions(role),...storageDelegationScopes];
export function createDiagnosisIdentity({call,resolveBrowser,passwordHash,selectVerifier,policy,now=Date.now,auditSink=()=>{},observePassword=work=>work()}){
 const defaultVerifier=createEdgeVerifier(passwordHash),selected=selectVerifier??(async()=>({id:'cloudflare',verifier:defaultVerifier}));
 async function passwordAuthority(ctx){const result=await selected(ctx);if(!result?.verifier?.configured)fail('SERVICE_UNAVAILABLE','Administrator password verifier unavailable.');return result;}
 async function generation(authority){const value=await authority.verifier.generation();return authority.id==='cloudflare'&&!authority.epoch?value:digest(authority.id+':'+(authority.epoch??0)+':'+value);}
 const db=(op,args,ctx)=>call('database.diagnosis.'+op,args,ctx);
 const audit=(operation,outcome,actor,ctx,targetId)=>db('audit',{operation,outcome,principalId:actor?.id,principalType:actor?.role,actorType:actor?.actorType,tokenId:actor?.tokenId,targetId,provider:operation==='iam.admin.authenticate'?(ctx.passwordProvider??'cloudflare'):undefined,transport:ctx.transport??'web',traceId:ctx.traceId},ctx);
 const completion=async(operation,actor,ctx,targetId)=>{try{await audit(operation,'ok',actor,{...ctx,signal:undefined,deadlineAt:Date.now()+policy().auditCompletionTimeoutMs},targetId);}catch{try{auditSink({event:'diagnosis.audit.failure',operation,traceId:ctx.traceId,principalId:actor.id,outcome:'failed'});}catch{}}};
 const owned=actor=>{if(!actor||actor.actorType==='agent')fail('PERMISSION_DENIED','A human identity is required.');return {owner:actor.id,role:loginKind(actor.role)};};
 const validId=id=>{if(!uuid(id))fail('INVALID_REQUEST','Invalid credential ID.');return id;};
 async function resolveCredential(token,kind,ctx){
  if(!validSecret(token))fail('INVALID_IDENTITY','Invalid or expired credential.');
  const row=await db('resolve',{hash:await digest(token),kind},ctx);
  if(!row)fail('INVALID_IDENTITY','Invalid or expired credential.');
  if(row.role==='admin'){
   const current=await generation(await passwordAuthority(ctx));
   if(row.generation!==current)fail('INVALID_IDENTITY','Invalid or expired credential.');
  }
  const allowed=allowedTokenScopes(row.role);
  const scopes=row.scopes.filter(s=>allowed.includes(s));
  return {id:row.owner,role:row.role,actorType:kind==='agent'?'agent':'admin',tokenId:row.id,scopes,expiresAt:row.expiresAt,...(row.role==='admin'?{credentialGeneration:row.generation}:{}),...(row.memberLevel!=null?{memberLevel:row.memberLevel,memberName:row.memberName}:{})};
 }
 async function issue(actor,kind,args,ctx,verifiedAuthority){
  const p=policy(),scope=kind==='admin'?adminScopes:args.scope??permissions(actor.role).filter(s=>s!=='agent.manage');
  const allowed=allowedTokenScopes(actor.role);
  if(!Array.isArray(scope)||!scope.length||scope.some(s=>!allowed.includes(s)||kind==='agent'&&s==='agent.manage'))fail('PERMISSION_DENIED','Invalid delegated scope.');
  const ttl=kind==='admin'?p.adminSessionSeconds:args.ttl===undefined?Math.min(p.agentTokenDefaultSeconds,p.agentTokenMaxSeconds):parseTTL(args.ttl);
  if(!Number.isInteger(ttl)||ttl<60||ttl>86400||kind==='agent'&&ttl>p.agentTokenMaxSeconds)fail('INVALID_REQUEST','Token lifetime must be 1 minute to configured maximum (24h cap).');
  // Visitor delegation cannot outlive the visitor identity. Admin delegates may
  // outlive the issuing browser session, but are invalidated by password rotation.
  const seconds=actor.role==='visitor'?Math.min(ttl,Math.floor((Date.parse(actor.expiresAt)-now())/1000)):ttl;
  if(!Number.isInteger(seconds)||seconds<60)fail('INVALID_IDENTITY','Identity expires too soon.');
  const name=args.name??(kind==='admin'?'Administrator session':'Agent');
  if(typeof name!=='string'||!name.trim()||name.length>80)fail('INVALID_REQUEST','Invalid token name.');
  const token=secret(),id=crypto.randomUUID(),credentialGeneration=actor.role==='admin'?await generation(verifiedAuthority??await passwordAuthority(ctx)):null;
  if(actor.role==='admin'&&actor.credentialGeneration!==undefined&&actor.credentialGeneration!==credentialGeneration)fail('INVALID_IDENTITY','Administrator verifier selection changed.');
  const row=await db('issue',{id,hash:await digest(token),owner:actor.id,role:loginKind(actor.role),kind,name,scopes:[...new Set(scope)],seconds,generation:credentialGeneration,maxActive:kind==='admin'?p.adminSessionMaxActive:p.agentTokenMaxActive,replaceHash:kind==='admin'&&validSecret(args.replaceToken)?await digest(args.replaceToken):null},ctx);
  return {...row,token};
 }
 function parseTTL(value){const m=/^(\d{1,5})([smhd])$/.exec(value??'');return m?Number(m[1])*({s:1,m:60,h:3600,d:86400}[m[2]]):NaN;}
 return {
  async authenticate({password,replaceToken},ctx){
   const authority=await passwordAuthority(ctx);ctx={...ctx,passwordProvider:authority.id};
   const actor={id:ADMIN_ID,role:'admin',actorType:'admin',scopes:adminScopes};
   if(!await observePassword(()=>authority.verifier.verify(password),ctx,authority.id)){await audit('iam.admin.authenticate','failed',actor,ctx);fail('INVALID_CREDENTIALS','Invalid administrator credentials.');}
   const reply=await issue(actor,'admin',{replaceToken},ctx,authority);await completion('iam.admin.authenticate',{...actor,tokenId:reply.id},ctx,reply.id);return reply;
  },
  async logout({token},ctx){if(!validSecret(token))return {revoked:false};const hash=await digest(token),row=await db('resolve',{hash,kind:'admin'},ctx);const revoked=!!(await db('revoke',{hash,kind:'admin'},ctx)).revoked;if(row&&revoked)await completion('iam.admin.logout',{id:row.owner,role:row.role,actorType:'admin',tokenId:row.id},ctx,row.id);return {revoked};},
  async resolve({mode,token,visitorToken,userToken},ctx){
   if(mode==='agent')return resolveCredential(token,'agent',ctx);
   if(mode==='admin')return resolveCredential(token,'admin',ctx);
   if(mode!=='user')fail('INVALID_IDENTITY','Invalid mode.');
   const {identity}=await resolveBrowser({visitorToken,userToken,touch:false,readOnly:true},ctx);
   if(!identity||identity.type==='blacklist')fail('INVALID_IDENTITY','Current visitor or user session required.');
   return {id:identity.id,role:identity.type,actorType:'user',scopes:permissions(identity.type),expiresAt:identity.expiresAt,...(identity.memberLevel!=null?{memberLevel:identity.memberLevel,memberName:identity.memberName}:{})};
  },
  validate:({token},ctx)=>resolveCredential(token,'agent',ctx),
  create:(args,ctx)=>{owned(ctx.actor);return issue(ctx.actor,'agent',args,ctx);},
  list:(args,ctx)=>{const limit=args.limit??20;if(!Number.isInteger(limit)||limit<1||limit>100)fail('INVALID_REQUEST','Invalid limit.');return db('list',{...owned(ctx.actor),limit,cursor:args.cursor?validId(args.cursor):null},ctx);},
  async describe(args,ctx){const row=await db('describe',{...owned(ctx.actor),id:validId(args.id)},ctx);if(!row)fail('PERMISSION_DENIED','Credential not found.');return row;},
  revoke(args,ctx){if(!!args.all===!!args.id)fail('INVALID_REQUEST','Specify either -Id or -All.');return db('revoke',{...owned(ctx.actor),kind:'agent',id:args.id?validId(args.id):null,all:!!args.all},ctx);},
  history(args,ctx){const {owner}=owned(ctx.actor);return db('logs',auditFilters({user:owner,tokenId:validId(args.id),hours:args.hours,limit:args.limit,cursor:args.cursor}),ctx);}
 };
}
