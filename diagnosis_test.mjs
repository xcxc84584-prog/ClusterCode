import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createDiagnosis} from './ui/diagnosis-core.mjs';
import {tokenize,createCommandRegistry} from './ui/diagnosis-command.mjs';
import {autoPlacements,createWindows} from './ui/diagnosis-windows.mjs';
import {createDataRegistry,normalizePoints} from './ui/diagnosis-data.mjs';
import {plotMarkup} from './ui/diagnosis-plot.mjs';

test('case-insensitive tree parsing, help, completion and invalid command handling',async()=>{
  const cli=createDiagnosis();
  assert.match(await cli.execute('Get-Help'),/chart/);
  assert.match(await cli.execute('help diagnosis chart'),/window/);
  assert.match(await cli.execute('help diagnosis chart window'),/create/);
  assert.match(await cli.execute('Get-Help diagnosis chart window create -Examples'),/EXAMPLES/);
  assert.match(await cli.execute('diagnosis chart window create -?'),/SYNTAX/);
  assert.deepEqual(cli.complete('help diagnosis chart '),['axis','data','layout','range','type','window']);
  assert.deepEqual(cli.complete('diagnosis chart win'),['window']);
  assert.deepEqual(cli.complete('diagnosis chart window create -I'),['-Id']);
  assert.deepEqual(tokenize('diagnosis log event list -Search "two words"'),['diagnosis','log','event','list','-Search','two words']);
  assert.deepEqual(tokenize("  # comment"),[]);
  assert.throws(()=>tokenize('help | cls'),/shell operators/);
  await assert.rejects(cli.execute('diagnosis chart window create -Id 1 -Id 2'),e=>e.code==='INVALID_PARAMETER');
  await assert.rejects(cli.execute('diagnosis chart window delete'),e=>e.code==='MISSING_PARAMETER');
  await assert.rejects(cli.execute('diagnosis unknown invalid point'),e=>e.code==='UNKNOWN_COMMAND');
  assert.equal(await cli.execute('DIAGNOSIS Chart WINDOW CREATE -ID 1'),'Created chart 1');
  assert.deepEqual(await cli.execute('cls'),{clear:true});cli.dispose();
});
test('window limit, auto geometry, custom collision prevention and deletion',async()=>{
  for(let count=1;count<=9;count++){
    const layout=autoPlacements(count);assert.equal(layout.length,count);
    const occupied=new Set();
    for(const p of layout)for(let r=p.row;r<p.row+p.rows;r++)for(let c=p.col;c<p.col+p.cols;c++){
      assert.ok(c<=6&&r<=3);assert.ok(!occupied.has(r+':'+c));occupied.add(r+':'+c);
    }
    assert.equal(occupied.size,6*Math.max(...layout.map(p=>p.row)));
  }
  const cli=createDiagnosis();
  for(let i=1;i<=9;i++)await cli.execute('diagnosis chart window create');
  await assert.rejects(cli.execute('diagnosis chart window create'),e=>e.code==='WINDOW_LIMIT');
  await cli.execute('diagnosis chart layout set -Mode custom');
  await assert.rejects(cli.execute('diagnosis chart window resize -Id 1 -Rows 1 -Columns 2'),e=>e.code==='LAYOUT_OVERLAP');
  await cli.execute('diagnosis chart window delete -Id 2');
  await cli.execute('diagnosis chart window resize -Id 1 -Rows 1 -Columns 2');
  assert.equal(cli.snapshot().windows[0].placement.cols,2);
  await assert.rejects(cli.execute('diagnosis chart window move -Id 1 -Row 3 -Column 3'),e=>e.code==='LAYOUT_BOUNDS');
  await cli.execute('diagnosis chart window clear');assert.equal(cli.snapshot().windows.length,0);cli.dispose();
});
test('metadata pairing, pluggable definitions, unavailable data and real-source validation',async()=>{
  const cli=createDiagnosis();
  await cli.execute('diagnosis chart window create -Id 1');
  await cli.execute('diagnosis chart axis set -Id 1 -X time -Y database.capacity.remaining');
  assert.equal(cli.snapshot().windows[0].status,'offline');
  assert.equal(cli.snapshot().windows[0].points.length,0);
  await assert.rejects(cli.execute('diagnosis chart axis set -Id 1 -X supplier -Y database.capacity'),e=>e.code==='INCOMPATIBLE_AXES');
  await cli.execute('diagnosis chart axis set -Id 1 -X supplier -Y request.latency');
  assert.equal(cli.snapshot().windows[0].type,'bar');
  await assert.rejects(cli.execute('diagnosis chart type set -Id 1 -Type line'),e=>e.code==='INCOMPATIBLE_CHART');
  const dispose=cli.registerData({id:'gpu.temperature',label:'GPU temperature',kind:'number',dataset:'gpu',unit:'°C',grain:['time']});
  await cli.execute('diagnosis chart axis set -Id 1 -X time -Y gpu.temperature');
  dispose();assert.equal(cli.snapshot().windows[0].status,'incompatible');
  await assert.rejects(cli.execute('diagnosis supplier service switch -Service s -Provider p -Revision 1'),e=>e.code==='CONFIRM_REQUIRED');
  await assert.rejects(cli.execute('diagnosis supplier service switch -Service s -Provider p -Revision 1 -Confirm'),e=>e.code==='SOURCE_UNAVAILABLE');
  cli.dispose();
  const pair=createDataRegistry().pair('time','database.capacity');
  const points=normalizePoints({points:[{x:'2026-01-01T00:00:00Z',y:0},{x:'2026-01-01T00:00:01Z',y:null},{x:'bad',y:42},{x:'2026-01-01T00:00:02Z',y:Infinity}]},pair);
  assert.deepEqual(points.map(p=>p.y),[0,null]);
  assert.equal(normalizePoints({points:Array.from({length:200},()=>({x:1,y:1}))},pair).length,120);
  assert.doesNotMatch(plotMarkup({x:'<script>',y:'z',xKind:'category',type:'bar',points:[{x:'<script>',y:4}]}),/<script>/);
});
test('stale chart requests are aborted and cannot replace newer readings',async()=>{
  const pending=[];
  const source={query(request,{signal}){return new Promise(resolve=>pending.push({request,signal,resolve}));}};
  const cli=createDiagnosis({source});
  await cli.execute('diagnosis chart window create');
  await cli.execute('diagnosis chart axis set -Id 1 -X time -Y database.capacity');
  await cli.execute('diagnosis chart range set -Id 1 -Range 1h');
  assert.equal(pending.length,2);assert.equal(pending[0].signal.aborted,true);
  pending[1].resolve({points:[{x:1000,y:42}]});await new Promise(r=>setImmediate(r));
  pending[0].resolve({points:[{x:1000,y:9}]});await new Promise(r=>setImmediate(r));
  assert.equal(cli.snapshot().windows[0].points[0].y,42);
  cli.dispose();
});
test('extensions register commands without editing the registry and remote execution is explicit',async()=>{
  const registry=createCommandRegistry();
  const unregister=registry.register({path:'diagnosis test fixture read',description:'test-only',params:[{name:'Value',type:'string',required:true}],run:p=>p.value});
  assert.equal(await registry.execute('diagnosis test fixture read -Value "hello world"'),'hello world');
  assert.match(await registry.execute('help diagnosis test fixture'),/read/);
  unregister();await assert.rejects(registry.execute('diagnosis test fixture read -Value a'),e=>e.code==='UNKNOWN_COMMAND');
  let called;
  const cli=createDiagnosis({source:{execute:(r)=>{called=r;return {applied:true};}}});
  assert.deepEqual(await cli.execute('diagnosis supplier service switch -Service compute -Provider cloud -Revision r1 -Confirm'),{applied:true});
  assert.deepEqual(called.args,{service:'compute',provider:'cloud',revision:'r1',confirm:true});cli.dispose();
});
