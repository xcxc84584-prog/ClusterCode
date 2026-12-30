// Read-only Neon control-plane API. No resources are created, deleted or
// configured. The secret and fetch transport are supplied only by the backend.
import {fail} from '../../contracts/primitives.mjs';
const validId=v=>typeof v==='string'&&/^[a-z0-9][a-z0-9-]{0,127}$/.test(v);
const endpoint=v=>typeof v==='string'&&v.length<=253&&/^[a-z0-9.-]+\.neon\.tech$/.test(v);
export function createNeonControlPlane({resolveKey=()=>process.env.NEON_API_KEY,fetcher=globalThis.fetch}={}){
  async function discoverTopology(node){
    if(!validId(node.project))fail('INVALID_REQUEST','Neon project ID is required.');
    const key=resolveKey();if(typeof key!=='string'||!key||key.length>4096)fail('CONTROL_PLANE_UNCONFIGURED','Configure the server-side Neon API key.');
    let result;
    try{
      const response=await fetcher('https://console.neon.tech/api/v2/projects/'+encodeURIComponent(node.project)+'/endpoints',{method:'GET',headers:{Authorization:'Bearer '+key,Accept:'application/json'},redirect:'error',signal:AbortSignal.timeout(10000)});
      if(!response.ok)fail('PROVIDER_CONTROL_FAILED','Neon topology request failed.');
      result=await response.json();
    }catch{fail('PROVIDER_CONTROL_FAILED','Neon topology request failed.');}
    if(!Array.isArray(result?.endpoints)||result.endpoints.length>128)fail('PROVIDER_CONTROL_FAILED','Unexpected or oversized endpoint list.');
    return {project:node.project,endpoints:result.endpoints.map(e=>{
      if(!validId(e?.id)||!validId(e.branch_id)||!endpoint(e.host)||!['read_only','read_write'].includes(e.type)||e.project_id!==node.project)fail('PROVIDER_CONTROL_FAILED','Invalid endpoint metadata.');
      return {id:e.id,branch:e.branch_id,endpoint:e.host,role:e.type==='read_write'?'primary':'replica'};
    })};
  }
  async function verifyReplica(node,primary){
    if(!primary||primary.group!==node.group||primary.project!==node.project||!node.project||!node.branch||primary.branch!==node.branch||!node.compute||!primary.compute)return false;
    const {endpoints}=await discoverTopology(node);
    const matches=n=>endpoints.some(e=>e.id===n.compute&&e.branch===n.branch&&e.endpoint===n.endpoint&&e.role===n.role);
    return matches(node)&&matches(primary);
  }
  return {discoverTopology,verifyReplica};
}
