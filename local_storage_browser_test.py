"""Real Chromium IndexedDB, version reconstruction, cross-tab CAS and production UI."""
from http.server import ThreadingHTTPServer
from threading import Thread
from pathlib import Path
import os
from playwright.sync_api import sync_playwright, expect
from serve import Handler, ROUTE

server=ThreadingHTTPServer(("127.0.0.1",0),Handler)
Thread(target=server.serve_forever,daemon=True).start()
url=f"http://127.0.0.1:{server.server_port}{ROUTE}"
with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE"),args=["--no-sandbox"])
    page=browser.new_page()
    page.on("pageerror", lambda err: print("PAGEERROR", err, flush=True))
    page.on("console", lambda msg: print("BROWSER", msg.type, msg.text, flush=True) if msg.type in ("error", "warning") else None)
    page.goto(url)
    # A modal startup loader makes the workspace inert until its closing animation.
    expect(page.locator("#globalLoader")).not_to_be_visible()
    expect(page.locator("#draft")).to_be_enabled()
    result=page.evaluate("""async()=>{
      const {createLocalStorageModel}=await import('./client/model/local-storage.mjs');
      const {pipeData}=await import('./client/data/stream.mjs');
      const scope='test-'+crypto.randomUUID(),policy=()=>({localFlushMs:100,localSnapshotEvery:3,localStorageWarningPercent:80});
      const a=await createLocalStorageModel(scope,{policy});
      a.stage('documents/a.md',{text:'one',file:new File(['abc'],'a.txt',{type:'text/plain',lastModified:1})});await a.flush();
      const first=(await a.list())[0].HASH;
      a.stage('documents/a.md',{text:'two'});await a.flush();
      const second=(await a.list())[0].HASH;
      const b=await createLocalStorageModel(scope,{policy});
      a.stage('documents/a.md',{text:'three'});await a.flush();
      b.stage('documents/a.md',{text:'other'});await b.flush();
      const branches=await b.branch('list');if(Object.keys(branches).length!==2)throw Error('lost competing branch');
      const before=await b.verify();if(before.integrity!=='PASS')throw Error('bad tree');
      const stale=await b.restore('HASH',first,'documents/a.md');
      const otherBranch=Object.entries(branches).find(([,v])=>v.state==='ACTIVE')[0];
      await b.branch('archive',otherBranch,{confirm:true});
      try{await b.restore('HASH',first,'documents/a.md',{confirm:true,expectedHash:stale.hash,expectedGeneration:stale.generation});throw Error('accepted stale plan');}catch(e){if(e.code!=='STALE_RESTORE_PLAN')throw e;}
      const plan=await b.restore('HASH',first,'documents/a.md');
      await b.restore('HASH',first,'documents/a.md',{confirm:true,expectedHash:plan.hash,expectedGeneration:plan.generation});
      const restored=new Map(await b.readAll()).get('documents/a.md');
      if(restored.text!=='one'||await restored.file.text()!=='abc')throw Error('restore failed');
      const diff=await b.files('HASH',second);if(diff.files[0].kind!=='M')throw Error('change index wrong');
      const output=[];await pipeData(new Blob(['stream']),new WritableStream({write(v){output.push(v)}}));
      if(await new Blob(output).text()!=='stream')throw Error('stream failed');
      const other=await createLocalStorageModel(scope+'-other',{policy});if((await other.readAll()).length)throw Error('principal leak');
      await other.close();await a.close();await b.close();
      const reopened=await createLocalStorageModel(scope,{policy});
      if(new Map(await reopened.readAll()).get('documents/a.md').text!=='one')throw Error('reopen failed');
      await reopened.close();
      const {openIndexTrans}=await import('./client/data/index-trans.mjs');
      let failures=1;
      const flaky=await createLocalStorageModel(scope+'-flaky',{policy,openTrans:async id=>{const tx=await openIndexTrans(id);return {...tx,apply:async(...args)=>{if(failures-->0)throw new DOMException('quota','QuotaExceededError');return tx.apply(...args);}}}});
      flaky.stage('documents/retry',{text:'retain'});
      try{await flaky.flush();throw Error('expected injected failure');}catch(e){if(e.name!=='QuotaExceededError')throw e;}
      if(flaky.status().state!=='ERROR'||flaky.status().pending!==1)throw Error('lost pending batch');
      await flaky.retry();if(flaky.status().state!=='SAVED')throw Error('retry failed');
      await flaky.close();
      const {createChatStorage}=await import('./client/model/chat-storage.mjs');
      const lazyScope=scope+'-lazy',seed=await createChatStorage(lazyScope,{policy:()=>({...policy(),localSnapshotEvery:32})});
      for(const id of ['a','b']){seed.agent(id,{id,name:id});seed.room(id,'m',{id:'m',text:id,persistOrder:0,files:[{id:'f',name:id+'.txt',file:new File([id],id+'.txt')}]});}
      await seed.flush();await seed.close();
      let blobReads=0,stateReads=[];
      const lazy=await createChatStorage(lazyScope,{policy:()=>({...policy(),localSnapshotEvery:32,localFlushMs:10000}),openTrans:async id=>{const tx=await openIndexTrans(id);return {...tx,state:options=>{stateReads.push(options);return tx.state(options);},get:(store,key)=>{if(store==='blobs')blobReads++;return tx.get(store,key);}}}});
      const summary=await lazy.hydrateIndex();if(summary.roomIndex.size!==2||blobReads!==0)throw Error('eager payload load');
      const one=await lazy.hydrateRoom('a');if(one.messages.get('a')[0].text!=='a'||blobReads!==1)throw Error('room lazy load');
      const cli=await createLocalStorageModel(lazyScope,{policy});
      lazy.stage('documents/test',{x:1});const status=await cli.inspect();if(status.otherPending!==1||status.counts.objects!==6)throw Error('status not actual: '+JSON.stringify(status));
      await lazy.flush();if(!stateReads.some(v=>v?.keys?.length===1&&v.keys[0]==='documents/test'))throw Error('not incremental');
      const actual=await cli.usage();if(actual.account.blobBytes!==2||actual.account.blobCount!==2)throw Error('logical storage metric');
      const cancel=new AbortController();cancel.abort();try{await cli.verify({signal:cancel.signal});throw Error('cancel ignored');}catch(e){if(e.name!=='AbortError')throw e;}
      const oldReads=blobReads,deleteKeys=await lazy.planRoomDeletion(['b']);if(deleteKeys.length!==2||blobReads!==oldReads)throw Error('deletion unnecessarily decoded attachments');
      lazy.stageDeletes(deleteKeys);await lazy.flush();
      const afterDelete=await lazy.hydrateIndex();if(afterDelete.roomIndex.has('b')||afterDelete.agents.length!==2||afterDelete.roomIndex.get('a').messages!==1)throw Error('room deletion scope');
      if(blobReads!==oldReads)throw Error('deletion payload reads');
      await cli.close();await lazy.close();return true;
    }""")
    assert result
    page.locator("#draft").fill("durable browser chat")
    expect(page.locator('[data-act="submit"]')).to_be_enabled(timeout=5000)
    page.locator('[data-act="submit"]').click()
    expect(page.locator("#messageList")).to_contain_text("durable browser chat")
    # Wait for actual IndexedDB commit, not merely a timer.
    # Await the asynchronous IDB read itself: Playwright's polling predicate
    # may treat a pending Promise as truthy before the transaction finishes.
    for _ in range(200):
        hydrated=page.evaluate("""async()=>{const {createChatStorage}=await import('./client/model/chat-storage.mjs');const m=await createChatStorage('static-preview');const r=await m.hydrate();await m.close();return {agents:r.agents.length,messages:[...r.messages.values()].flat().filter(x=>x.text==='durable browser chat').length};}""")
        if hydrated["agents"] and hydrated["messages"]:
            break
        page.wait_for_timeout(25)
    assert hydrated["agents"] and hydrated["messages"], hydrated
    page.reload()
    expect(page.locator("#globalLoader")).not_to_be_visible()
    expect(page.locator("#messageList")).to_contain_text("durable browser chat")
    page.goto(url+"diagnosis/")
    result=page.evaluate("""async()=>{const {createVersionCLI}=await import('../client/model/version-cli.mjs');return createVersionCLI(()=> 'static-preview')('version list')}""")
    assert "TIME" in result and "HASH" in result and "FILES" in result
    browser.close()
server.shutdown()
print("Local storage browser regression passed.")
