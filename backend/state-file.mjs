import {mkdirSync,rmSync,readFileSync,writeFileSync,renameSync,appendFileSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {fail} from './api-registry.mjs';

// Single local administrator process owns the state directory. Production
// deployments will supply a shared durable compare-and-swap adapter.
export function openStateDirectory(dir){
  const root=resolve(dir),lock=join(root,'.lock'),path=join(root,'identities.json');
  mkdirSync(root,{recursive:true,mode:0o700});
  try{mkdirSync(lock,{mode:0o700});}catch(error){if(error.code==='EEXIST')fail('STATE_LOCKED','Another administrator process owns the state directory.');throw error;}
  let closed=false;
  function read(){try{return JSON.parse(readFileSync(path,'utf8'));}catch(error){if(error.code==='ENOENT')return {revision:0,identities:{}};throw error;}}
  function close(){if(!closed){closed=true;rmSync(lock,{recursive:true});}}
  try{
    return {initial:read(),persist(next,expected){
      if(closed||read().revision!==expected)fail('REVISION_CONFLICT','Identity state changed.');
      const temp=join(root,'.identity-'+randomUUID());
      try{writeFileSync(temp,JSON.stringify(next,null,2)+'\n',{mode:0o600,flag:'wx'});renameSync(temp,path);}
      finally{rmSync(temp,{force:true});}
    },audit(event){appendFileSync(join(root,'audit.jsonl'),JSON.stringify(event)+'\n',{mode:0o600});},close};
  }catch(error){close();throw error;}
}
