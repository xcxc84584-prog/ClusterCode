import {localApi} from './api-contract.mjs';
export const apiContracts=[
  localApi('ui.execution.state','applyExecutionState','Apply a trusted execution snapshot. A stable streamId updates one message, with accumulated Markdown text.',{id:'room ID',status:'running|waiting|error|idle',busy:'boolean?',completed:'boolean?',message:'complete Markdown snapshot?',streamId:'string?'},'void',{id:'room-example',status:'running',busy:true,streamId:'response-1',message:'**partial'},null),
  localApi('ui.locale.get','getLocale','Read current mounted language.',{},'locale',{},'zh-TW'),
  localApi('ui.locale.set','setLocale','Change mounted language, preserve draft and refresh localized UI.',{locale:'zh-TW|en|fr|ja|es|hi'},'boolean',{locale:'en'},true)
];
