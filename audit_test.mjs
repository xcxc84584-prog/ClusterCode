import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createAuditSink} from './infrastructure/observability/audit-sink.mjs';
import {openStateDirectory} from './infrastructure/persistence/state-file.mjs';
import {createSystem} from './runtime/system.mjs';
import {createDiagnosis} from './ui/diagnosis-core.mjs';

test('bounded asynchronous sink preserves order, counts overflow and failed batches, and flushes on close',async()=>{
 const chunks=[];let release,entered;
 const start=new Promise(r=>entered=r);
 const sink=createAuditSink({maxQueued:3,batchSize:2,recentLimit:2,append:async chunk=>{chunks.push(chunk);if(chunks.length===1){entered();await new Promise(r=>release=r);}else throw Error('disk failure');}});
 assert.equal(sink.write({event:'one',traceId:'t'}),true);
 assert.equal(sink.write({event:'two',traceId:'t'}),true);
 await start;
 assert.equal(sink.write({event:'three',traceId:'t'}),true);
 assert.equal(sink.write({event:'overflow'}),false);
 assert.equal(sink.stats().inFlight,2);assert.equal(sink.stats().dropped,1);
 assert.deepEqual(sink.query({trace:'t'}).items.map(r=>r.event),['three','two']);
 release();await sink.close();
 assert.equal(sink.stats().persisted,2);assert.equal(sink.stats().failed,1);assert.equal(sink.stats().writeErrors,1);
 assert.equal(sink.stats().queued,0);
 assert.deepEqual(chunks.flatMap(chunk=>chunk.trim().split('\n').map(l=>JSON.parse(l).event)),['one','two','three']);
});
test('actual admin CLI can inspect recent traces; awaited state shutdown durably drains audit',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'dcam-audit-')),state=openStateDirectory(dir),token=Symbol();
 const system=createSystem({...state,authorize:t=>t===token?{id:'admin',role:'admin'}:null}),cli=createDiagnosis({source:system.source(token)});
 try{
   await cli.execute('system api list -Limit 1');
   const entries=await cli.execute('fabric audit -Event fabric.result');
   const entry=entries.items.find(row=>row.api==='system.api.list');assert.ok(entry?.traceId);
   const trace=await cli.execute('fabric audit -Trace '+entry.traceId);
   assert.ok(trace.items.some(row=>row.event==='system.management.result'));
   assert.ok((await cli.execute('fabric audit stats')).accepted>0);
 }finally{cli.dispose();await state.close();}
 try{const records=readFileSync(join(dir,'audit.jsonl'),'utf8').trim().split('\n').map(JSON.parse);assert.ok(records.some(r=>r.event==='fabric.result'));const reopened=openStateDirectory(dir);await reopened.close();}
 finally{rmSync(dir,{recursive:true,force:true});}
});
