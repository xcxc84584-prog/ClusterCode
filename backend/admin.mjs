import {installParameters} from './parameter-system.mjs';
import {installDatabase} from './database/index.mjs';
import {createInterface} from 'node:readline/promises';
import {createSystem} from './system.mjs';
import {createDiagnosis} from '../ui/diagnosis-core.mjs';
import {createAdminWeb} from './admin-web.mjs';
import {openStateDirectory} from './state-file.mjs';

const args=process.argv.slice(2),web=args[0]==='--web';
const port=web?Number(args[1]??8766):0;
if(web&&(!Number.isInteger(port)||port<1024||port>65535))throw new Error('Invalid port.');
if(web&&Object.hasOwn(process.env,'CLUSTER_ADMIN_PASSWORD'))throw new Error('Password authentication is not implemented. Unset CLUSTER_ADMIN_PASSWORD before starting the local development service.');
const state=openStateDirectory(process.env.CLUSTER_ADMIN_STATE_DIR??'.cluster-code-admin');
const token=Symbol('local administrator');
const system=createSystem({...state,authorize:credential=>credential===token?{id:'local-admin',role:'admin'}:null});
const parameters=installParameters(system,{...state.parameters,audit:state.audit,intervalMs:web?1000:0});
const database=installDatabase(system,{...state.database,audit:state.audit,healthIntervalMs:5000,parameters});
const source=system.source(token);
process.once('exit',state.close);
if(web){
  const server=createAdminWeb({source});
  server.listen(port,'127.0.0.1',()=>{
    console.log('Local Diagnosis: http://127.0.0.1:'+port+'/ClusterCode/diagnosis/');
    console.log('Development login: enter /admin "" in the command window. Loopback only; no password authentication.');
  });
  const stop=()=>server.close(async()=>{try{await parameters.close();await database.close();}finally{state.close();process.exitCode=0;}});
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
  finally{cli.dispose();try{await parameters.close();await database.close();}finally{state.close();}}
}
