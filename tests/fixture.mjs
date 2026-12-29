// This module is served only by the browser test harness.
export function mountFixture(mount) {
  const agents = [{
    id: 'main',
    name: 'Main Agent',
    parent: null,
    status: 'running',
    model: 'GPT-6.2 Sol'
  }, {
    id: 'a1',
    name: 'Sub Agent 01',
    parent: 'main',
    status: 'running',
    model: 'GPT-6.2 Sol'
  }, {
    id: 'a11',
    name: 'Sub Agent 01.1',
    parent: 'a1',
    status: 'running',
    model: 'GPT-6 Luna'
  }, {
    id: 'a12',
    name: 'Sub Agent 01.2',
    parent: 'a1',
    status: 'waiting',
    model: 'GPT-6 Luna'
  }, {
    id: 'a2',
    name: 'Sub Agent 02',
    parent: 'main',
    status: 'running',
    model: 'GPT-6.2 Sol'
  }, {
    id: 'a21',
    name: 'Sub Agent 02.1',
    parent: 'a2',
    status: 'error',
    model: 'GPT-6 Luna'
  }, {
    id: 'a3',
    name: 'Sub Agent 03',
    parent: 'main',
    status: 'running',
    model: 'GPT-6 Luna'
  }];
  const messages = new Map([['main', [
    {role:'user', text:'Inspect the database module and deployment.'},
    {role:'assistant', text:'正在檢查資料庫節點與部署設定。'}
  ]]]);
  const timers = new Map();
  const stop = id => {
    clearTimeout(timers.get(id));
    timers.delete(id);
  };
  const app = mount({
    agents: agents.map(a => ({...a, workMode:true})),
    messages, initialRoom:'main', expandedIds:['main','a1','a2'],
    execution: {
      submit(id) {
        app.applyExecutionState(id, {status:'running', busy:true});
        stop(id);
        timers.set(id, setTimeout(() => finish(id, false), 15000));
      },
      stop: id => finish(id, true),
      remove: stop
    }
  });
  function finish(id, stopped) {
    stop(id);
    app.applyExecutionState(id, {
      status:'idle', completed:!stopped,
      message:stopped ? 'Task stopped.' : 'Task completed.'
    });
  }
  return app;
}
