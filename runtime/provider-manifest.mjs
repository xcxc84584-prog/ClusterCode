// Trusted host declaration: registration is separate from configuration and
// measured availability. GitHub deployment is not a password verifier.
export function createProviderManifest({google,passwordConfigured,network,edge=false}){
 const rows=[
  {id:'google',capability:'google.oauth',configured:!!google,kind:'identity'},
  {id:'cloudflare',capability:'password.verify',configured:!!passwordConfigured,kind:'identity'},
  {id:'cloudflare',capability:'edge.runtime',configured:edge,kind:'execution'},
  {id:'neon',capability:'database.identity',configured:null,kind:'database'},
  {id:'github',capability:'deployment',configured:null,kind:'deployment'}
 ];
 return {list:()=>rows.map(r=>({...r})),metrics:()=>({google:network.metrics()})};
}
