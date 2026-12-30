import {ADMIN_ID} from '../contracts/public/diagnosis-policy.mjs';
import {createAdminVerifier} from '../modules/iam/admin-password.mjs';
import {installIamManagement} from '../modules/iam/management.mjs';
import {installParameters} from '../dcam/control/parameter-system.mjs';
import {installDatabaseProfile as installDatabase,identityHandler} from '../runtime/database-profile.mjs';
import {Writable} from 'node:stream';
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
const verifyPassword=createAdminVerifier(process.env.CLUSTER_ADMIN_PASSWORD_HASH);
const state=openStateDirectory(process.env.CLUSTER_ADMIN_STATE_DIR??'.cluster-code-admin');
const token=Symbol('administrator');
const system=createSystem({...state,authorize:credential=>credential===token?{id:ADMIN_ID,role:'admin'}:null});
const parameters=installParameters(system,{...state.parameters,audit:state.audit,intervalMs:web?1000:0});
system.registerFabricParameters(parameters);
const database=installDatabase(system,{...state.database,audit:state.audit,healthIntervalMs:5000,parameters});
let identityStore=null;
if(process.env.DATABASE_URL_2){const {createIdentityProfile}=await import('../runtime/identity-profile.mjs');identityStore=createIdentityProfile({url:process.env.DATABASE_URL_2});}
installIamManagement(system,identityStore,parameters,id=>identityHandler(identityStore,id));
const source=system.source(token);
process.once('exit',state.releaseOnExit);
if(web){
  const server=createAdminWeb({source,origin,verifyPassword,audit:state.audit});
  server.listen(port,host,()=>{
    console.log('Administrator Diagnosis: '+(origin??'http://127.0.0.1:'+port).replace(/\/$/,'')+'/ClusterCode/diagnosis/');
    console.log('Administrator login: enter /admin and use the hidden password prompt.');
  });
  const stop=()=>server.close(async()=>{try{await parameters.close();await database.close();}finally{await state.close();process.exitCode=0;}});
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
}else{
  let expires=0;
  const localSource={login:async password=>{if(!await verifyPassword(password)){state.audit({event:'iam.admin.login',outcome:'failed',principalType:'admin'});throw Object.assign(Error('Invalid administrator credentials.'),{code:'INVALID_CREDENTIALS'});}expires=Date.now()+3600000;state.audit({event:'iam.admin.login',outcome:'ok',principalId:ADMIN_ID,principalType:'admin'});return {status:'authenticated'};},logout:()=>{expires=0;state.audit({event:'iam.admin.logout',outcome:'ok',principalId:ADMIN_ID,principalType:'admin'});return {status:'signed-out'};},execute:(request,context)=>{if(expires<=Date.now())throw Object.assign(Error('Administrator login required.'),{code:'ADMIN_LOGIN_REQUIRED'});return source.execute(request,context);}};
  const cli=createDiagnosis({source:localSource});
  try{
    if(args.length)throw Error('Use the interactive CLI to authenticate; credentials must not be command-line arguments.');
    if(!process.stdin.isTTY)throw Error('Interactive terminal required for administrator login.');
    let muted=false;
    const output=new Writable({write(chunk,_encoding,callback){if(!muted)process.stdout.write(chunk);callback();}});
    output.isTTY=true;output.columns=process.stdout.columns;
    const readline=createInterface({input:process.stdin,output,terminal:true,historySize:0});
    const readPassword=async()=>{process.stdout.write('Password: ');muted=true;try{return await readline.question('');}finally{muted=false;process.stdout.write('\n');}};
    try{while(true){
      const line=await readline.question('CC:\\> ');
      if(line.trim()==='exit')break;
      if(/^\s*\/admin\s+["']/i.test(line)){console.error('Use /admin with the hidden password prompt.');continue;}
      try{const result=await cli.execute(line,{readPassword});if(result!==null&&result!==undefined)console.log(typeof result==='string'?result:JSON.stringify(result,null,2));}catch(error){console.error(error.code??'ERROR',error.message);}
    }}finally{readline.close();}

  }catch(error){console.error(error.code??'ERROR',error.message);process.exitCode=1;}
  finally{cli.dispose();try{await parameters.close();await database.close();}finally{await state.close();}}
}
