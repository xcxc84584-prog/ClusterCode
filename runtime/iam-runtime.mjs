import manifest from '../config/module-tree.json' with {type:'json'};
import {createModuleTree} from '../dcam/module/dependency-tree.mjs';
import {createAddressResolver} from '../dcam/address/api-address.mjs';
import {createFabric} from '../fabric/dispatch.mjs';
import {createApiRegistry} from '../dcam/module/api-registry.mjs';
import {iamContracts} from '../contracts/public/iam-apis.mjs';
import {createNetwork} from '../modules/net/transport.mjs';
import {createIam} from '../modules/iam/service.mjs';
import {createGoogleProvider,googleRoutes} from '../providers/google/oidc.mjs';
import {createGateway} from '../modules/net/gateway.mjs';
export function createIamRuntime({store,origin,google,fetcher,now=Date.now}){
  const tree=createModuleTree(manifest),fabric=createFabric({tree,resolver:createAddressResolver(tree),limits:{iam:64,net:32,database:128}}),registry=createApiRegistry({dispatch:fabric.dispatch}),invoke=registry.invokeInternal;
  const network=createNetwork({fetcher});for(const route of googleRoutes)network.register(...route);
  const providers=google?[createGoogleProvider({...google,redirectUri:origin+'/api/auth/google/callback',request:args=>invoke('net.request.execute',args),now})]:[];
  const iam=createIam({call:invoke,providers,now});
  const methods={'put-flow':'putFlow','consume-flow':'consumeFlow'};
  const handlers={'iam.visitor.ensure':iam.ensure,'iam.oauth.begin':iam.begin,'iam.oauth.complete':iam.complete,'iam.session.revoke':iam.logout,'iam.provider.list':iam.providers,'net.provider.list':network.list,'net.request.execute':network.request};
  for(const c of iamContracts){
    const op=c.id.split('.').at(-1);
    const handler=c.id.startsWith('database.iam.')?args=>store[methods[op]??op](args):handlers[c.id];
    registry.register(c,handler);
  }
  return {handle:createGateway({origin,invoke}),invoke};
}
