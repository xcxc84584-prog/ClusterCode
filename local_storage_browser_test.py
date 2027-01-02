"""Real Chromium IndexedDB, version reconstruction, cross-tab CAS and production UI."""
from http.server import ThreadingHTTPServer
from threading import Thread
from pathlib import Path
import os
import re
import tempfile
from playwright.sync_api import sync_playwright, expect
from serve import Handler, ROUTE

server=ThreadingHTTPServer(("127.0.0.1",0),Handler)
Thread(target=server.serve_forever,daemon=True).start()
url=f"http://127.0.0.1:{server.server_port}{ROUTE}"
with sync_playwright() as pw:
    browser=pw.chromium.launch(executable_path=os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE"),args=["--no-sandbox"])
    context=browser.new_context()
    page=context.new_page()
    page.on("pageerror", lambda err: print("PAGEERROR", err, flush=True))
    page.on("console", lambda msg: print("BROWSER", msg.type, msg.text, flush=True) if msg.type in ("error", "warning") else None)
    page.goto(url)
    # A modal startup loader makes the workspace inert until its closing animation.
    expect(page.locator("#globalLoader")).not_to_be_visible()
    expect(page.locator("#draft")).to_be_enabled()
    # V1 databases upgrade in place, retaining legacy payloads and hashes.
    assert page.evaluate("""async()=>{
      const {openIndexTrans}=await import('./client/data/index-trans.mjs');
      const scope='migration-'+crypto.randomUUID(),name='cluster-code.local.v1.'+encodeURIComponent(scope);
      const opening=indexedDB.open(name,1);opening.onupgradeneeded=()=>{const db=opening.result;for(const key of ['objects','values','blobs','versions','metadata']){const store=db.createObjectStore(key);if(key==='versions')store.createIndex('time','time');}};
      const db=await new Promise((ok,no)=>{opening.onsuccess=()=>ok(opening.result);opening.onerror=()=>no(opening.error);});
      await new Promise((ok,no)=>{const tx=db.transaction(['values','blobs'],'readwrite');tx.objectStore('values').put(['scalar','legacy'],'oldValue');tx.objectStore('blobs').put(new Blob(['legacy bytes']),'oldBlob');tx.oncomplete=ok;tx.onabort=()=>no(tx.error);});db.close();
      const it=await openIndexTrans(scope);if((await it.get('values','oldValue'))[1]!=='legacy'||await (await it.get('blobs','oldBlob')).text()!=='legacy bytes')throw Error('migration lost V1 records');
      const {meta}=await it.state();const big=new Blob(['a'.repeat(1_100_000)],{type:'text/plain'});
      await it.apply(meta.generation,{meta,blobs:[['newBlob',big]],values:[['newValue',['scalar','new']]]});
      if((await it.counts()).blockData!==4||await (await it.readBlobRange('newBlob',{start:511998,end:512002})).text()!=='aaaa')throw Error('block store or range read');
      if((await it.getMany('values',['oldValue','newValue'])).map(v=>v[1]).join(',')!=='legacy,new')throw Error('mixed value read');
      const current=(await it.state()).meta;await it.apply(current.generation,{meta:current,removeBlobs:['newBlob'],removeValues:['newValue']});if((await it.counts()).blockData!==0||await it.get('blobs','newBlob')!==undefined)throw Error('block garbage collection');
      // Real structured-clone support for directory handles; OS permission
      // dialog behavior is separately covered by the injectable folder tests.
      const handle=await navigator.storage.getDirectory();await it.setMount(null,{id:'sample',directory:'sample',handle,prompted:false});if((await it.getMount()).handle.kind!=='directory')throw Error('persistent handle');
      if(!await it.claimMountPrompt('sample')||await it.claimMountPrompt('sample'))throw Error('duplicate prompt');await it.clearMountPrompt('sample');if(!await it.claimMountPrompt('sample'))throw Error('permission epoch reset');
      it.close();return true;
    }""")
    # Real Chromium IndexedDB + OPFS physical handles. The permission flag
    # here is injected deliberately to model a native permission loss without
    # automating an OS permission prompt.
    assert page.evaluate("""async()=>{
      const {openIndexTrans}=await import('./client/data/index-trans.mjs');
      const {createLocalStorageModel}=await import('./client/model/local-storage.mjs');
      const {createLocalFolder}=await import('./client/model/local-folder.mjs');
      const {createLocalBackup}=await import('./client/model/local-backup.mjs');
      const scope='physical-'+crypto.randomUUID(),id=crypto.randomUUID(),root=await navigator.storage.getDirectory(),name='ClusterCode-'+id,directory=await root.getDirectoryHandle(name,{create:true});
      const marker=await (await directory.getFileHandle('mount.json',{create:true})).createWritable();await marker.write(JSON.stringify({schemaVersion:1,id}));await marker.close();
      let permission='granted';
      const handle={kind:'directory',name:'test',queryPermission:async()=>permission,getDirectoryHandle:(...args)=>root.getDirectoryHandle(...args)};
      const folder=createLocalFolder({getMount:async()=>({id,directory:name,handle}),clearMountPrompt:async()=>{},claimMountPrompt:async()=>true});
      const model=await createLocalStorageModel(scope),tx=await openIndexTrans(scope),backup=createLocalBackup(tx,folder,{restoreDocument:(...args)=>model.documents.create(...args)});
      tx.setBlockSource({read:folder.readBlock,write:folder.writeBlock});
      try{
       await folder.check();
       await model.documents.create('cluster/local/documents/a','a'.repeat(600000));
       await model.documents.create('cluster/local/documents/b','b'.repeat(600000));
       const value=(await tx.get('values',await tx.get('objects','documents/a')))[1];
       const moved=await tx.evict(512000);if(moved.freed<512000)throw Error('eviction missing');
       if(await (await tx.readBlobRange(value,{start:10,end:20})).text()!=='aaaaaaaaaa')throw Error('readback failed');
       const full=await backup.create('FULL');if((await backup.verify(full.id)).integrity!=='PASS')throw Error('physical backup');
       const pools=[];for await(const [n] of directory.entries())pools.push(n);if(!pools.includes('blocks')||!pools.includes('backups'))throw Error('pools not independent');
       permission='denied';let rejected=false;try{await backup.verify(full.id);}catch(e){rejected=true;}if(!rejected)throw Error('permission bypass');
       permission='granted';if((await backup.verify(full.id)).integrity!=='PASS')throw Error('recovery failed');
       // Rebuild a lost catalog from actual independently stored OPFS manifests.
       const raw=await new Promise((ok,no)=>{const r=indexedDB.open('cluster-code.local.v1.'+encodeURIComponent(scope));r.onsuccess=()=>ok(r.result);r.onerror=()=>no(r.error);});
       await new Promise((ok,no)=>{const t=raw.transaction('backups','readwrite');t.objectStore('backups').delete(full.id);t.oncomplete=ok;t.onabort=()=>no(t.error);});
       const rebuilt=await backup.rebuildCatalog();if(rebuilt.valid!==1||rebuilt.failed.length||!(await tx.getBackup(full.id)))throw Error('catalog rebuild from OPFS failed');
       const {pieces}=await import('./client/data/block-tree.mjs'),{createLocalRecovery}=await import('./client/model/local-recovery.mjs');
       const bValue=await tx.get('values',await tx.get('objects','documents/b')),bTree=await tx.blobManifest(bValue[1]),head=[...pieces(bTree.root)][0].head;
       await new Promise((ok,no)=>{const t=raw.transaction('blockData','readwrite');t.objectStore('blockData').put(new Blob(['corrupt']),head.key);t.oncomplete=ok;t.onabort=()=>no(t.error);});raw.close();
       const recovery=createLocalRecovery(tx,folder,backup,model.documents),repaired=await recovery.auto('cluster/local/documents/b',{node:head.key});
       if(repaired.state!=='BLOCK_VERIFIED'||(await model.documents.readWindow('cluster/local/documents/b')).text!=='b'.repeat(128000))throw Error('physical exact recovery failed');
       const recovered='cluster/local/documents/recovered';await backup.extract(full.id,'cluster/local/documents/a',recovered);
       if((await model.documents.readWindow(recovered,undefined,{start:0})).text.length!==128000)throw Error('extract failed');
       return true;
      }finally{await backup.close();tx.close();await model.close();await root.removeEntry(name,{recursive:true});}
    }""")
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
      // Same-time cursor, split snapshot, legacy conversion and no history scan on normal checkpoints.
      const {revision}=await import('./client/data/version.mjs');
      const paging=await openIndexTrans(scope+'-paging'),initial=(await paging.state({metadataOnly:true})).meta;
      const tied=await Promise.all([1,2,3,4,5].map(i=>revision(null,[],{time:1234,nonce:'node-'+i})));
      await paging.apply(0,{meta:initial,versions:tied});
      const page1=await paging.versions({limit:2}),page2=await paging.versions({limit:2,before:{time:page1.at(-1).time,hash:page1.at(-1).hash}}),page3=await paging.versions({limit:2,before:{time:page2.at(-1).time,hash:page2.at(-1).hash}});
      if(new Set([...page1,...page2,...page3].map(n=>n.hash)).size!==5||page3.length!==1)throw Error('same-time paging lost rows');
      paging.close();
      const splitScope=scope+'-split';let historyReads=0;
      const split=await createLocalStorageModel(splitScope,{policy:()=>({...policy(),localSnapshotEvery:2}),openTrans:async id=>{const tx=await openIndexTrans(id);return {...tx,get:(name,key)=>{if(name==='versions')historyReads++;return tx.get(name,key);}}}});
      split.stage('a',{blob:new Blob(['same'])});await split.flush();
      const raw=await openIndexTrans(splitScope),full=await raw.state({metadataOnly:true,includeSnapshot:true});
      if(full.meta.full.refs||full.meta.full.files!==1||full.snapshot.refs.length!==1)throw Error('snapshot is not separated');
      // Simulate the previous persisted format, without changing DB schema/version.
      const oldDB=await new Promise((yes,no)=>{const r=indexedDB.open('cluster-code.local.v1.'+encodeURIComponent(splitScope));r.onsuccess=()=>yes(r.result);r.onerror=()=>no(r.error);});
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
      await cli.close();await lazy.close();return true;
    }""")
    assert result
    page.locator("#files").set_input_files({"name":"durable.txt","mimeType":"text/plain","buffer":b"durable attachment"})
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
    # Production history must reflect the committed deletion on the first
    # confirmation, including an unloaded (lazy) room and its attachment.
    page.locator('[data-act="fresh"]').click()
    page.locator("#files").set_input_files({"name":"second.txt","mimeType":"text/plain","buffer":b"second attachment"})
    page.locator("#draft").fill("second durable browser chat")
    page.locator('[data-act="submit"]').click()
    for _ in range(200):
        rooms=page.evaluate("""async()=>{const {createChatStorage}=await import('./client/model/chat-storage.mjs');const m=await createChatStorage('static-preview');try{return (await m.hydrateIndex()).agents.map(a=>({id:a.id,name:a.name}));}finally{await m.close();}}""")
        if len(rooms)==2:
            break
        page.wait_for_timeout(25)
    assert len(rooms)==2, rooms
    # Hydration loads only the first index room. Delete the other via history,
    # without first visiting its content, to test lazy enumeration.
    survivor,removed=rooms
    page.reload()
    expect(page.locator("#globalLoader")).not_to_be_visible()
    page.locator('[data-act="past"]').click()
    row=page.locator(f'[data-history-room="{removed["id"]}"]')
    expect(row).to_be_visible()
    row.press("Delete")
    page.locator('[data-act="historyBegin"]').click()
    page.locator('#historyCommit').click()
    page.locator('[data-act="historyDelete"]').click()
    expect(page.locator('#settingsDialog')).to_have_class(re.compile('modal-stage-history-list'))
    expect(page.locator(f'[data-history-room="{removed["id"]}"]')).to_have_count(0)
    expect(page.locator(f'[data-history-room="{survivor["id"]}"]')).to_have_count(1)
    refs=page.evaluate("""async id=>{const {openIndexTrans}=await import('./client/data/index-trans.mjs');const tx=await openIndexTrans('static-preview');try{const {refs}=await tx.state();return [...refs.keys()].filter(key=>key==='agents/'+id||key.startsWith('chat/'+id+'/'));}finally{tx.close();}}""",removed["id"])
    assert refs==[], refs
    page.reload()
    expect(page.locator("#globalLoader")).not_to_be_visible()
    page.locator('[data-act="past"]').click()
    expect(page.locator(f'[data-history-room="{removed["id"]}"]')).to_have_count(0)
    expect(page.locator(f'[data-history-room="{survivor["id"]}"]')).to_have_count(1)
    page.locator('[data-act="close"]').click()
    # Three navigation entries survive, but the standalone Code editor is gone.
    page.locator('[data-work="editor"]').click()
    expect(page.locator('#workSwitch button')).to_have_count(3)
    expect(page.locator('.local-editor')).to_have_count(0)
    page.locator('[data-work="chat"]').click()
    page.locator('#files').set_input_files({"name":"handoff.md","mimeType":"text/markdown","buffer":b"# Initial"})
    page.locator('#draft').fill("handoff room")
    page.locator('[data-act="submit"]').click()
    note=page.locator('.message-attachments .attachment-hit',has_text="handoff.md")
    expect(note).to_be_visible()
    # Wait for the same room to be visible in a second tab.
    page.wait_for_timeout(1200)
    note.click()
    page.locator('[data-file-action="view"]').click()
    expect(page.locator('#mdDocumentBody h1')).to_have_text('Initial',timeout=30000)
    expect(page.locator('#mdSource')).not_to_be_editable()
    expect(page.locator('#mdMembers')).to_have_count(0)
    expect(page.locator('.md-view-left button').nth(1)).to_have_attribute('id','mdBranches')
    page.locator('#mdBranches').click()
    expect(page.locator('#mdBranchDialog')).to_be_visible()
    expect(page.locator('#mdBranchList button')).to_have_count(1)
    expect(page.locator('#mdBranchList button')).to_have_attribute('aria-current','true')
    page.locator('#mdBranchSearch').fill('no match')
    expect(page.locator('#mdBranchList button')).to_have_count(0)
    page.keyboard.press('Escape')
    expect(page.locator('#mdBranchDialog')).not_to_be_visible()
    expect(page.locator('#mdDocumentBody h1')).to_have_text('Initial')
    page.locator('#mdMode').click()
    expect(page.locator('#mdSource')).to_be_editable()
    page.locator('#mdSource').fill("A durable dirty text")
    expect(page.locator('#mdSave')).to_be_enabled()
    second=context.new_page()
    second.goto(url)
    expect(second.locator('#globalLoader')).not_to_be_visible()
    second.locator('.message-attachments .attachment-hit',has_text="handoff.md").click()
    second.locator('[data-file-action="view"]').click()
    second.locator('#mdMode').click()
    expect(page.locator('#mdFreeze')).to_be_visible()
    expect(second.locator('#mdFreeze')).to_be_visible()
    expect(page.locator('#mdSource')).not_to_be_editable()
    expect(second.locator('#mdReject')).not_to_be_visible()
    page.locator('#mdReject').click()
    expect(page.locator('#mdFreeze')).not_to_be_visible()
    expect(second.locator('#mdFreeze')).not_to_be_visible()
    expect(page.locator('#mdSource')).to_be_editable()
    expect(second.locator('#mdSource')).not_to_be_editable()
    second.locator('#mdMode').click()
    second.locator('#mdMode').click()
    expect(second.locator('#mdSource')).to_be_editable(timeout=16000)
    expect(page.locator('#mdSource')).not_to_be_editable()
    second.locator('#mdSource').fill("B committed text")
    expect(second.locator('#mdSave')).to_be_enabled()
    second.locator('#mdSave').click()
    expect(second.locator('#mdSave')).not_to_be_enabled()
    second.locator('#mdBranches').click()
    expect(second.locator('#mdBranchList button')).to_have_count(2)
    second.locator('#mdBranchSearch').fill('SUB')
    expect(second.locator('#mdBranchList button')).to_have_count(1)
    second.locator('#mdBranchList button').click()
    expect(second.locator('#mdBranchDialog')).not_to_be_visible()
    expect(second.locator('#mdSource')).to_have_value("A durable dirty text")
    second.locator('#mdBranches').click()
    second.locator('#mdSub').click()
    expect(second.locator('#mdBranchDialog')).not_to_be_visible()
    expect(second.locator('#mdSource')).to_be_editable()
    second.locator('#mdBranches').click()
    expect(second.locator('#mdBranchList button')).to_have_count(3)
    expect(second.locator('#mdBranchList button[aria-current="true"]')).to_contain_text('SUB')
    second.locator('#mdBranchClose').click()
    second.locator('#mdClose').click()
    second.close()
    page.locator('#mdClose').click()
    # Actual >20 MB Markdown attachment, bounded windows in the existing viewer.
    with tempfile.TemporaryDirectory() as directory:
        large=Path(directory)/"large.md"
        with large.open("wb") as handle:
            handle.write(b"x"*127999)
            handle.write("🥝\r\n".encode())
            for _ in range(22):
                handle.write(b"z"*1000000)
            handle.write(b"END")
        n=large.stat().st_size
        page.locator("#files").set_input_files(str(large))
        page.locator('[data-act="submit"]').click()
        page.locator('.message-attachments .attachment-hit',has_text="large.md").click()
        page.locator('[data-file-action="view"]').click()
        expect(page.locator('#mdMode')).to_be_enabled(timeout=60000)
        page.locator('#mdMode').click()
        expect(page.locator('#mdSource')).to_be_editable(timeout=30000)
        assert page.locator('#mdSource').evaluate("el=>el.value.length")==127999
        page.locator('#mdPageNext').click()
        expect(page.locator('#mdSource')).to_have_value("🥝\n"+"z"*127994,timeout=10000)
        page.locator('#mdSource').evaluate("el=>{el.focus();el.setSelectionRange(0,2)}")
        page.keyboard.insert_text("🍋")
        expect(page.locator('#mdSave')).to_be_enabled()
        page.locator('#mdJump').fill(str(n-3))
        page.locator('#mdGo').click()
        expect(page.locator('#mdSource')).to_have_value("END")
        page.locator('#mdSource').fill("TAIL")
        expect(page.locator('#mdSave')).to_be_enabled()
        page.locator('#mdSave').click()
        expect(page.locator('#mdSave')).not_to_be_enabled()
        expect(page.locator('#mdMode')).to_be_enabled()
        page.locator('#mdClose').click()
        page.reload()
        expect(page.locator('#globalLoader')).not_to_be_visible()
        page.locator('.message-attachments .attachment-hit',has_text="large.md").click()
        page.locator('[data-file-action="view"]').click()
        page.locator('#mdMode').click()
        expect(page.locator('#mdSource')).to_be_editable()
        page.locator('#mdJump').fill(str(n-3))
        page.locator('#mdGo').click()
        expect(page.locator('#mdSource')).to_have_value("TAIL")
        page.locator('#mdJump').fill("127999")
        page.locator('#mdGo').click()
        expect(page.locator('#mdSource')).to_have_value("🍋\n"+"z"*127994)
        page.locator('#mdClose').click()
    # Real account-data UI with OPFS as a deterministic directory-picker stand-in.
    # Actual browser handles are persisted by IndexedDB across reloads.
    folder_context=browser.new_context(viewport={"width":320,"height":720})
    folder_page=folder_context.new_page()
    folder_page.add_init_script("""(() => {
      window.showDirectoryPicker=async()=> {
        const root=await navigator.storage.getDirectory();
        return root.getDirectoryHandle(window.testFolderName??'repository-a',{create:true});
      };
      Object.defineProperty(FileSystemDirectoryHandle.prototype,'queryPermission',{configurable:true,value:async()=> 'granted'});
      Object.defineProperty(FileSystemDirectoryHandle.prototype,'requestPermission',{configurable:true,value:async()=> 'granted'});
    })()""")
    folder_page.goto(url+"#account-data")
    expect(folder_page.locator("#globalLoader")).not_to_be_visible()
    assert "repository-a" in folder_page.evaluate("String(window.showDirectoryPicker)")
    folder_page.locator("#account-local-folder summary").click()
    mount=folder_page.locator("#account-folder-button")
    detach=folder_page.locator("#account-unmount-button")
    expect(mount).to_be_enabled()
    mount.click()
    expect(mount).to_be_enabled()
    folder_page.locator("#account-folder-toggle").click()
    expect(detach).to_be_visible()
    folder_page.locator("#account-folder-toggle").click()
    binding=folder_page.evaluate("""async()=>{const {openIndexTrans}=await import('./client/data/index-trans.mjs');const tx=await openIndexTrans('static-preview');try{return (await tx.getMount()).id;}finally{tx.close();}}""")
    # Re-select the same native parent; repository identity must not change.
    mount.click()
    expect(mount).to_be_enabled()
    assert folder_page.evaluate("""async id=>{const {openIndexTrans}=await import('./client/data/index-trans.mjs');const tx=await openIndexTrans('static-preview');try{return (await tx.getMount()).id===id;}finally{tx.close();}}""",binding)
    folder_page.evaluate("window.testFolderName='repository-b'")
    mount.click()
    expect(folder_page.locator("#account-folder-status")).to_contain_text("repository-b")
    geom=folder_page.locator("#account-local-folder").evaluate("el=>({width:el.clientWidth,scroll:el.scrollWidth,children:[...el.querySelectorAll('.row,.account-folder-text,.account-folder-actions')].map(c=>({width:c.clientWidth,scroll:c.scrollWidth}))})")
    assert geom["scroll"]<=geom["width"],geom
    folder_page.evaluate("""async()=>{const {openIndexTrans}=await import('./client/data/index-trans.mjs');const tx=await openIndexTrans('static-preview');try{
      const m=await tx.getMount();const app=await m.handle.getDirectoryHandle(m.directory);await app.removeEntry('mount.json');
      }finally{tx.close();}}""")
    folder_page.reload()
    expect(folder_page.locator("#globalLoader")).not_to_be_visible()
    folder_page.locator("#account-local-folder summary").click()
    expect(folder_page.locator("#account-folder-status")).to_contain_text("資料夾損壞")
    expect(detach).not_to_be_visible()
    expect(mount).to_be_enabled()
    assert folder_page.evaluate("""async()=>{const {openIndexTrans}=await import('./client/data/index-trans.mjs');const tx=await openIndexTrans('static-preview');try{return !(await tx.getMount());}finally{tx.close();}}""")
    # Reload resets the picker stand-in; deliberately reselect the damaged B directory.
    folder_page.evaluate("window.testFolderName='repository-b'")
    mount.click()
    expect(folder_page.locator("#account-catalog-result")).to_contain_text("MOUNT_IDENTITY_MISMATCH")
    folder_page.evaluate("window.testFolderName='repository-c'")
    mount.click()
    expect(mount).to_be_enabled()
    folder_page.locator("#account-folder-toggle").click()
    expect(detach).to_be_visible()
    detach.click()
    expect(detach).not_to_be_visible()
    # Neither explicit unbind nor automatic invalidation deletes the data in A.
    assert folder_page.evaluate("""async id=>{const root=await navigator.storage.getDirectory(),a=await root.getDirectoryHandle('repository-a'),app=await a.getDirectoryHandle('ClusterCode-'+id);return !!await app.getFileHandle('mount.json');}""",binding)
    # The new usage card shows actual metrics, persists the capacity input,
    # and keeps the details disclosure collapsed by default.
    folder_page.locator('[data-account-tab="usage"]').click()
    track=folder_page.locator(".account-storage-dual")
    expect(track).to_have_count(1)
    details=folder_page.locator("#account-usage-details")
    assert not details.evaluate("el=>el.open")
    expect(folder_page.locator("#account-cache-capacity")).not_to_be_visible()
    expect(track).to_have_attribute("role","img")
    details.locator("summary").click()
    expect(details.locator("dl")).to_be_visible()
    assert details.evaluate("el=>el.children[1].matches('[data-cache-form]')")
    folder_page.locator("#account-cache-capacity").fill("1000")
    folder_page.locator("[data-cache-save]").click()
    expect(folder_page.locator("#account-cache-capacity")).to_have_value("1000")
    expect(folder_page.locator("[data-cache-save]")).to_be_enabled()
    for i,(language,width,height) in enumerate((("zh-TW",320,720),("en",390,800),("fr",768,900),("ja",1280,720),("es",390,800),("hi",320,720))):
        folder_page.set_viewport_size({"width":width,"height":height})
        folder_page.evaluate("""([language,i])=>{localStorage.setItem('cluster-code.ui.lang',JSON.stringify(language));localStorage.setItem('cluster-code.ui.appearance4',JSON.stringify({color:i%2?'#f6f6f6':'#141414',star:i>=3}));}""",[language,i])
        folder_page.reload()
        expect(folder_page.locator("#globalLoader")).not_to_be_visible()
        folder_page.locator('[data-account-tab="usage"]').click()
        expect(track).to_have_count(1)
        expect(track).to_have_text("")
        expect(folder_page.locator(".account-storage-legend span")).to_have_count(2)
        expect(folder_page.locator("#account-cache-capacity")).not_to_be_visible()
        assert folder_page.locator(".account-local-card").evaluate("el=>el.scrollWidth<=el.clientWidth"),language
        details.locator("summary").click()
        expect(folder_page.locator("#account-cache-capacity")).to_have_value("1000")
        form=details.locator("[data-cache-form]").bounding_box()
        inputbox=folder_page.locator("#account-cache-capacity").bounding_box()
        savebox=folder_page.locator("[data-cache-save]").bounding_box()
        assert inputbox["x"]+inputbox["width"]<=savebox["x"]+1 and savebox["x"]+savebox["width"]<=form["x"]+form["width"]+1
    # Storage action panel: exactly two persistent controls, one-line primary
    # menu, two-click consent, real FULL/DIFF/relocation and hidden-page progress.
    folder_page.evaluate("localStorage.setItem('cluster-code.ui.lang',JSON.stringify('zh-TW'))")
    folder_page.reload()
    expect(folder_page.locator("#globalLoader")).not_to_be_visible()
    folder_page.locator('[data-account-tab="permission"]').click()
    folder_page.locator("#account-local-folder summary").click()
    mount.click()
    expect(folder_page.locator("#account-folder-status")).to_contain_text("已掛載")
    folder_page.evaluate("""async()=>{const {createLocalStorageModel}=await import('./client/model/local-storage.mjs');const m=await createLocalStorageModel('static-preview');try{await m.documents.create('cluster/local/documents/sync-ui.md','sync sample');}finally{await m.close();}}""")
    toggle=folder_page.locator("#account-folder-toggle")
    expect(toggle).to_be_enabled()
    assert folder_page.locator(".account-folder-line button:visible").count()==2
    toggle.click()
    strip=folder_page.locator(".account-folder-strip")
    expect(strip).to_have_attribute("aria-hidden","false")
    assert strip.evaluate("el=>{const b=[...el.querySelectorAll('button')].map(x=>x.getBoundingClientRect());return b.length===3&&b.every(x=>x.top===b[0].top&&x.right<=el.getBoundingClientRect().right+1)}")
    sync=strip.locator('[data-storage-op="sync"]')
    sync.click()
    expect(folder_page.locator("#account-folder-feedback")).to_contain_text("再次點擊")
    assert folder_page.evaluate("""async()=>{const {openIndexTrans}=await import('./client/data/index-trans.mjs');const tx=await openIndexTrans('static-preview');try{return (await tx.listBackups()).length===0;}finally{tx.close();}}""")
    sync.click()
    folder_page.locator('[data-account-tab="usage"]').click()
    folder_page.locator('[data-account-tab="permission"]').click()
    expect(folder_page.locator("#account-folder-feedback")).to_contain_text("完成",timeout=30000)
    toggle.click()
    move=strip.locator('[data-storage-op="move"]')
    move.click()
    expect(folder_page.locator("#account-folder-feedback")).to_contain_text("再次點擊")
    move.click()
    expect(folder_page.locator("#account-folder-feedback")).to_contain_text("轉移同步 · 完成",timeout=30000)
    assert folder_page.evaluate("""async()=>{const {createLocalStorageModel}=await import('./client/model/local-storage.mjs');const m=await createLocalStorageModel('static-preview');try{const cache=await m.cache.status();const backups=await m.backup.list();return cache.evictedBytes>0&&backups.some(b=>b.kind==='FULL'&&b.status==='VALID')&&(await m.documents.readWindow('cluster/local/documents/sync-ui.md')).text==='sync sample';}finally{await m.close();}}""")
    toggle.click()
    strip.locator('[data-storage-op="verify"]').click()
    expect(folder_page.locator("#account-folder-feedback")).to_contain_text("既有備份驗證完成",timeout=30000)
    # Exercise the actual CLI entry point with persistent IndexedDB and physical
    # OPFS handles. A confirmed eviction must finish before the model closes.
    assert folder_page.evaluate("""async()=>{
      const {openIndexTrans}=await import('./client/data/index-trans.mjs');
      const {createVersionCLI}=await import('./client/model/version-cli.mjs');
      const {createLocalFolder}=await import('./client/model/local-folder.mjs');
      const scope='cli-lifetime-'+crypto.randomUUID(),id=crypto.randomUUID(),binding=crypto.randomUUID();
      const root=await navigator.storage.getDirectory(),name='ClusterCode-'+id;
      const dir=await root.getDirectoryHandle(name,{create:true});
      const marker=await (await dir.getFileHandle('mount.json',{create:true})).createWritable();
      await marker.write(JSON.stringify({schemaVersion:1,id,owner:scope}));await marker.close();
      const tx=await openIndexTrans(scope),folder=createLocalFolder(tx);
      try{
        await tx.setMount(null,{id,binding,owner:scope,directory:name,handle:root});
        const cli=createVersionCLI(()=>scope);
        const {meta}=await tx.state();await tx.apply(meta.generation,{meta,blobs:[['example',new Blob(['persist me'],{type:'text/plain'})]]});
        await new Promise(resolve=>setTimeout(resolve,20));
        const preview=await cli('storage local cache clean 0day');if(!preview.preview||preview.bytes!==10)throw Error('unexpected cache preview');
        const result=await cli('storage local cache clean 0day -Confirm');if(result.status!=='complete'||result.freed!==10)throw Error('cache relocation failed');
        if((await cli('storage local cache status')).evictedBytes!==10)throw Error('cache ledger not durable');
        tx.setBlockSource({read:folder.readBlock,write:folder.writeBlock});
        if(await (await tx.readBlobRange('example',{start:0,end:10})).text()!=='persist me')throw Error('evicted bytes did not survive');
        const nextId=crypto.randomUUID(),nextName='ClusterCode-'+nextId,nextDir=await root.getDirectoryHandle(nextName,{create:true});
        const nextMarker=await (await nextDir.getFileHandle('mount.json',{create:true})).createWritable();
        await nextMarker.write(JSON.stringify({schemaVersion:1,id:nextId,owner:scope}));await nextMarker.close();
        await tx.setMount(id,{id:nextId,binding:crypto.randomUUID(),owner:scope,directory:nextName,handle:root},{binding});
        if(await (await tx.readBlobRange('example',{start:0,end:10})).text()!=='persist me')throw Error('same authorized parent old repository read failed');

        if((await cli('storage local cache capacity 1B')).capacity!==1|| (await cli('storage local cache capacity auto')).capacity!==null)throw Error('capacity did not persist');
        return true;
      }finally{folder.close();tx.close();}
    }""")
    # Fresh write destination after a transfer: previous authorized parent is
    # still a readable source. Transfer to the new folder updates actual LRF
    # references, not just the backup catalog.
    assert folder_page.evaluate("""async()=>{
      const {createLocalStorageModel}=await import('./client/model/local-storage.mjs');
      const {openIndexTrans}=await import('./client/data/index-trans.mjs');
      const scope='rebind-fresh-'+crypto.randomUUID(),root=await navigator.storage.getDirectory(),a=await root.getDirectoryHandle(scope+'-a',{create:true}),b=await root.getDirectoryHandle(scope+'-b',{create:true});
      let selected=a;window.showDirectoryPicker=async()=>selected;
      const m=await createLocalStorageModel(scope),tx=await openIndexTrans(scope);
      try{
       const path='cluster/local/documents/old.md',old=await m.folder.mount();
       await m.documents.create(path,'source survives relocation');
       await m.storageSync.run('move',{confirm:true});
       selected=b;const next=await m.folder.mount();
       if(next.mountId===old.mountId||next.status!=='mounted'||m.storageSync.status().status!=='idle')throw Error('new target not mounted independently');
       if((await m.documents.readWindow(path)).text!=='source survives relocation')throw Error('old authorized source unreachable');
       const result=await m.storageSync.run('move',{confirm:true});
       if(!result.rebound.moved||(await tx.mountRefs(old.mountId)).blocks.length)throw Error('external block location not transferred');
       await root.removeEntry(scope+'-a',{recursive:true});
       if((await m.documents.readWindow(path)).text!=='source survives relocation')throw Error('old source still required after verified transfer');
       await m.documents.create('cluster/local/documents/new.md','new data');
       if((await m.storageSync.run('sync',{confirm:true})).backup.status!=='VALID')throw Error('new data backup failed');
       return true;
      }finally{await m.close();tx.close();await root.removeEntry(scope+'-b',{recursive:true});}
    }""")
    folder_context.close()
    # F01 real Chromium E2E: disjoint rooms coexist on MAIN; same-room conflict saves side branch and raises ROOM_CONFLICT.
    assert page.evaluate("""async()=>{
      const {createLocalStorageModel}=await import('./client/model/local-storage.mjs');
      const scope='f01-e2e-'+crypto.randomUUID();
      const tabA=await createLocalStorageModel(scope);
      const tabB=await createLocalStorageModel(scope);
      try{
        tabA.stage('chat/r1/messages/m1',{id:'m1',text:'a1',persistOrder:0});
        await tabA.flush();
        tabB.stage('chat/r2/messages/m2',{id:'m2',text:'b2',persistOrder:0});
        await tabB.flush();
        const branches=await tabA.branch('list');
        if(Object.values(branches).filter(b=>b.state==='MAIN').length!==1)throw Error('disjoint rooms must keep single MAIN');
        const all=new Map(await tabA.readAll());
        if(!all.has('chat/r1/messages/m1')||!all.has('chat/r2/messages/m2'))throw Error('disjoint rooms missing message');

        const tabC=await createLocalStorageModel(scope);
        const tabD=await createLocalStorageModel(scope);
        try{
          tabC.stage('chat/r1/messages/m3',{id:'m3',text:'c3',persistOrder:1});
          await tabC.flush();
          tabD.stage('chat/r1/messages/m4',{id:'m4',text:'d4',persistOrder:1});
          let conflictErr=null;
          try{await tabD.flush();}catch(e){conflictErr=e;}
          if(!conflictErr||conflictErr.code!=='ROOM_CONFLICT'||!conflictErr.branch?.startsWith('conflict-'))throw Error('expected ROOM_CONFLICT side branch');
          const after=await tabC.branch('list');
          if(!after[conflictErr.branch]||after[conflictErr.branch].state!=='ACTIVE')throw Error('conflict side branch not ACTIVE');
          const mainMsgs=new Map(await tabC.readAll());
          if(!mainMsgs.has('chat/r1/messages/m3')||mainMsgs.has('chat/r1/messages/m4'))throw Error('MAIN overwritten by conflict');
          return true;
        }finally{await tabC.close();await tabD.close();}
      }finally{await tabA.close();await tabB.close();}
    }""")
    # F04 real Chromium E2E: real IDB + non-extractable WebCrypto HMAC-SHA256 offline unlock, spoof rejection, logout wipe.
    assert page.evaluate("""async()=>{
      const {createAuthClient,identityRecordKey}=await import('./ui/auth-client.mjs');
      const dbName='cluster-code.offline-auth.v1';
      await new Promise(ok=>{const r=indexedDB.deleteDatabase(dbName);r.onsuccess=ok;r.onerror=ok;r.onblocked=ok;});
      localStorage.setItem(identityRecordKey,JSON.stringify({id:'forged-user',type:'user'}));
      const spoof=createAuthClient({enabled:true,fetcher:async()=>{throw new TypeError('offline');},events:null});
      if(await spoof.hasOfflineSnapshot())throw Error('spoofed localStorage must not unlock offline');
      let rejected=false;try{await spoof.unlockOffline();}catch(e){rejected=e.code==='OFFLINE_UNAVAILABLE';}
      if(!rejected)throw Error('expected OFFLINE_UNAVAILABLE for spoofed localStorage');

      let mode='online';
      const fetcher=async path=>{
        if(mode==='offline')throw new TypeError('offline');
        if(path==='/api/auth/session')return Response.json({identity:{id:'real-user',type:'user',name:'Real'}});
        if(path==='/api/auth/logout')return Response.json({identity:{id:'visitor-after',type:'visitor'}});
        return Response.json({identity:{id:'visitor-after',type:'visitor'}});
      };
      const online=createAuthClient({enabled:true,fetcher,events:null});
      await online.ensure();
      if(!(await online.hasOfflineSnapshot()))throw Error('verified online session must persist signed snapshot');
      mode='offline';
      const off=createAuthClient({enabled:true,fetcher,events:null});
      await off.ensure();
      const unlocked=await off.unlockOffline();
      if(unlocked.id!=='real-user'||off.state().phase!=='offline-unlocked'||!off.state().offline)throw Error('offline unlock failed');
      mode='online';
      await online.logout();
      if(await online.hasOfflineSnapshot())throw Error('logout must clear offline snapshot');
      return true;
    }""")
    # Disaster recovery through the real UI. Delete IDB only: OPFS stands in
    # for a user-owned external Fold, which survives browser website reset.
    disaster_context=browser.new_context(viewport={"width":390,"height":800})
    disaster=disaster_context.new_page()
    disaster.add_init_script("""(() => {
      window.showDirectoryPicker=async()=>{const root=await navigator.storage.getDirectory();return root.getDirectoryHandle('disaster-fold',{create:true});};
      Object.defineProperty(FileSystemDirectoryHandle.prototype,'queryPermission',{configurable:true,value:async()=> 'granted'});
      Object.defineProperty(FileSystemDirectoryHandle.prototype,'requestPermission',{configurable:true,value:async()=> 'granted'});
    })()""")
    disaster.goto(url+"#account-data")
    expect(disaster.locator("#globalLoader")).not_to_be_visible()
    disaster.locator("#account-local-folder summary").click()
    disaster.locator("#account-folder-button").click()
    expect(disaster.locator("#account-folder-status")).to_contain_text("已掛載")
    disaster.locator('[data-account-action="back"]').click()
    disaster.locator("#files").set_input_files({"name":"test.txt","mimeType":"text/plain","buffer":b"deferred attachment data"*100000})
    disaster.locator("#draft").fill("test-disaster-restore")
    disaster.locator('[data-act="submit"]').click()
    expect(disaster.locator("#messageList")).to_contain_text("test-disaster-restore")
    for _ in range(100):
        ready=disaster.evaluate("""async()=>{const {createChatStorage}=await import('./client/model/chat-storage.mjs');const model=await createChatStorage('static-preview');try{return (await model.hydrateIndex()).agents.length>0;}finally{await model.close();}}""")
        if ready: break
        disaster.wait_for_timeout(40)
    assert ready
    disaster.evaluate("location.hash='account-data'")
    expect(disaster.locator("#account-local-folder summary")).to_be_visible()
    if not disaster.locator("#account-local-folder").evaluate("e=>e.open"):
        disaster.locator("#account-local-folder summary").click()
    disaster.locator("#account-folder-toggle").click()
    disaster.locator('[data-storage-op="verify"]').click()
    expect(disaster.locator("#account-folder-feedback")).to_contain_text("未建立備份")
    disaster.locator("#account-folder-toggle").click()
    disaster.locator('[data-storage-op="sync"]').click()
    disaster.locator('[data-storage-op="sync"]').click()
    expect(disaster.locator("#account-folder-feedback")).to_contain_text("完成",timeout=30000)
    original=disaster.evaluate("""async()=>{const root=await navigator.storage.getDirectory(),parent=await root.getDirectoryHandle('disaster-fold'),names=[];for await(const child of parent.values())names.push(child.name);return names;}""")
    assert len(original)==1,original
    disaster.goto(url+"diagnosis/")
    disaster.evaluate("""()=>new Promise((ok,no)=>{const q=indexedDB.deleteDatabase('cluster-code.local.v1.static-preview');q.onsuccess=ok;q.onerror=()=>no(q.error);q.onblocked=()=>no(Error('IDB deletion blocked'));})""")
    disaster.goto(url+"#account-data")
    expect(disaster.locator("#globalLoader")).not_to_be_visible()
    disaster.locator("#account-local-folder summary").click()
    disaster.locator("#account-folder-button").click()
    expect(disaster.locator("#account-catalog-result")).to_contain_text("恢復完成",timeout=30000)
    assert disaster.evaluate("""async original=>{const root=await navigator.storage.getDirectory(),parent=await root.getDirectoryHandle('disaster-fold'),names=[];for await(const child of parent.values())names.push(child.name);return JSON.stringify(names)===JSON.stringify(original);}""",original)
    disaster.locator('[data-account-action="back"]').click()
    expect(disaster.locator("#messageList")).to_contain_text("test-disaster-restore")
    assert disaster.evaluate("""async()=>{const {openIndexTrans}=await import('./client/data/index-trans.mjs'),tx=await openIndexTrans('static-preview');try{const rows=(await tx.entries('blockMeta')).map(x=>x[1]).filter(r=>r.location?.pool==='backup');if(!rows.length)throw Error('no deferred payloads');for(const row of rows)if((await tx.rawBlock(row.key)).data!==undefined)throw Error('eager payload import');return true;}finally{tx.close();}}""")
    # The existing attachment viewer/load entry retrieves bytes only on demand.
    assert disaster.evaluate("""async()=>{const {createChatStorage}=await import('./client/model/chat-storage.mjs'),m=await createChatStorage('static-preview');try{await m.folder.check();const h=await m.hydrate();const msg=[...h.messages.values()].flat().find(x=>x.text==='test-disaster-restore');return msg.files[0].file.size===2400000&&(await msg.files[0].file.text()).startsWith('deferred attachment data');}finally{await m.close();}}""")
    disaster_context.close()
    # F10 real Chromium E2E: concurrent progress jobs keep #workspaceProgress visible until all finish.
    assert page.evaluate("""async()=>{
      const {createInlineProgress}=await import('./ui/progress.mjs');
      const host=document.getElementById('workspaceProgress');
      const mgr=createInlineProgress(host,{delayMs:20});
      const jobA=mgr.start('Job A',100);
      const jobB=mgr.start('Job B',50);
      await new Promise(r=>setTimeout(r,60));
      if(host.hidden||mgr.activeCount()!==2)throw Error('concurrent progress should be visible with 2 active jobs');
      jobB.finish();
      if(host.hidden||mgr.activeCount()!==1)throw Error('finishing job B must keep job A visible');
      jobA.finish();
      if(!host.hidden||mgr.activeCount()!==0)throw Error('progress should hide when all jobs finish');
      return true;
    }""")
    page.goto(url+"diagnosis/")
    result=page.evaluate("""async()=>{const {createVersionCLI}=await import('../client/model/version-cli.mjs');return createVersionCLI(()=> 'static-preview')('version list')}""")
    assert "TIME" in result and "HASH" in result and "FILES" in result
    browser.close()
server.shutdown()
print("Local storage browser regression passed.")
