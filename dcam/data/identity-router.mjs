// Relational adapter boundary. No arbitrary endpoint, SQL, hidden write retry,
// or global fanout. Placement and health algorithms are composed by the host.
import {fail} from '../../contracts/primitives.mjs';
import {ADMIN_ID,uuid} from '../../contracts/public/diagnosis-policy.mjs';
const controlOps=['policy','configure','runtimeGet','runtimeConfigure','taskClaim','taskSave','taskStatus'];
const optionalControl=['controlGet','controlConfigure','controlPlan','controlReset','controlStatus','controlHistory','controlMetrics','controlMemberlevels','controlMemberregister','controlPrincipal','controlPrincipalset','controlObservationappend','controlObservationquery','controlObservationmetrics','controlObservationcleanup'];
const opaqueOps=['visitor','session','revoke','putFlow','consumeFlow','login','diagnosisResolve'];
const ownerOps=['diagnosisIssue','diagnosisList','diagnosisDescribe','diagnosisRevoke','diagnosisAudit','diagnosisLogs','audit','logs','cleanup'];
const readOps=new Set(['diagnosisLogs','logs']);
const all=[...controlOps,...opaqueOps,...ownerOps];
function locator(op,a){
 // Only routing keys (digests, IDs, provider identity) are sent to the directory.
 const owner=a.owner??a.principalId??a.user??(op==='visitor'&&a.create?a.id:null)??null,admin=a.role==='admin'||a.principalType==='admin'||owner===ADMIN_ID;
 return {operation:op,owner,admin,hash:a.hash??null,oldHash:a.oldHash??null,stateHash:a.stateHash??null,issuer:a.issuer??null,subject:a.subject??null,id:a.id??null,kind:a.kind??null,create:a.create??false};
}
export function createIdentityRouter({placement,routing,directory,global,policy,now=Date.now}){
 const groups=placement.groups(),multi=groups.length>1;
 // A multi-authority profile must inject durable, versioned credential lookup
 // and global maintenance/aggregation. No production multi-shard toggle exists.
 if(multi&&(typeof directory?.locate!=='function'||typeof global?.execute!=='function'))fail('CAPABILITY_UNAVAILABLE','Multiple identity authorities require a durable directory and global operations adapter.');
 if(groups.some(g=>all.some(op=>typeof g.primary.store[op]!=='function')))fail('INVALID_ADAPTER','Identity primary is missing a required operation.');
 for(const g of groups)for(const n of g.replicas)if(!n.verified||[...readOps].some(op=>typeof n.store[op]!=='function'))fail('REPLICA_UNVERIFIED','Replica must be verified against its group primary.');
 const replicas=new Map(groups.flatMap(g=>g.replicas.map(n=>[n.id,n])));
 const adapter={},halfOpen=new Set();
 function activePolicy(p){routing.configure({...routing.config(),maxActive:p.identityNodeMaxActive,healthMaxAge:p.identityReplicaHealthMs,maxFailures:p.identityBreakerFailures,breakerMs:p.identityBreakerCooldownMs});}
 activePolicy(policy());
 async function run(n,op,args,ctx){
  if(ctx.signal?.aborted)fail('CANCELLED','Request cancelled before database operation.');
  const state=routing.state(n.id);
  if(state.active>=policy().identityNodeMaxActive||state.until>now()||halfOpen.has(n.id))fail('BACKPRESSURE','Identity node saturated or circuit open.');
  if(typeof n.store[op]!=='function')fail('CAPABILITY_UNAVAILABLE','Identity provider operation unavailable.');
  const recovering=state.until>0;
  if(recovering){if(state.active>0)fail('BACKPRESSURE','Waiting for earlier database operations before recovery.');halfOpen.add(n.id);}
  const expected=new Set(['INVALID_REQUEST','INVALID_VALUE','PERMISSION_DENIED','INVALID_IDENTITY','REVISION_CONFLICT','BACKPRESSURE','CANCELLED','UNKNOWN_TASK','UNKNOWN_SHARD','STALE_RESET_PLAN','UNKNOWN_RESET_JOB']);
  try{
   const result=await routing.run(n,async()=>{try{return {value:await n.store[op](args,ctx)};}catch(error){if(ctx.signal?.aborted||expected.has(error.code))return {error};throw error;}},{neutral:r=>ctx.signal?.aborted||['BACKPRESSURE','CANCELLED'].includes(r.error?.code)});
   // Domain outcomes prove the transport answered; a cancelled invocation does
   // not prove recovery. A late success cannot close a circuit opened later.
   if(!ctx.signal?.aborted&&(!result.error||!['BACKPRESSURE','CANCELLED'].includes(result.error.code))&&(recovering||routing.state(n.id).until===0)){if(n.role==='primary')routing.health(n.id,{});else if(recovering)routing.recovered(n.id);}
   if(result.error)throw result.error;
   return result.value;
  }finally{if(recovering)halfOpen.delete(n.id);}
 }
 function globalRead(op,a){return readOps.has(op)&&!a.user;}
 async function choose(op,a,ctx){
  if(controlOps.includes(op)||optionalControl.includes(op))return placement.group(placement.control);
  if(!multi)return groups[0];
  const key=locator(op,a);
  // Admin credentials (including re-login) use only the control group. Hash-only
  // agent lookups must use the directory; they can be admin or ordinary users.
  if(key.admin&&!(op==='diagnosisIssue'&&key.kind==='agent')||op==='diagnosisResolve'&&key.kind==='admin'||op==='diagnosisRevoke'&&key.kind==='admin'||!key.owner&&['audit','diagnosisAudit'].includes(op))return placement.group(placement.control);
  const route=await directory.locate(key,{revision:placement.revision,signal:ctx.signal});
  if(!route||route.revision!==placement.revision||typeof route.group!=='string')fail('ROUTE_UNAVAILABLE','Identity directory has no current authoritative route.');
  const g=placement.group(route.group);
  // Existing OAuth subject mappings and new principal reservations must come
  // from the durable directory. A random candidate ID alone is not authority.
  if(op==='login'){
   if(!uuid(route.principalId)||placement.owner(route.principalId).id!==g.id)fail('ROUTE_UNAVAILABLE','OAuth subject has no durable principal placement.');
   return {...g,principalId:route.principalId};
  }
  if(key.admin?g.id!==placement.control:key.owner&&placement.owner(key.owner).id!==g.id)fail('ROUTE_UNAVAILABLE','Identity directory disagrees with bucket ownership.');
  return g;
 }
 const obs={active:0,accepted:0,dropped:0};
 const obsCap=()=>{const p=policy();return Math.max(1,Math.min(p.observationWriteConcurrency,Math.floor(p.identityNodeMaxActive*0.25)));};
 for(const op of [...all,...optionalControl.filter(op=>typeof placement.group(placement.control).primary.store[op]==='function')])adapter[op]=async(args={},ctx={})=>{
  if(multi&&['controlMemberlevels','controlMemberregister','controlPrincipal','controlPrincipalset'].includes(op))fail('CAPABILITY_UNAVAILABLE','Membership requires an authority-wide identity coordinator.');
  if(multi&&(op==='cleanup'||globalRead(op,args)))return global.execute(op,args,{...ctx,revision:placement.revision});
  const isObs=op==='controlObservationappend';
  if(isObs){
   const cap=obsCap();
   if(obs.active>=cap){obs.dropped++;fail('BACKPRESSURE','Observation write budget saturated.');}
   obs.active++;obs.accepted++;
  }
  try{
   const group=await choose(op,args,ctx);
   if(multi&&op==='login'&&args.oldHash){
    const previous=await choose('session',{hash:args.oldHash},ctx);
    if(previous.id!==group.id)fail('ROUTE_UNAVAILABLE','Cross-authority session replacement requires a migration coordinator.');
   }
   if(readOps.has(op)&&args.consistency==='eventual'){
    const maxLag=policy().identityReplicaMaxLagMs;
    const candidates=group.replicas.filter(n=>{const state=routing.state(n.id);return state.replicationLagMs!==null&&state.replicationLagMs<=maxLag;});
    const replica=routing.choose(candidates);
    if(replica)try{return await run(replica,op,args,ctx);}catch(error){if(ctx.signal?.aborted)throw error;/* read-only fallback within the same authority */}
   }
   return await run(group.primary,op,op==='login'&&multi?{...args,id:group.principalId,expectedPrincipalId:group.principalId}:args,ctx);
  }finally{if(isObs)obs.active--;}
 };
 adapter.observationStats=()=>({...obs,cap:obsCap()});
 adapter.setRuntimePolicy=p=>{activePolicy(p);for(const g of groups)for(const n of [g.primary,...g.replicas])n.store.setRuntimePolicy?.(p);};
 adapter.identityTopology=()=>({...placement.describe(),mode:multi?'directory-routed':'single-authority',activePrimary:groups[0]?.primary?.id??'db02-primary',horizontalScalingReady:multi,writeFailover:'external-fenced-promotion-required',singlePointsOfFailure:groups.map(g=>g.primary.id),observations:groups.flatMap(g=>[g.primary,...g.replicas].map(n=>({id:n.id,role:n.role,...routing.state(n.id),circuit:halfOpen.has(n.id)?'half-open':routing.state(n.id).until>now()?'open':routing.state(n.id).until>0?'recovery-ready':'closed'})))});
 adapter.identityPlan=args=>placement.plan(args);
 // Host-only provider observations (never caller assertions). Unknown/stale lag
 // cannot admit a replica. Primary remains pinned even if saturated/unavailable.
 adapter.observeReplica=(id,observation)=>{if(!replicas.has(id))fail('UNKNOWN_NODE','Unknown verified replica.');routing.health(id,observation);};
 return adapter;
}
