import {localApi} from './api-contract.mjs';
const themeShape={color:'hex color',star:'boolean',params:'[hue,lightness,saturation,depth,glow]'};
export const apiContracts=[
  localApi('ui.theme.get','get','Read current local theme settings.',{},themeShape,{}, {color:'#141414',star:false,params:[35,22,50,5,40]}),
  localApi('ui.theme.set','set','Update local theme settings; values are normalized.',themeShape,'void',{star:true},null),
  localApi('ui.theme.reset','reset','Restore default local appearance.',{},'void',{},null),
  localApi('ui.theme.dispose','dispose','Release star field listeners, observer and frames.',{},'void',{},null)
];
