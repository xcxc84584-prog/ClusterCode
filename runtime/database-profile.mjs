import {installDatabase} from '../modules/database/index.mjs';
import {createNeonAdapter} from '../providers/neon/neon.mjs';
import {createNeonControlPlane} from '../providers/neon/neon-control.mjs';

// Provider composition belongs to the runtime, not the database module.
export function installDatabaseProfile(system,{adapter=createNeonAdapter({controlPlane:createNeonControlPlane()}),...options}={}){
  return installDatabase(system,{...options,adapter});
}

export {identityHandler} from '../modules/database/identity-capability.mjs';
