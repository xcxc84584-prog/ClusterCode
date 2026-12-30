import {localApi} from './api-contract.mjs';
const statsShape={emitted:'integer',delivered:'integer',dropped:'integer',sinkErrors:'integer',queued:'integer',inFlight:'integer'};
export const apiContracts=[
  localApi('logger.emit','emit','Emit a registered event. Unknown fields are discarded; no delivery guarantee.',{event:'registered string',data:'object?',outcome:'ok|failed|cancelled|rejected?',durationMs:'number?'},'void',{event:'ui.init',data:{}},null),
  localApi('logger.sink.set','setSink','Attach a trusted in-process sink, or detach with null.',{sink:'trusted LogSink|null'},'local disposer function',{sink:null},'<disposer>'),
  localApi('logger.flush','flush','Flush enqueued records, subject to sink timeout.',{}, {delivered:'integer',dropped:'integer',sinkErrors:'integer',queued:'integer'}, {},{delivered:0,dropped:0,sinkErrors:0,queued:0}),
  localApi('logger.stats','stats','Read in-memory logger counters.',{},statsShape,{}, {emitted:0,delivered:0,dropped:0,sinkErrors:0,queued:0,inFlight:0}),
  localApi('logger.event.register','registerEvent','Register an owned event with bounded count/boolean fields.',{id:'string',module:'string',level:'debug|info|warn|error',fields:'map<string,count|boolean>'},'local disposer function',{id:'database.query',module:'database',fields:{count:'count'}},'<disposer>'),
  localApi('logger.reset','resetBuffer','Drop waiting records, preserving monotonic counters and in-flight records.',{},'void',{},null),
  localApi('logger.dispose','dispose','Stop this logger and release waiting records.',{},'void',{},null)
];
