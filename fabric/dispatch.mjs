import {randomUUID} from 'node:crypto';
import {fail} from '../contracts/primitives.mjs';
import {edgeAdmissionLeaseMs,createAdmission,reservedAdmission} from '../contracts/admission.mjs';

// One routing fabric per runtime; per-owner admission and failure counters.
// Registry authorizes and supplies the exact registered handler, never callers.
export function createFabric({tree,resolver,audit=()=>{},now=Date.now,limits={},edge=false}){
  const ports=new Map(),stats=new Map();
  let auditErrors=0;
  let policy={...limits};
  const chain=Symbol('fabric admission');
  const admission=createAdmission({now,leaseMs:edge?edgeAdmissionLeaseMs:0,onExpire:owner=>{state(owner).expired++;emit({event:'fabric.permit.expired',owner,outcome:'cancelled',code:'ADMISSION_EXPIRED'});}});
  const emit=e=>{try{audit(e);}catch{auditErrors++;}};
  function state(owner){if(!stats.has(owner))stats.set(owner,{accepted:0,completed:0,failed:0,rejected:0,expired:0});return stats.get(owner);}
  function mount(id){
    const children=new Map(tree.children(id).map(child=>[child,mount(child)]));
    const port=(packet,index,handler,args,context)=>{
      if(packet.path[index]!==id)fail('FABRIC_ROUTE_INVALID','Unexpected bridge.');
      if(index<packet.path.length-1){
        const next=packet.path[index+1],child=children.get(next);
        if(!child||!tree.direct(id,next))fail('FABRIC_ROUTE_INVALID','Only direct child bridges are permitted.');
        return child(packet,index+1,handler,args,context);
      }
      const s=state(id),limit=policy[id]||Infinity;
      const principal=context.actor??context.principal;const tags=principal?.id?{principalId:principal.id,principalType:principal.role??principal.kind}:{};
      const reject=(code,message)=>{s.rejected++;emit({...tags,event:'fabric.rejected',api:packet.id,owner:id,traceId:packet.traceId,outcome:'rejected',code,cause:'FABRIC_PORT_LIMIT',active:admission.active(id),limit});fail(code,message);};
      if(context.signal?.aborted)reject('CANCELLED','Request cancelled before execution.');
      // Only the private, live permit of this call chain can be inherited.
      // An independent call (even with the same Trace ID) still needs a slot.
      const parent=context[chain]?.get(id);
      if(parent&&!parent.permit.live())reject('CANCELLED','Parent permit expired.');
      const critical=context.admissionLane==='identity'||['storage.job.list','storage.job.status','storage.account.usage','storage.file.delete',
        'storage.device.register','storage.delete.ack','storage.pointer.ack'].includes(packet.id);
      const borrowed=Boolean(parent&&!parent.borrowed);
      const permit=borrowed?parent.permit:admission.acquire(id,limit,{critical,reserve:edge&&['iam','database','storage'].includes(id)?reservedAdmission(limit):0,deadlineAt:context.deadlineAt});
      if(!permit)reject('BACKPRESSURE','Module port is saturated.');
      if(borrowed)parent.borrowed=true;
      const nested=new Map(context[chain]);nested.set(id,{permit,borrowed:false});s.accepted++;
      const start=now();
      let finished=false;const finish=(outcome,error)=>{if(finished)return;finished=true;if(borrowed)parent.borrowed=false;else permit.release();s[outcome==='ok'?'completed':'failed']++;emit({...tags,event:'fabric.result',ts:new Date(now()).toISOString(),api:packet.id,owner:id,traceId:packet.traceId,outcome,durationMs:Math.max(0,now()-start),...(error?{code:error.code??'ERROR',cause:error.admissionCause}:{})});};
      emit({...tags,event:'fabric.request',ts:new Date(start).toISOString(),api:packet.id,owner:id,traceId:packet.traceId});
      try{
        const result=handler(args,{...context,traceId:packet.traceId,[chain]:nested});
        if(result&&typeof result.then==='function')return Promise.resolve(result).then(value=>{if(!permit.live()){const error=Object.assign(Error('Admission expired; reconcile operation outcome'),{code:'OUTCOME_UNKNOWN'});finish('failed',error);throw error;}finish('ok');return value;},error=>{finish('failed',error);throw error;});
        finish('ok');return result;
      }catch(error){finish('failed',error);throw error;}
    };
    ports.set(id,port);return port;
  }
  function validate(next){for(const [id,value] of Object.entries(next))if(!tree.path(id)||!Number.isSafeInteger(value)||value<0||value>8192)fail('INVALID_CONFIG','Port limit must be 0–8192 (0 disables the port-specific bound).');}
  validate(policy);
  const root=mount(tree.root);
  function check(){
    const topology=tree.describe(),nodes=Object.keys(topology.nodes);
    const missing=nodes.filter(id=>!ports.has(id)),unexpected=[...ports.keys()].filter(id=>!Object.hasOwn(topology.nodes,id));
    return {valid:missing.length===0&&unexpected.length===0,instances:1,distributed:false,nodeCount:nodes.length,portCount:ports.size,maxDepth:Math.max(...nodes.map(id=>tree.path(id).length-1)),missing,unexpected,owners:Object.entries(topology.apiOwners).map(([module,owner])=>({module,owner,path:tree.path(owner)}))};
  }
  return Object.freeze({
    check,
    dispatch(id,handler,args,context={}){
      if(typeof handler!=='function')fail('SERVICE_UNAVAILABLE','No registered handler.');
      const route=resolver.resolve(id),packet={...route,traceId:context.traceId??randomUUID()};
      return root(packet,0,handler,args,context);
    },
    configure(next){validate(next);policy={...next};},
    limits:()=>({...policy}),
    describe:()=>({topology:tree.describe(),ports:ports.size}),
    resolve:id=>resolver.resolve(id),
    stats:()=>({ports:[...stats].map(([owner,s])=>({owner,...s,active:admission.active(owner),limit:policy[owner]||null})),auditErrors})
  });
}
