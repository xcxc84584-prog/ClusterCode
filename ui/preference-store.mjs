const prefix='cluster-code.ui.';
const keys=new Set(['lang','appearance4','toolbarCollapsed','sidebarBeforeCollapse','sideWidthRatios','enter4','diagnosis.split']);
export function createPreferenceStore(storage=()=>globalThis.localStorage) {
  return {
    get(key,fallback){try{return JSON.parse(storage().getItem(prefix+key))??fallback;}catch{return fallback;}},
    set(key,value){if(!keys.has(key))return false;try{storage().setItem(prefix+key,JSON.stringify(value));return true;}catch{return false;}},
    reset(key){if(!keys.has(key))return false;try{storage().removeItem(prefix+key);return true;}catch{return false;}}
  };
}

import {localApi} from './api-contract.mjs';
export const apiContracts=[
  localApi('ui.preference.get','get','Read a local preference with fallback.',{key:'string',fallback:'JSON value'},'JSON value',{key:'lang',fallback:'zh-TW'},'zh-TW'),
  localApi('ui.preference.set','set','Save an allowlisted local preference.',{key:'allowlisted string',value:'JSON value'},'boolean',{key:'lang',value:'en'},true),
  localApi('ui.preference.reset','reset','Remove one allowlisted local preference.',{key:'allowlisted string'},'boolean',{key:'lang'},true)
];
