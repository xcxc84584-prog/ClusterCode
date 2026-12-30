// Relational identity placement shares the DB coordinator's fixed 256-bucket hash.
// Unlike KV, existing identity records may only move after a verified migration.
import {shardOf} from './routing.mjs';
import {fail} from '../../contracts/primitives.mjs';
const validId=v=>typeof v==='string'&&/^[a-z][a-z0-9-]{0,63}$/.test(v);
export function createIdentityPlacement({revision=0,control,groups,buckets}){
 if(!Number.isSafeInteger(revision)||revision<0||!Array.isArray(groups)||!groups.length||groups.length>128||!Array.isArray(buckets)||buckets.length!==256)fail('INVALID_CONFIG','Invalid identity placement.');
 const byId=new Map(),nodes=new Set();
 for(const group of groups){
  if(!validId(group.id)||byId.has(group.id)||!validId(group.primary?.id)||!validId(group.provider)||!Array.isArray(group.replicas??[]))fail('INVALID_CONFIG','Invalid identity group.');
  const all=[group.primary,...(group.replicas??[])];
  for(const n of all){if(!validId(n.id)||nodes.has(n.id)||!n.store)fail('INVALID_CONFIG','Invalid or duplicate identity node.');nodes.add(n.id);}
  byId.set(group.id,Object.freeze({...group,primary:Object.freeze({...group.primary,group:group.id,cluster:'DB02',role:'primary',status:'online'}),replicas:Object.freeze((group.replicas??[]).map(n=>Object.freeze({...n,group:group.id,cluster:'DB02',role:'replica',status:'online'})))}));
 }
 if(nodes.size>128||!byId.has(control)||[...buckets].some(g=>!byId.has(g)))fail('INVALID_CONFIG','Identity bucket has no registered authority.');
 const map=Object.freeze([...buckets]),group=id=>{const g=byId.get(id);if(!g)fail('UNKNOWN_SHARD','Unknown identity authority.');return g;};
 return Object.freeze({revision,control,group,groups:()=>[...byId.values()],bucket:owner=>shardOf('identity-owner',owner),owner(owner){return group(map[shardOf('identity-owner',owner)]);},
  describe:()=>({revision,control,buckets:[...map],groups:[...byId.values()].map(g=>({id:g.id,provider:g.provider,primary:g.primary.id,replicas:g.replicas.map(n=>n.id),buckets:map.filter(id=>id===g.id).length}))}),
  plan({shard,target,revision:expected}){if(expected!==revision)fail('REVISION_CONFLICT','Refresh identity placement.');if(!Number.isInteger(shard)||shard<0||shard>255||!byId.has(target)||map[shard]===target)fail('INVALID_REQUEST','Select a different registered authority and bucket.');return {revision,shard,source:map[shard],target,executable:false,requires:['durable-directory','fenced-writes','copy-and-verify-related-tables','atomic-directory-and-placement-cutover','backup-and-reconciliation']};}
 });
}
