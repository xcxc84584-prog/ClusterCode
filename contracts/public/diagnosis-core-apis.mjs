import {localApi} from './api-contract.mjs';
const chartRequest={x:'registered axis ID',y:'registered numeric axis ID',range:'5m|15m|1h|24h|7d|30d'};
export const apiContracts=[
  localApi('diagnosis.command.register','registerCommand','Register a trusted in-process command and return a disposer.',{definition:'command definition with trusted run handler'},'local disposer function',{definition:{path:'diagnosis example operation list',description:'Example'}},'<disposer>'),
  localApi('diagnosis.command.execute','execute','Execute a registered command or reserved session command with cancellation context.',{line:'string',context:'AbortSignal context?'},'string|object|null',{line:'help diagnosis'},'NAME …'),
  localApi('diagnosis.command.help','help','Inspect command syntax and parameters.',{path:'string[]',mode:'-full|-detailed|-examples?'},'string',{path:['diagnosis','chart']},'COMMANDS …'),
  localApi('diagnosis.command.complete','complete','Suggest command segments or parameters.',{line:'string'},'string[]',{line:'diagnosis chart win'},['window']),
  localApi('diagnosis.data.register','registerData','Register axis metadata; does not fabricate observations.',{definition:{id:'string',label:'string',kind:'time|category|number',dataset:'string',grain:'string[]',unit:'string?'}},'local disposer function',{definition:{id:'example.count',label:'Count',kind:'number',dataset:'example',grain:['time'],unit:'count'}},'<disposer>'),
  localApi('diagnosis.command.list','listCommands','List registered CLI command paths.',{},'string[]',{},['diagnosis chart window list']),
  localApi('diagnosis.data.list','listData','Read registered axis descriptors.',{},'AxisDescriptor[]',{},[]),
  localApi('diagnosis.data.query','query','Query a connected authorized source; maximum 120 observations.',chartRequest,{x:'string',y:'string',unit:'string',points:'{x,y}[]'},{x:'time',y:'example.count',range:'24h'},{x:'time',y:'example.count',unit:'count',points:[]}),
  localApi('diagnosis.data.compatibility','compatibility','Validate a compatible axis pair.',{x:'axis ID',y:'axis ID'},{x:'AxisDescriptor',y:'AxisDescriptor',grain:'string',dataset:'string'},{x:'time',y:'example.count'},{x:{id:'time'},y:{id:'example.count'},grain:'time',dataset:'example'}),
  localApi('diagnosis.chart.reset','resetChart','Abort chart queries, clear windows and restore automatic layout.',{},'void',{},null),
  localApi('diagnosis.chart.snapshot','snapshot','View the current chart windows and layout.',{}, {mode:'auto|custom',windows:'array'}, {},{mode:'auto',windows:[]}),
  localApi('diagnosis.dispose','dispose','Cancel outstanding chart requests and release chart state.',{},'void',{},null)
];
