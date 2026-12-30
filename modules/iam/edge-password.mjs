// Worker-compatible, versioned password verifier. No provider SDK or plaintext persistence.
// Hosted Cloudflare Workers reject PBKDF2 above 100,000 iterations.
// Exact 90k profile; use a high-entropy, independently generated password.
const enc=new TextEncoder(),iterations=90000;
export const encode=b=>btoa(String.fromCharCode(...b)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
const decode=s=>Uint8Array.from(atob(s.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
export const secret=()=>encode(crypto.getRandomValues(new Uint8Array(32)));
export async function digest(value){return encode(new Uint8Array(await crypto.subtle.digest('SHA-256',enc.encode(value))));}
export const validSecret=s=>typeof s==='string'&&/^[A-Za-z0-9_-]{43}$/.test(s);
const valid=p=>typeof p==='string'&&enc.encode(p).length>=20&&enc.encode(p).length<=1024;
async function derive(password,salt){
 const key=await crypto.subtle.importKey('raw',enc.encode(password),'PBKDF2',false,['deriveBits']);
 return new Uint8Array(await crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',salt,iterations},key,256));
}
export async function hashEdgePassword(password){
 if(!valid(password))throw Error('Choose a high-entropy password of 20–1024 bytes.');
 const salt=crypto.getRandomValues(new Uint8Array(16));
 return 'pbkdf2-sha256-v1$'+iterations+'$'+encode(salt)+'$'+encode(await derive(password,salt));
}
export function createEdgeVerifier(encoded){
 const parsed=/^pbkdf2-sha256-v1\$90000\$([A-Za-z0-9_-]{22})\$([A-Za-z0-9_-]{43})$/.exec(encoded??'');
 return {configured:!!parsed,async generation(){return parsed?digest(encoded):null;},async verify(password){
  if(!parsed||!valid(password))return false;
  let actual;
  try{actual=await derive(password,decode(parsed[1]));}
  catch{throw Object.assign(Error('Administrator password verification unavailable.'),{code:'PASSWORD_VERIFIER_UNAVAILABLE'});}
  const expected=decode(parsed[2]);let different=0;
  for(let i=0;i<expected.length;i++)different|=actual[i]^expected[i];return different===0;
 }};
}
