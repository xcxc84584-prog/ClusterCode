import { $, esc, icon, UI } from './components.mjs';
export function createBindings({
  bt,
  t,
  onCreated,
  onRemoved
}) {
  let sequence = 0;
  let bindings = [],
    bindTab = 0,
    bindType = 'API Key';
  function create(name,type){
    if(typeof name!=='string'||!name.trim()||name.length>80||!['API Key','MCP','CLI'].includes(type))return null;
    const record=Object.freeze({id:++sequence,name:name.trim(),type});
    bindings.push(record);onCreated(type);return record;
  }
  function remove(id){
    const record=bindings.find(x=>x.id===id);if(!record)return false;
    bindings=bindings.filter(x=>x.id!==id);onRemoved(record.type);return true;
  }
  function binding() {
    let dlg = $('#settingsDialog');
    UI.modal('<div class="row"><div class="switch grow"><button class="' + (!bindTab ? 'active' : '') + '" id="bindNew" aria-pressed="' + !bindTab + '">' + bt(1) + '</button><button class="' + (bindTab ? 'active' : '') + '" id="bindList" aria-pressed="' + !!bindTab + '">' + bt(2) + '</button></div><button class="iconbtn" id="bindClose" aria-label="×">' + icon('close') + '</button></div><div class="setting"><div class="row bindtypes">' + ['API Key', 'MCP', 'CLI'].map((v, i) => '<button class="' + (bindType === v ? 'chosen' : '') + '" data-btype="' + v + '" aria-pressed="' + (bindType === v) + '">' + icon(['key', 'link', 'terminal'][i]) + v + '</button>').join('') + '</div></div>' + (bindTab ? '<div class="setting">' + (bindings.filter(b => b.type === bindType).map(b => '<div class="row bindingrow">' + icon(bindType === 'API Key' ? 'key' : bindType === 'MCP' ? 'link' : 'terminal') + '<span class="grow ellipsis">' + esc(b.name) + '</span><button data-remove="' + b.id + '">' + bt(7) + '</button></div>').join('') || '<div class="small">' + bt(6) + '</div>') + '</div>' : '<div class="setting"><label for="bindName">' + bt(3) + '</label><input id="bindName" type="text" maxlength="80" autocomplete="off"></div><button class="bindadd" id="bindAdd">' + bt(5) + '</button>') + '<p class="small">' + t('executionUnavailable') + '</p>');
    $('#bindClose').onclick = () => UI.close();
    $('#bindNew').onclick = () => {
      bindTab = 0;
      binding();
    };
    $('#bindList').onclick = () => {
      bindTab = 1;
      binding();
    };
    dlg.querySelectorAll('[data-btype]').forEach(b => b.onclick = () => {
      bindType = b.dataset.btype;
      binding();
    });
    dlg.querySelectorAll('[data-remove]').forEach(b => b.onclick = () => {
      const id = Number(b.dataset.remove);
      remove(id);
      binding();
    });
    if ($('#bindAdd')) $('#bindAdd').onclick = () => {
      let name = $('#bindName').value.trim();
      if (!name) {
        $('#bindName').focus();
        return;
      }
      if(!create(name,bindType))return;
      bindTab = 1;
      binding();
    };
  }
  return {open:binding,list:()=>bindings.slice(),create,remove};
}

import {localApi} from './api-contract.mjs';
const bindingShape={id:'integer',name:'string',type:'API Key|MCP|CLI'};
export const apiContracts=[
  localApi('binding.list','list','Read local binding names and types, not credentials.',{}, {items:bindingShape},{},[]),
  localApi('binding.create','create','Create a local configuration label only.',{name:'string <=80',type:'API Key|MCP|CLI'},bindingShape,{name:'Example',type:'CLI'},{id:1,name:'Example',type:'CLI'}),
  localApi('binding.remove','remove','Remove one local configuration label.',{id:'integer'},'boolean',{id:1},true)
];
