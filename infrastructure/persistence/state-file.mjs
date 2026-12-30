import {createAuditArchive} from '../observability/audit-archive.mjs';
import {createAuditSink} from '../observability/audit-sink.mjs';
import {mkdirSync,rmSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {fail} from '../../contracts/primitives.mjs';

// Single local administrator process owns the state directory. Production
// deployments will supply a shared durable compare-and-swap adapter.
export function openStateDirectory(dir){
  const root=resolve(dir),lock=join(root,'.lock'),path=join(root,'identities.json');
  mkdirSync(root,{recursive:true,mode:0o700});
  try{mkdirSync(lock,{mode:0o700});}catch(error){if(error.code==='EEXIST')fail('STATE_LOCKED','Another administrator process owns the state directory.');throw error;}
  let closed=false,closing;
  const archive=createAuditArchive(root);
  const sink=createAuditSink({append:archive.append});
  function read(){try{return JSON.parse(readFileSync(path,'utf8'));}catch(error){if(error.code==='ENOENT')return {revision:0,identities:{}};throw error;}}
  const dbPath=join(root,'database.json'),parameterPath=join(root,'parameters.json'),fabricPath=join(root,'fabric.json');
  function readFabric(){try{return JSON.parse(readFileSync(fabricPath,'utf8'));}catch(error){if(error.code==='ENOENT')return undefined;throw error;}}
  function persistFabric(next,expected){if(closed||(readFabric()?.revision??0)!==expected)fail('REVISION_CONFLICT','Fabric policy changed.');const temp=join(root,'.fabric-'+randomUUID());try{writeFileSync(temp,JSON.stringify(next,null,2)+'\n',{mode:0o600,flag:'wx'});renameSync(temp,fabricPath);}finally{rmSync(temp,{force:true});}}
  function readParameters(){try{return JSON.parse(readFileSync(parameterPath,'utf8'));}catch(error){if(error.code==='ENOENT')return undefined;throw error;}}
  function persistParameters(next,expected){if(closed||(readParameters()?.revision??0)!==expected)fail('REVISION_CONFLICT','Parameter schedule changed.');const temp=join(root,'.parameter-'+randomUUID());try{writeFileSync(temp,JSON.stringify(next,null,2)+'\n',{mode:0o600,flag:'wx'});renameSync(temp,parameterPath);}finally{rmSync(temp,{force:true});}}
  function readDatabase(){try{return JSON.parse(readFileSync(dbPath,'utf8'));}catch(error){if(error.code==='ENOENT')return undefined;throw error;}}
  function persistDatabase(next,expected){if(closed||(readDatabase()?.revision??0)!==expected)fail('REVISION_CONFLICT','Database topology changed.');const temp=join(root,'.database-'+randomUUID());try{writeFileSync(temp,JSON.stringify(next,null,2)+'\n',{mode:0o600,flag:'wx'});renameSync(temp,dbPath);}finally{rmSync(temp,{force:true});}}
  function releaseOnExit(){if(!closed){closed=true;rmSync(lock,{recursive:true,force:true});}}
  function close(){if(!closing){closed=true;closing=sink.close().finally(()=>rmSync(lock,{recursive:true,force:true}));}return closing;}
  try{
    return {fabricLimitState:readFabric(),fabricLimitPersist:persistFabric,parameters:{initial:readParameters(),persist:persistParameters},database:{initial:readDatabase(),persist:persistDatabase,topologyStore:{mode:'single-writer',durable:true,load:readDatabase,compareAndSwap:persistDatabase}},initial:read(),persist(next,expected){
      if(closed||read().revision!==expected)fail('REVISION_CONFLICT','Identity state changed.');
      const temp=join(root,'.identity-'+randomUUID());
      try{writeFileSync(temp,JSON.stringify(next,null,2)+'\n',{mode:0o600,flag:'wx'});renameSync(temp,path);}
      finally{rmSync(temp,{force:true});}
    },audit:sink.write,auditLog:{stats:()=>({...sink.stats(),archive:archive.stats()}),query:(args,context)=>['at','from','to','window','timezone','cursor','legacy'].some(k=>args[k]!==undefined)?archive.query(args,context):sink.query(args)},close,releaseOnExit};
  }catch(error){releaseOnExit();throw error;}
}
