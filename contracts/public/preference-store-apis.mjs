import {localApi} from './api-contract.mjs';
export const apiContracts=[
  localApi('ui.preference.get','get','Read a local preference with fallback.',{key:'string',fallback:'JSON value'},'JSON value',{key:'lang',fallback:'zh-TW'},'zh-TW'),
  localApi('ui.preference.set','set','Save an allowlisted local preference.',{key:'allowlisted string',value:'JSON value'},'boolean',{key:'lang',value:'en'},true),
  localApi('ui.preference.reset','reset','Remove one allowlisted local preference.',{key:'allowlisted string'},'boolean',{key:'lang'},true)
];
