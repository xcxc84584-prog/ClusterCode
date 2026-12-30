import {localApi} from './api-contract.mjs';
export const apiContracts=[
  localApi('ui.layout.status','status','Read sidebar and toolbar state.',{}, {toolbarCollapsed:'boolean',sidebarOpen:'boolean',sideWidth:'number'}, {},{toolbarCollapsed:false,sidebarOpen:true,sideWidth:288}),
  localApi('ui.layout.reset','reset','Restore responsive defaults and clear layout preferences.',{},'void',{},null),
  localApi('ui.layout.dispose','dispose','Release this layout instance listeners and pending resize frame.',{},'void',{},null)
];
