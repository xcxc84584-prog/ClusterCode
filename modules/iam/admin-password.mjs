import {scrypt as derive,randomBytes,timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';
const scrypt=promisify(derive),options={N:131072,r:8,p:1,maxmem:160*1024*1024};
const valid=password=>typeof password==='string'&&Buffer.byteLength(password)>=12&&Buffer.byteLength(password)<=1024;
export async function hashAdminPassword(password){
  if(!valid(password))throw Error('Choose a password of 12–1024 bytes.');
  const salt=randomBytes(16),hash=await scrypt(password,salt,32,options);
  return 'scrypt-v1$'+salt.toString('base64url')+'$'+hash.toString('base64url');
}
export function createAdminVerifier(encoded,{now=Date.now}={}){
  const match=/^scrypt-v1\$([A-Za-z0-9_-]{22})\$([A-Za-z0-9_-]{43})$/.exec(encoded??'');
  if(!match)throw Error('Set CLUSTER_ADMIN_PASSWORD_HASH using scripts/admin-password.mjs.');
  const salt=Buffer.from(match[1],'base64url'),expected=Buffer.from(match[2],'base64url');let active=false,failures=0,blockedUntil=0;
  return async password=>{
    if(active||now()<blockedUntil||!valid(password))return false;
    active=true;
    try{const actual=await scrypt(password,salt,32,options),ok=timingSafeEqual(expected,actual);
      if(ok)failures=0;else if(++failures>=5){failures=0;blockedUntil=now()+30000;}return ok;
    }finally{active=false;}
  };
}
