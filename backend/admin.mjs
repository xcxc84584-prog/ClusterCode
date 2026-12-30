import {installParameters} from '../dcam/control/parameter-system.mjs';
import {installDatabase} from '../modules/database/index.mjs';
import {createInterface} from 'node:readline/promises';
import {createSystem} from '../runtime/system.mjs';
import {createDiagnosis} from '../ui/diagnosis-core.mjs';
import {createAdminWeb} from './admin-web.mjs';
import {openStateDirectory} from '../infrastructure/persistence/state-file.mjs';

const args=process.argv.slice(2),web=args[0]==='--web';
const port=web?Number(args[1]??8766):0;
const origin=process.env.CLUSTER_ADMIN_ORIGIN;
const host=process.env.CLUSTER_ADMIN_HOST??'127.0.0.1';
if(web&&host!=='127.0.0.1'&&!origin)throw new Error('Set CLUSTER_ADMIN_ORIGIN for remote administrator access.');
if(web&&(!Number.isInteger(port)||port<1024||port>65535))throw new Error('Invalid port.');
if(web&&Object.hasOwn(process.env,'CLUSTER_ADMIN_PASSWORD'))throw new Error('Password authentication is not implemented. Unset CLUSTER_ADMIN_PASSWORD before starting the administrator service.');
const state=openStateDirectory(process.env.CLUSTER_ADMIN_STATE_DIR??'.cluster-code-admin');
const token=Symbol('administrator');
const system=createSystem({...state,authorize:credential=>credential===token?{id:'administrator',role:'admin'}:null});
const parameters=installParameters(system,{...state.parameters,audit:state.audit,intervalMs:web?1000:0});
system.registerFabricParameters(parameters);
const database=installDatabase(system,{...state.database,audit:state.audit,healthIntervalMs:5000,parameters});
const source=system.source(token);
process.once('exit',state.releaseOnExit);
if(web){
  const server=createAdminWeb({source,origin});
  server.listen(port,host,()=>{
    console.log('Administrator Diagnosis: '+(origin??'http://127.0.0.1:'+port).replace(/\/$/,'')+'/ClusterCode/diagnosis/');
    console.log('Administrator login: enter /admin "" in the command window. Password authentication is pending; restrict access at the network/ingress.');
  });
  const stop=()=>server.close(async()=>{try{await parameters.close();await database.close();}finally{await state.close();process.exitCode=0;}});
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
}else{
  const cli=createDiagnosis({source});
  try{
    const execute=async line=>{const result=await cli.execute(line);if(result!==null&&result!==undefined)console.log(typeof result==='string'?result:JSON.stringify(result,null,2));};
    if(args.length)await execute(args.join(' '));
    else{
      const readline=createInterface({input:process.stdin,output:process.stdout,terminal:!!process.stdin.isTTY});
      if(process.stdin.isTTY){readline.setPrompt('CC:\\> ');readline.prompt();}
      for await(const line of readline){try{await execute(line);}catch(error){console.error(error.code??'ERROR',error.message);}if(process.stdin.isTTY)readline.prompt();}
      readline.close();
    }
  }catch(error){console.error(error.code??'ERROR',error.message);process.exitCode=1;}
  finally{cli.dispose();try{await parameters.close();await database.close();}finally{await state.close();}}
}
