const prefix='cluster-code.ui.';
const keys=new Set(['lang','appearance4','toolbarCollapsed','sidebarBeforeCollapse','sideWidthRatios','enter4','diagnosis.split']);
export function createPreferenceStore(storage=()=>globalThis.localStorage) {
  return {
    get(key,fallback){try{return JSON.parse(storage().getItem(prefix+key))??fallback;}catch{return fallback;}},
    set(key,value){if(!keys.has(key))return false;try{storage().setItem(prefix+key,JSON.stringify(value));return true;}catch{return false;}},
    reset(key){if(!keys.has(key))return false;try{storage().removeItem(prefix+key);return true;}catch{return false;}}
  };
}

export {apiContracts} from '../contracts/public/preference-store-apis.mjs';
