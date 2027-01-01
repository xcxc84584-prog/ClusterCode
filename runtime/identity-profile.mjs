// Trusted assembly: one deployed DB02 authority; optional tested provider adapters
// can supply a topology, directory and global coordinator without IAM imports.
import {createIdentityPlacement} from '../dcam/address/identity-placement.mjs';
import {createRouting} from '../dcam/address/routing.mjs';
import {createIdentityRouter} from '../dcam/data/identity-router.mjs';
import {createNeonIdentityStore} from '../providers/neon/identity-store.mjs';
import {runtimePolicyDefaults as defaults} from '../contracts/public/iam-policy.mjs';
export function createIdentityProfile({url,store,topology,directory,global,now=Date.now,edge=false}={}){
 let effective={...defaults};
 const authority='db02-main';
 const spec=topology??{revision:0,control:authority,buckets:Array(256).fill(authority),groups:[{id:authority,provider:'neon',primary:{id:'db02-primary',store:store??createNeonIdentityStore({url})},replicas:[]}]};
 const placement=createIdentityPlacement(spec),routing=createRouting({now,edge});
 const adapter=createIdentityRouter({placement,routing,directory,global,policy:()=>effective,now,edge});
 const update=adapter.setRuntimePolicy;
 adapter.setRuntimePolicy=patch=>{effective={...effective,...patch};update(effective);};
 return adapter;
}
