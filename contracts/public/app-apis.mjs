import {localApi} from './api-contract.mjs';
export const apiContracts=[
  localApi('ui.locale.get','getLocale','Read current mounted language.',{},'locale',{},'zh-TW'),
  localApi('ui.locale.set','setLocale','Change mounted language, preserve draft and refresh localized UI.',{locale:'zh-TW|en|fr|ja|es|hi'},'boolean',{locale:'en'},true)
];
