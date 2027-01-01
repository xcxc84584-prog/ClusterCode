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
      // Persistent sync row CAS is independent of the version tree and account scoped.
      const ledger=await openIndexTrans(scope+'-ledger'),ledgerPath='virtual path/chat/r/block/0';
      await ledger.syncCAS(ledgerPath,0,{local:{hash:'a',bytes:new Uint8Array([1,2])},pending:null});
      ledger.close();
      const again=await openIndexTrans(scope+'-ledger');
      if((await again.syncGet(ledgerPath)).local.bytes[1]!==2||(await again.state({metadataOnly:true})).meta.generation!==0||(await again.measure()).syncBlockBytes!==2)throw Error('sync ledger persistence/accounting failed');
      try{await again.syncCAS(ledgerPath,0,{});throw Error('accepted stale ledger CAS');}catch(e){if(e.code!=='REVISION_CONFLICT')throw e;}
      again.close();
      // Same-time cursor, split snapshot, legacy conversion and no history scan on normal checkpoints.
      const {revision}=await import('./client/data/version.mjs');
      const paging=await openIndexTrans(scope+'-paging'),initial=(await paging.state({metadataOnly:true})).meta;
      const tied=await Promise.all([1,2,3,4,5].map(i=>revision(null,[],{time:1234,nonce:'node-'+i})));
      await paging.apply(0,{meta:initial,versions:tied});
      const page1=await paging.versions({limit:2}),page2=await paging.versions({limit:2,before:{time:page1.at(-1).time,hash:page1.at(-1).hash}}),page3=await paging.versions({limit:2,before:{time:page2.at(-1).time,hash:page2.at(-1).hash}});
      if(new Set([...page1,...page2,...page3].map(n=>n.hash)).size!==5||page3.length!==1)throw Error('same-time paging lost rows');
      paging.close();
      const pageModel=await createLocalStorageModel(scope+'-block-page',{policy});
      for(let i=0;i<7;i++)pageModel.stage('chat/room/messages/'+i,{i});
      pageModel.stage('chat/other/messages/0',{i:99});await pageModel.flush();
      const block1=await pageModel.readPage({prefix:'chat/room/',limit:3});
      const block2=await pageModel.readPage({prefix:'chat/room/',limit:3,after:block1.nextCursor,generation:block1.generation});
      const block3=await pageModel.readPage({prefix:'chat/room/',limit:3,after:block2.nextCursor,generation:block1.generation});
      if([...block1.rows,...block2.rows,...block3.rows].map(r=>r.value.i).join(',')!=='0,1,2,3,4,5,6')throw Error('block paging mismatch');
      pageModel.stage('chat/room/messages/7',{i:7});await pageModel.flush();
      try{await pageModel.readPage({prefix:'chat/room/',after:block1.nextCursor,generation:block1.generation});throw Error('stale page accepted');}catch(e){if(e.code!=='REVISION_CONFLICT')throw e;}
      await pageModel.close();

      const splitScope=scope+'-split';let historyReads=0;
      const split=await createLocalStorageModel(splitScope,{policy:()=>({...policy(),localSnapshotEvery:2}),openTrans:async id=>{const tx=await openIndexTrans(id);return {...tx,get:(name,key)=>{if(name==='versions')historyReads++;return tx.get(name,key);}}}});
      split.stage('a',{blob:new Blob(['same'])});await split.flush();
      const raw=await openIndexTrans(splitScope),full=await raw.state({metadataOnly:true,includeSnapshot:true});
      if(full.meta.full.refs||full.meta.full.files!==1||full.snapshot.refs.length!==1)throw Error('snapshot is not separated');
      // Simulate the previous persisted format, without changing DB schema/version.
      const oldDB=await new Promise((yes,no)=>{const r=indexedDB.open('cluster-code.local.v1.'+encodeURIComponent(splitScope),1);r.onsuccess=()=>yes(r.result);r.onerror=()=>no(r.error);});
      await new Promise((yes,no)=>{const tx=oldDB.transaction('metadata','readwrite'),s=tx.objectStore('metadata');s.put({...full.meta,full:full.snapshot},'state');s.delete('full');tx.oncomplete=yes;tx.onabort=()=>no(tx.error);});oldDB.close();
      const legacy=await raw.state({metadataOnly:true,includeSnapshot:true});if(legacy.snapshot.refs.length!==1)throw Error('legacy snapshot read failed');
      split.stage('b',{blob:new Blob(['same'])});await split.flush();
      const converted=await raw.state({metadataOnly:true,includeSnapshot:true});
      if(converted.meta.full.refs||!(await raw.get('metadata','full')))throw Error('legacy conversion failed');
      split.stage('c',{blob:new Blob(['same'])});await split.flush();
      if(historyReads!==0)throw Error('ordinary checkpoint traversed retained history');
      const counts=await raw.counts();if(counts.blobs!==1||counts.values!==1)throw Error('payload dedup failed');
      const listed=await split.list({limit:2}),next=await split.list({limit:2,before:listed.at(-1).HASH});
      if(next.length!==1||listed.some(n=>n.HASH===next[0].HASH))throw Error('model paging failed');
      if((await split.verify()).integrity!=='PASS')throw Error('split integrity failed');
      raw.close();await split.close();
      // Retiring an archived branch removes only its unreachable history and blobs.
      const gcScope=scope+'-gc',gcPolicy=()=>({...policy(),localSnapshotEvery:1});
      const main=await createLocalStorageModel(gcScope,{policy:gcPolicy});
      main.stage('base',{file:new Blob(['base'])});await main.flush();
      const fork=await createLocalStorageModel(gcScope,{policy:gcPolicy});
      main.stage('unique',{file:new Blob(['retire'])});await main.flush();
      const retired=(await main.list())[0].HASH;
      fork.stage('keep',{file:new Blob(['keep'])});await fork.flush();
      const active=Object.entries(await fork.branch('list')).find(([,v])=>v.state==='ACTIVE')[0];
      await fork.branch('archive',active,{confirm:true});
      fork.stage('next',{file:new Blob(['next'])});await fork.flush();
      const gc=await openIndexTrans(gcScope);
      if(await gc.get('versions',retired)||(await gc.counts()).blobs!==3||Object.keys(await fork.branch('list')).length!==1)throw Error('archive garbage collection failed');
      if((await fork.verify()).integrity!=='PASS')throw Error('GC removed reachable content');
      gc.close();await main.close();await fork.close();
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
      await cli.close();await lazy.close();
      // A permanently erased file can already be absent from the live refs,
      // with only its durable delete descriptor remaining in IndexedDB.
      const eraseScope=scope+'-erase-records';
      const eraseModel=await createLocalStorageModel(eraseScope,{policy,cloudEnabled:true});
      eraseModel.stage('chat/erased/a',{text:'old'});eraseModel.stage('chat/erased/b',{text:'also old'});
      eraseModel.stage('chat/erased-neighbor/a',{text:'keep'});await eraseModel.flush();
      eraseModel.stageDeletes(['chat/erased/a']);await eraseModel.flush();
      const eraseTx=await openIndexTrans(eraseScope);
      if(!(await eraseModel.recordOutbox()).some(e=>e.path==='virtual path/chat/erased/a'&&e.hash===null))throw Error('missing fixture deletion');
      await eraseModel.permanentErase(['virtual path/chat/erased/']);
      if((await eraseModel.recordOutbox()).some(e=>e.path.startsWith('virtual path/chat/erased/')))throw Error('erased outbox survived');
      if((await eraseModel.recordOutbox()).length!==1||!(await eraseModel.readRecord('chat/erased-neighbor/a')).value)throw Error('unrelated journal erased');
      eraseModel.stage('agents/old',{text:'before'});await eraseModel.flush();
      eraseModel.stageDeletes(['agents/old']);await eraseModel.flush();
      const old=(await eraseModel.recordOutbox()).find(e=>e.path==='virtual path/agents/old');
      await eraseModel.deferRecord(old,{state:'terminal',lastError:'PATH_ERASED'});
      eraseModel.stage('agents/old',{text:'new local edit'});await eraseModel.flush();
      if(await eraseModel.retireErasedRecord(old))throw Error('retired a newer edit');
      if((await eraseModel.readRecord('agents/old')).value.text!=='new local edit')throw Error('new local data lost');
      eraseModel.stageDeletes(['agents/old']);await eraseModel.flush();
      const removed=(await eraseModel.recordOutbox()).find(e=>e.path==='virtual path/agents/old');
      if(!await eraseModel.retireErasedRecord(removed))throw Error('absent record not retired');
      if((await eraseModel.recordOutbox()).some(e=>e.path==='virtual path/agents/old'))throw Error('stale descriptor remained');
      if((await eraseModel.verify()).integrity!=='PASS')throw Error('local tree damaged by retirement');
      eraseTx.close();await eraseModel.close();
      const backupSource=await createChatStorage(scope+'-backup-source',{policy});
      backupSource.agent('r',{id:'r',name:'Room'});
      backupSource.room('r','m',{id:'m',text:'first',persistOrder:0,files:[{id:'f',file:new File(['abc'],'a.txt')}]});
      await backupSource.flush();
      backupSource.room('r','m',{id:'m',text:'second',persistOrder:0,files:[{id:'f',file:new File(['abc'],'a.txt')}]});await backupSource.flush();
      backupSource.stage('documents/second',{text:'second selected'});backupSource.stage('private/secret',{secret:'excluded'});await backupSource.flush();
      const backup=await backupSource.download(['virtual path/chat/r/','virtual path/documents/second']);
      const dest=await createChatStorage(scope+'-backup-target',{policy});dest.stage('documents/keep',{text:'retain'});await dest.flush();
      let backupPlan=await dest.uploadrecover(backup.file);
      dest.stage('documents/keep',{text:'newer'});await dest.flush();
      try{await dest.uploadrecover(backup.file,{confirm:true,expectedHash:backupPlan.hash,expectedGeneration:backupPlan.generation});throw Error('accepted stale backup plan');}catch(e){if(e.code!=='STALE_RESTORE_PLAN')throw e;}
      backupPlan=await dest.uploadrecover(backup.file);
      const recovered=await dest.uploadrecover(backup.file,{confirm:true,expectedHash:backupPlan.hash,expectedGeneration:backupPlan.generation});
      if(!recovered.committed||(await dest.verify()).integrity!=='PASS')throw Error('version backup invalid');
      const target=new Map(await dest.readAll());if(target.has('private/secret')||target.get('documents/keep').text!=='newer'||target.get('documents/second').text!=='second selected')throw Error('backup scope not preserved');
      const room=(await dest.hydrateRoom('r')).messages.get('r')[0];if(room.text!=='second'||await room.files[0].file.text()!=='abc')throw Error('backup room restore failed');
      if((await dest.list()).length<3)throw Error('backup history missing');
      await backupSource.close();await dest.close();return true;
    }""")
    assert result
    page.locator("#files").set_input_files({"name":"before.txt","mimeType":"text/plain","buffer":b"old attachment"})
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
    # Reproduce: populated room -> confirm permanent deletion in another
    # storage connection -> empty workspace -> send new data -> fresh Room ID.
    old_room=page.evaluate("""async()=>{const {createChatStorage}=await import('./client/model/chat-storage.mjs');const m=await createChatStorage('static-preview');const h=await m.hydrate();const id=[...h.messages].find(([,messages])=>messages.some(x=>x.text==='durable browser chat'))?.[0];if(!id)throw Error('room fixture missing');await m.permanentErase(['virtual path/chat/'+encodeURIComponent(id)+'/']);await m.close();return id;}""")
    expect(page.locator("#messageList")).not_to_contain_text("durable browser chat")
    expect(page.locator("#draft")).to_be_enabled()
    assert page.evaluate("""async(old)=>{const {createLocalStorageModel}=await import('./client/model/local-storage.mjs');const m=await createLocalStorageModel('static-preview',{cloudEnabled:true});const path='chat/'+encodeURIComponent(old)+'/messages/stale';m.stage(path,{id:'stale',text:'must not resurrect'});let blocked=false;try{await m.flush();}catch(e){blocked=e.code==='ROOM_ERASED';}if(!blocked)throw Error('stale writer crossed room fence');await m.acceptRoomErasure([encodeURIComponent(old)]);await m.close();return blocked;}""",old_room)
    page.locator("#files").set_input_files({"name":"after.txt","mimeType":"text/plain","buffer":b"new attachment"})
    page.locator("#draft").fill("new room after permanent erase")
    page.locator('[data-act="submit"]').click()
    expect(page.locator("#messageList")).to_contain_text("new room after permanent erase")
    for _ in range(200):
        state=page.evaluate("""async(old)=>{const {createChatStorage}=await import('./client/model/chat-storage.mjs');const m=await createChatStorage('static-preview');const h=await m.hydrate();const id=[...h.messages].find(([,messages])=>messages.some(x=>x.text==='new room after permanent erase'))?.[0];const retired=await m.roomRetired(old);const oldExists=h.agents.some(a=>a.id===old)||h.messages.has(old);await m.close();const attached=h.messages.get(id)?.find(x=>x.text==='new room after permanent erase')?.files?.[0]?.name??null;return {id:id??null,retired,oldExists,attached};}""",old_room)
        if state["id"]:
            break
        page.wait_for_timeout(25)
    assert state["id"] and state["id"]!=old_room and state["retired"] and not state["oldExists"] and state["attached"]=="after.txt", state
    # Repeated New Chat presses and draft-mode toggles must not materialize an agent.
    for _ in range(10):
        page.locator('[data-act="fresh"]').click()
    page.wait_for_timeout(700)
    empty_state=page.evaluate("""async()=>{const {createChatStorage}=await import('./client/model/chat-storage.mjs');const m=await createChatStorage('static-preview');const h=await m.hydrate();await m.close();return h.agents.map(a=>a.id);}""")
    assert empty_state==[state["id"]], empty_state
    page.locator("#draft").fill("another independent room")
    page.locator('[data-act="submit"]').click()
    expect(page.locator("#messageList")).to_contain_text("another independent room")
    for _ in range(200):
        new_state=page.evaluate("""async()=>{const {createChatStorage}=await import('./client/model/chat-storage.mjs');const m=await createChatStorage('static-preview');const h=await m.hydrate();const id=[...h.messages].find(([,messages])=>messages.some(x=>x.text==='another independent room'))?.[0];await m.close();return {id:id??null,ids:h.agents.map(a=>a.id)};}""")
        if new_state["id"]:
            break
        page.wait_for_timeout(25)
    assert new_state["id"] and new_state["id"]!=state["id"] and new_state["id"]!=old_room, new_state
    assert len(set(new_state["ids"]))==len(new_state["ids"])
    assert set(new_state["ids"])=={state["id"],new_state["id"]}, new_state
    # User reproduction: send -> reload -> history -> delete once.
    page.reload()
    expect(page.locator("#globalLoader")).not_to_be_visible()
    expect(page.locator("#draft")).to_be_enabled()
    page.locator('[data-act="past"]').click()
    row=page.locator('[data-history-room="'+new_state["id"]+'"]')
    expect(row).to_be_visible()
    row.press("Delete")
    page.locator('[data-act="historyBegin"]').click()
    page.locator('[data-act="historyConfirm"]').click()
    page.locator('[data-act="historyDelete"]').click()
    expect(page.locator("#historyRows")).not_to_contain_text("another independent room")
    expect(page.locator("#historyRows")).to_contain_text("new room after permanent erase")
    deleted=page.evaluate("""async(id)=>{const {createChatStorage}=await import('./client/model/chat-storage.mjs');const m=await createChatStorage('static-preview');const h=await m.hydrate();const retired=await m.roomLogicallyDeleted(id);const imported=await m.importRecord('agents/'+id,{id,name:'stale cloud room'});await m.close();return retired&&!imported&&!h.agents.some(a=>a.id===id)&&!h.messages.has(id);}""",new_state["id"])
    assert deleted, "history list refreshed before local deletion committed"
    page.reload()
    expect(page.locator("#globalLoader")).not_to_be_visible()
    page.locator('[data-act="past"]').click()
    expect(page.locator("#historyRows")).not_to_contain_text("another independent room")
    expect(page.locator("#historyRows")).to_contain_text("new room after permanent erase")
    page.goto(url+"diagnosis/")
    result=page.evaluate("""async()=>{const {createVersionCLI}=await import('../client/model/version-cli.mjs');return createVersionCLI(()=> 'static-preview')('version list')}""")
    assert "TIME" in result and "HASH" in result and "FILES" in result

    # Real IndexedDB chronological message windowing (45 msgs -> 30 initial -> 15 older),
    # scroll-anchor preservation, indexed library/favorites without eager blob reads,
    # exact backup planning, and permanentErase integrity.
    page.goto(url)
    win_result=page.evaluate("""async()=>{
      const {createChatStorage}=await import('./client/model/chat-storage.mjs');
      const scope='static-preview-win-'+crypto.randomUUID();
      const policy=()=>({localFlushMs:10000,localSnapshotEvery:64,chatWindowSize:30});
      const m=await createChatStorage(scope,{policy});
      m.agent('w',{id:'w',name:'Window Room'});
      for(let i=0;i<45;i++){
        m.room('w','m'+i,{id:'m'+i,text:'row-'+i,favorite:i===2,persistOrder:i,files:i===3?[{id:'oldimg',name:'old.png',file:new File(['img'],'old.png',{type:'image/png'})}]:[]});
      }
      await m.flush();
      const w1=await m.hydrateRoomWindow('w',{limit:30});
      if(w1.messages.length!==30||!w1.hasMore||w1.messages[0].persistOrder!==15||w1.messages[29].persistOrder!==44)throw Error('initial window mismatch');
      const w2=await m.hydrateRoomWindow('w',{limit:30,before:w1.oldestCursor});
      if(w2.messages.length!==15||w2.hasMore||w2.messages[0].persistOrder!==0||w2.messages[14].persistOrder!==14)throw Error('older window mismatch');
      const lib=await m.queryLibrary('w',{kind:'images',query:'old.png'});
      if(lib.items.length!==1||lib.items[0].id!=='oldimg')throw Error('library index query missed older attachment');
      const fav=await m.queryFavorites('w',{});
      if(fav.items.length!==1||fav.items[0].id!=='m2')throw Error('favorites index query missed older message');
      const exact=await m.download(['virtual path/chat/w/messages/m3']);
      if(!exact.expansions.some(e=>e.reason==='owning-agent')||!exact.expansions.some(e=>e.reason==='message-attachment'))throw Error('exact expansion metadata missing');
      await m.permanentErase(['virtual path/chat/w/messages/m3','virtual path/chat/w/files/oldimg']);
      if((await m.verify()).integrity!=='PASS')throw Error('integrity failed after permanentErase');
      await m.close();
      // Also seed the active static-preview room with 45 messages to verify real UI controls.
      const active=await createChatStorage('static-preview',{policy});
      const idx=await active.hydrateIndex();
      const roomId=idx.agents[0]?.id;
      if(!roomId)throw Error('no active room');
      for(let i=10;i<55;i++)active.room(roomId,'win-m-'+i,{id:'win-m-'+i,role:'user',text:'window-item-'+i,persistOrder:i});
      await active.flush();await active.close();
      localStorage.setItem('cc.chat.last-room:static-preview',JSON.stringify(roomId));
      return true;
    }""")
    assert win_result
    page.reload()
    expect(page.locator("#globalLoader")).not_to_be_visible()
    expect(page.locator("#windowControls")).to_be_visible()
    expect(page.locator('[data-act="loadOlder"]')).to_be_visible()
    page.evaluate("""()=>{
      const btn=document.querySelector('[data-act="loadOlder"]');
      btn.addEventListener('click',()=>{
        const v=document.querySelector('.messages');
        window.__beforeLoadOlder={h:v.scrollHeight,top:v.scrollTop};
      },{capture:true,once:true});
    }""")
    page.locator('[data-act="loadOlder"]').click()
    expect(page.locator("#windowControls")).to_be_hidden()
    before=page.evaluate("""()=>window.__beforeLoadOlder""")
    after=page.evaluate("""()=>{const v=document.querySelector('.messages');return {h:v.scrollHeight,top:v.scrollTop};}""")
    assert before and after["h"]>before["h"], (before,after)
    expected_top=before["top"]+(after["h"]-before["h"])
    assert abs(after["top"]-expected_top)<=80, (before,after,expected_top)
    assert after["top"]>0, (before,after)
    # Conflict versions are canonical IndexedDB branches, deduplicated across reopening.
    assert page.evaluate("""async()=>{
      const {createLocalStorageModel}=await import('./client/model/local-storage.mjs');
      const id='branch-test-'+crypto.randomUUID(),key='chat/r/messages/m',revision='b'.repeat(64);
      let m=await createLocalStorageModel(id);
      m.stage(key,{id:'m',text:'local'});await m.flush();
      if(!await m.preserveRemoteBranch(revision,new Map([[key,{id:'m',text:'remote'}]])))throw Error('branch missing');
      if(await m.preserveRemoteBranch(revision,new Map([[key,{id:'m',text:'remote'}]])))throw Error('duplicate branch');
      if((await m.readRecord(key)).value.text!=='local')throw Error('main overwritten');
      await m.close();m=await createLocalStorageModel(id);
      if((await m.verify()).integrity!=='PASS'||Object.keys(await m.branch('list')).length!==2)throw Error('branch lost on reload');
      await m.branch('select','cloud-'+revision,{confirm:true});
      if((await m.readRecord(key)).value.text!=='remote')throw Error('branch not restorable');
      await m.close();return true;
    }""")
    # Actual attachment viewer renders local Mermaid bundle with an isolated SVG image.
    page.evaluate("""async()=>{
      const {openMarkdownFile}=await import('./ui/markdown-viewer.mjs');
      await openMarkdownFile({name:'diagram.md',file:new File(['# Diagram\\n\\n```mermaid\\nflowchart TD\\nA[Start] --> B[End]\\n```'],'diagram.md',{type:'text/markdown'})},{t:k=>k});
    }""")
    expect(page.locator("#mdDocumentBody .md-mermaid")).to_be_visible(timeout=15000)
    assert page.locator("#mdDocumentBody .md-mermaid").evaluate("(img)=>img.src.startsWith('data:image/svg+xml')")
    page.wait_for_function("document.querySelector('#mdDocumentBody .md-mermaid').naturalWidth > 0")
    page.locator("#mdMode").click()
    expect(page.locator("#mdSource")).to_be_visible()
    assert "flowchart TD" in page.locator("#mdSource").input_value()
    browser.close()
server.shutdown()
print("Local storage browser regression passed.")

