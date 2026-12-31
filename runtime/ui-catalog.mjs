// Read actual, co-located contracts from client modules. These have no bound
// handlers in a backend process: report declared, never fabricated active.
import {apiContracts as agent} from '../contracts/public/agent-index-apis.mjs';
import {apiContracts as chat} from '../contracts/public/room-store-apis.mjs';
import {apiContracts as logger} from '../contracts/public/logger-apis.mjs';
import {apiContracts as diagnosis} from '../contracts/public/diagnosis-core-apis.mjs';
import {apiContracts as preferences} from '../contracts/public/preference-store-apis.mjs';
import {apiContracts as bindings} from '../contracts/public/bindings-apis.mjs';
import {apiContracts as layout} from '../contracts/public/layout-apis.mjs';
import {apiContracts as theme} from '../contracts/public/theme-apis.mjs';
import {apiContracts as locale} from '../contracts/public/app-apis.mjs';
import {apiContracts as markdown} from '../contracts/public/markdown-apis.mjs';
import {apiContracts as storage} from '../contracts/public/local-storage-apis.mjs';
import {storageContracts} from '../contracts/public/storage-apis.mjs';
export const uiContracts=[...storageContracts,...storage,...markdown,...agent,...chat,...logger,...diagnosis,...preferences,...bindings,...layout,...theme,...locale];
export const uiResetContracts=[
  {id:'logger.buffer',module:'logger',description:'Drop waiting records in a connected browser logger; preserves audit and in-flight records.',scopes:['precise','partial','global']},
  {id:'diagnosis.chart',module:'diagnosis',description:'Reset local chart windows in a connected browser instance.',scopes:['precise','partial','global']},
  {id:'ui.layout',module:'ui',description:'Restore a connected local layout instance without remounting.',scopes:['precise','partial','global']},
  {id:'ui.theme',module:'ui',description:'Restore a connected local theme instance.',scopes:['precise','partial','global']},
  {id:'ui.preference',module:'ui',description:'Restore local presentation preferences in a connected browser instance.',scopes:['partial','global']}
];
