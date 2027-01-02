import {apiContract} from './api-contract.mjs';
import {runtimePolicyDefaults,publicRuntimePolicyFields} from './iam-policy.mjs';
const response={revision:'integer',values:'runtime policy integer map'};
const publicSchema=Object.fromEntries([['revision','integer'],...publicRuntimePolicyFields.map(f=>[f.key,'integer'])]);
const publicExample=Object.fromEntries([['revision',0],...publicRuntimePolicyFields.map(f=>[f.key,f.value])]);
export const runtimePolicyContracts=[
  apiContract('iam.config.get','Read public UI runtime configuration only.',{},publicSchema,{request:{},response:publicExample}),
  apiContract('database.runtime.get','Read shared edge runtime policy.',{},response,{request:{},response:{revision:0,values:runtimePolicyDefaults}}),
  apiContract('database.runtime.configure','Compare-and-swap edge runtime policy.',{revision:'integer',patch:'runtime policy integer map'},response,{request:{revision:0,patch:{netConcurrency:32}},response:{revision:1,values:runtimePolicyDefaults}})
];
