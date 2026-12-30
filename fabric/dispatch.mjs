import {randomUUID} from 'node:crypto';
import {fail} from '../contracts/primitives.mjs';

// One routing fabric per runtime; per-owner admission and failure counters.
// Registry authorizes and supplies the exact registered handler, never callers.
export function createFabric({tree,resolver,audit=()=>{},now=Date.now,limits={}}){
  const ports=new Map(),stats=new Map();
  let auditErrors=0;
  let policy={...limits};
  const emit=e=>{try{audit(e);}catch{auditErrors++;}};
  function state(owner){if(!stats.has(owner))stats.set(owner,{active:0,accepted:0,completed:0,failed:0,rejected:0});return stats.get(owner);}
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
      const reject=(code,message)=>{s.rejected++;emit({...tags,event:'fabric.rejected',api:packet.id,owner:id,traceId:packet.traceId,outcome:'rejected',code});fail(code,message);};
      if(context.signal?.aborted)reject('CANCELLED','Request cancelled before execution.');
      if(s.active>=limit)reject('BACKPRESSURE','Module port is saturated.');
      s.active++;s.accepted++;
      const start=now();
      const finish=(outcome,error)=>{s.active--;s[outcome==='ok'?'completed':'failed']++;emit({...tags,event:'fabric.result',ts:new Date(now()).toISOString(),api:packet.id,owner:id,traceId:packet.traceId,outcome,durationMs:Math.max(0,now()-start),...(error?{code:error.code??'ERROR'}:{})});};
      emit({...tags,event:'fabric.request',ts:new Date(start).toISOString(),api:packet.id,owner:id,traceId:packet.traceId});
      try{
        const result=handler(args,{...context,traceId:packet.traceId});
        if(result&&typeof result.then==='function')return Promise.resolve(result).then(value=>{finish('ok');return value;},error=>{finish('failed',error);throw error;});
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
    stats:()=>({ports:[...stats].map(([owner,s])=>({owner,...s,limit:policy[owner]||null})),auditErrors})
  });
}
