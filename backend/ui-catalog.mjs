// Read actual, co-located contracts from client modules. These have no bound
// handlers in a backend process: report declared, never fabricated active.
import {apiContracts as agent} from '../ui/agent-index.mjs';
import {apiContracts as chat} from '../ui/room-store.mjs';
import {apiContracts as logger} from '../ui/logger.mjs';
import {apiContracts as diagnosis} from '../ui/diagnosis-core.mjs';
import {apiContracts as preferences} from '../ui/preference-store.mjs';
import {apiContracts as bindings} from '../ui/bindings.mjs';
import {apiContracts as layout} from '../ui/layout.mjs';
import {apiContracts as theme} from '../ui/theme.mjs';
import {apiContracts as locale} from '../ui/app.mjs';
export const uiContracts=[...agent,...chat,...logger,...diagnosis,...preferences,...bindings,...layout,...theme,...locale];
export const uiResetContracts=[
  {id:'logger.buffer',module:'logger',description:'Drop waiting records in a connected browser logger; preserves audit and in-flight records.',scopes:['precise','partial','global']},
  {id:'diagnosis.chart',module:'diagnosis',description:'Reset local chart windows in a connected browser instance.',scopes:['precise','partial','global']},
  {id:'ui.layout',module:'ui',description:'Restore a connected local layout instance without remounting.',scopes:['precise','partial','global']},
  {id:'ui.theme',module:'ui',description:'Restore a connected local theme instance.',scopes:['precise','partial','global']},
  {id:'ui.preference',module:'ui',description:'Restore local presentation preferences in a connected browser instance.',scopes:['partial','global']}
];
