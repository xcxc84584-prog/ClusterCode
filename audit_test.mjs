import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createAuditArchive,encodeBatch,decodeBatch} from './infrastructure/observability/audit-archive.mjs';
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
 try{const reopened=openStateDirectory(dir);try{const history=await reopened.auditLog.query({window:'24h',event:'fabric.result'});assert.ok(history.items.some(r=>r.event==='fabric.result'));}finally{await reopened.close();}}
 finally{rmSync(dir,{recursive:true,force:true});}
});

test('archive reconstructs every occurrence, compresses duplicate bodies and isolates hourly partitions',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'audit-history-')),now=()=>Date.parse('2026-12-10T00:00:00+08:00');
 const archive=createAuditArchive(dir,{now});
 const rows=Array.from({length:128},(_,i)=>({ts:new Date(now()-3600000+i*1000).toISOString(),id:'id-'+i,traceId:'trace-'+i,model:'example-model',event:'model.result',durationMs:i,outcome:'ok',details:'repeat '.repeat(100)}));
 try{
  const batch=await encodeBatch(rows,now());assert.equal(batch.unique,1);assert.deepEqual((await decodeBatch(batch.line)).rows,rows);
  const source=rows.map(r=>JSON.stringify(r)+'\n').join('');
  await archive.append(source);
  await archive.append(JSON.stringify({...rows[0],ts:'2026-12-08T00:00:00.000Z',id:'old'})+'\n');
  assert.ok(archive.stats().storedBytes<Buffer.byteLength(source)/4);
  assert.equal(readdirSync(join(dir,'audit-v2')).length,2);
  const query={at:'12m10d',window:'12h',model:'example-model',tag:['outcome=ok'],limit:17};
  const results=[];let cursor;
  do{const page=await archive.query({...query,...(cursor?{cursor}:{})});results.push(...page.items);cursor=page.nextCursor;assert.equal(page.scan.corruptFrames,0);}while(cursor);
  assert.deepEqual(results,rows.toReversed());
  const only=await archive.query({...query,id:'id-42'});assert.deepEqual(only.items,[rows[42]]);
  const page=await archive.query(query);await assert.rejects(archive.query({...query,model:'changed',cursor:page.nextCursor}),e=>e.code==='INVALID_CURSOR');
  await assert.rejects(archive.query({at:'2m30d',window:'12h'}),e=>e.code==='INVALID_TIME_RANGE');
  await assert.rejects(archive.query({window:'32d'}),e=>e.code==='INVALID_TIME_RANGE');
  writeFileSync(join(dir,'audit.jsonl'),JSON.stringify(rows[0])+'\n'+JSON.stringify({...rows[0],id:'legacy'})+'\n');
  const old=await archive.query({legacy:true,at:'12m10d',window:'12h',limit:1});assert.equal(old.items[0].id,'legacy');
  const next=await archive.query({legacy:true,at:'12m10d',window:'12h',limit:1,cursor:old.nextCursor});assert.equal(next.items[0].id,rows[0].id);
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('historical CLI query survives restart and supports label filtering and pagination',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'audit-cli-')),token=Symbol();
 const first=openStateDirectory(dir);
 try{
  for(let i=0;i<3;i++)first.audit({event:'model.result',id:'id-'+i,model:'test-model',ts:'2026-12-09T15:00:00.000Z'});
  await first.close();
  const second=openStateDirectory(dir),system=createSystem({...second,authorize:t=>t===token?{id:'admin',role:'admin'}:null}),cli=createDiagnosis({source:system.source(token)});
  try{
   const command='fabric audit -At 2026-12-10T00:00:00+08:00 -Window 12h -Model test-model -Tag event=model.result -Limit 2';
   const page=await cli.execute(command);assert.deepEqual(page.items.map(r=>r.id),['id-2','id-1']);
   assert.ok(page.nextCursor);const last=await cli.execute(command+' -Cursor '+page.nextCursor);assert.deepEqual(last.items.map(r=>r.id),['id-0']);
   const one=await cli.execute('log event list -At 2026-12-10T00:00:00+08:00 -Window 12h -Id id-1');assert.equal(one.items[0].model,'test-model');
   const topology=await cli.execute('fabric topology check');assert.equal(topology.valid,true);assert.equal(topology.distributed,false);
  }finally{cli.dispose();await second.close();}
 }finally{await first.close();rmSync(dir,{recursive:true,force:true});}
});

test('archive bounds sparse scans, reports malformed frames and counts partial hour write failures',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'audit-failure-')),now=()=>Date.parse('2026-12-10T00:00:00Z');
 try{
  const archive=createAuditArchive(dir,{now}),row={ts:'2026-12-09T23:00:00.000Z',event:'one'};
  await archive.append(JSON.stringify(row)+'\n');
  const {appendFileSync,mkdirSync}=await import('node:fs');
  appendFileSync(join(dir,'audit-v2','2026-12-09T23.jsonl'),'\ncorrupt\n');
  const valid=await archive.query({window:'2h'});assert.deepEqual(valid.items,[row]);assert.equal(valid.scan.corruptFrames,1);
  const sparse=await archive.query({window:'31d',event:'not-present'});assert.equal(sparse.items.length,0);assert.ok(sparse.nextCursor);assert.equal(sparse.scan.hours,48);
  const aborted=new AbortController();aborted.abort();await assert.rejects(archive.query({window:'1h'},{signal:aborted.signal}),e=>e.code==='CANCELLED');
  mkdirSync(join(dir,'audit-v2','2026-12-09T22.jsonl'));
  const sink=createAuditSink({append:archive.append,now});
  sink.write(row);sink.write({...row,ts:'2026-12-09T22:00:00.000Z'});await sink.close();
  assert.equal(sink.stats().persisted,1);assert.equal(sink.stats().failed,1);assert.equal(sink.stats().writeErrors,1);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
