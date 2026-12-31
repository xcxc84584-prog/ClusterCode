import {apiContract} from './api-contract.mjs';
import {runtimePolicyDefaults} from './iam-policy.mjs';
const response={revision:'integer',values:'runtime policy integer map'};
export const runtimePolicyContracts=[
  apiContract('iam.config.get','Read public UI runtime configuration only.',{},{revision:'integer',uiProgressDelayMs:'integer',localFlushMs:'integer',localSnapshotEvery:'integer',localStorageWarningPercent:'integer',localRoomCacheLimit:'integer'},{request:{},response:{revision:0,uiProgressDelayMs:500,localFlushMs:100,localSnapshotEvery:32,localStorageWarningPercent:80,localRoomCacheLimit:4}}),
  apiContract('database.runtime.get','Read shared edge runtime policy.',{},response,{request:{},response:{revision:0,values:runtimePolicyDefaults}}),
  apiContract('database.runtime.configure','Compare-and-swap edge runtime policy.',{revision:'integer',patch:'runtime policy integer map'},response,{request:{revision:0,patch:{netConcurrency:32}},response:{revision:1,values:runtimePolicyDefaults}})
];
