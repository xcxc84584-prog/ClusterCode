"""Optional Chromium regression for the standalone UI; no Cluster server needed."""
from http.server import ThreadingHTTPServer
from threading import Thread
from pathlib import Path
import os
import re

from playwright.sync_api import expect, sync_playwright

from serve import Handler, ROUTE


def settle_dialog(page):
    page.locator("#settingsDialog").evaluate("el=>Promise.all(el.getAnimations().map(a=>a.finished.catch(()=>{})))")


def assert_edge_slide(dialog,direction,width,height,reduced=False):
    # Sample the actual CSS animation, not only its name or the settled layout.
    motion=dialog.evaluate("""el=>{
      const a=el.getAnimations().find(a=>a.animationName==='modal-edge-in');
      const box=()=>{const r=el.getBoundingClientRect();return [r.x,r.y,r.width,r.height]};
      if(!a)return {end:box()};
      a.pause();a.currentTime=0;const start=box();
      const duration=a.effect.getTiming().duration;
      a.currentTime=duration/3;const middle=box();
      a.finish();const end=box();
      return {start,middle,end,duration};
    }""")
    if reduced:
        assert 'start' not in motion,motion
    else:
        assert motion['duration']==180,motion
        axes=(0,1) if direction=='diagonal' else (0,) if direction=='right' else (1,)
        for axis in axes:
            assert motion['start'][axis]>=(width if axis==0 else height)-1,motion
            assert motion['start'][axis]>motion['middle'][axis]>motion['end'][axis],motion
    x,y,w,h=motion['end']
    assert x>=-1 and y>=-1 and x+w<=width+1 and y+h<=height+1,motion


def load_fixture(page):
    fixture = Path(__file__).with_name("tests") / "fixture.mjs"
    page.route("**/ui/fixture.mjs", lambda route: route.fulfill(
        content_type="text/javascript", body=fixture.read_text()))
    page.route("**/ui/main.mjs", lambda route: route.fulfill(
        content_type="text/javascript",
        body="import {mountApp} from './app.mjs'; import {mountFixture} from './fixture.mjs'; mountFixture(mountApp);"))
    page.goto(f"http://127.0.0.1:{server.server_port}{ROUTE}")


def verify_sidebar_motion(browser):
    for width,height,reduced in ((390,844,False),(768,1024,False),(1280,720,False),(320,568,True)):
        context=browser.new_context(viewport={"width":width,"height":height},reduced_motion="reduce" if reduced else "no-preference")
        page=context.new_page()
        load_fixture(page)
        sidebar=page.locator("#sidebar")
        toggle=page.locator("#sideToggle")
        expect(toggle).to_be_visible()
        if width>=900:
            toggle.click()
        expect(toggle).to_have_attribute("aria-expanded","false")
        # Wait for the previous close to settle by observing the actual CSS transition.
        sidebar.evaluate("el=>Promise.all(el.getAnimations().map(a=>a.finished.catch(()=>{})))")
        before=sidebar.evaluate("el=>({right:el.getBoundingClientRect().right,inert:el.inert})")
        assert before["right"]<=1 and before["inert"]
        result=page.evaluate("""async ({reduced})=>{
          const el=document.querySelector('#sidebar'),workspace=document.querySelector('#workspace');
          const x=()=>el.getBoundingClientRect().left, w=el.getBoundingClientRect().width;
          const toggle=document.querySelector('#sideToggle'), initial=x();
          toggle.click();getComputedStyle(el).visibility;
          await new Promise(requestAnimationFrame);
          const animation=el.getAnimations().find(a=>a.transitionProperty===(innerWidth<900?'transform':'margin-left'));
          if (animation) {animation.pause();animation.currentTime=55;}
          const middle=x(), opacity=getComputedStyle(el).opacity, workMiddle=workspace.getBoundingClientRect().left;
          if (animation) {animation.play();await animation.finished;}
          const end=x(), workEnd=workspace.getBoundingClientRect().left;
          toggle.click();getComputedStyle(el).visibility;
          await new Promise(requestAnimationFrame);
          const closing=el.getAnimations().find(a=>a.transitionProperty===(innerWidth<900?'transform':'margin-left'));
          if (closing) {closing.pause();closing.currentTime=55;}
          const closeMiddle=x(), inert=el.inert;
          if(closing){closing.play();await closing.finished;}
          return {initial,middle,end,opacity,workMiddle,workEnd,closeMiddle,inert,w,
                  opened:!!animation,closed:!!closing,final:el.getBoundingClientRect().right};
        }""",{"reduced":reduced})
        assert result["initial"]<=-result["w"]+1 and abs(result["end"])<1 and result["final"]<=1,result
        assert result["inert"] and result["opacity"]=="1",result
        if reduced:
            assert not result["opened"] and not result["closed"],result
        else:
            assert result["opened"] and result["closed"],result
            assert -result["w"]+1<result["middle"]<-1 and -result["w"]+1<result["closeMiddle"]<-1,result
            if width>=900:
                assert 0<result["workMiddle"]<result["workEnd"] and abs(result["workEnd"]-result["w"])<1,result
            else:
                assert abs(result["workMiddle"])<1 and abs(result["workEnd"])<1,result
        context.close()
    print("Sidebar slides from/to edge, supports desktop reflow, mobile overlay and reduced motion")


def verify_sidebar_load(browser, width, height):
    context = browser.new_context(viewport={"width":width,"height":height}, reduced_motion="reduce")
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.route("**/ui/main.mjs", lambda route: route.fulfill(
        content_type="text/javascript",
        body=r"""import {mountApp} from './app.mjs';
        const agents = Array.from({length:10000}, (_, i) => ({
            id:'stress'+i, name:'Agent '+i, parent:null,
            workMode:true, status:i<1000?'running':'waiting'
        }));
        const app = mountApp({agents});
        document.addEventListener('test-state', event => {
          for (const [id, status] of event.detail) app.applyExecutionState(id, {status});
        });"""))
    page.goto(f"http://127.0.0.1:{server.server_port}{ROUTE}")
    if width < 900:
        page.locator("#sideToggle").click()
    page.locator("#sheetHead").click()
    tree = page.locator("#agentTree")
    pending = page.locator(".pending")
    assert tree.locator("[data-agent]").count() < 150
    assert pending.locator("[data-agent]").count() < 150
    for scroller, other, last in ((pending, tree, "stress9999"), (tree, pending, "stress999")):
        previous = other.evaluate("el=>el.scrollTop")
        scroller.evaluate("el=>el.scrollTop=el.scrollHeight")
        scroller.locator(f'[data-agent="{last}"]').wait_for()
        assert scroller.evaluate("el=>el.scrollTop > 0")
        assert other.evaluate("el=>el.scrollTop") == previous
    assert page.locator(".messages").evaluate("el=>el.scrollTop") == 0
    assert page.evaluate("document.scrollingElement.scrollTop") == 0
    page.locator("#sheetHead").click()
    assert tree.locator("[data-agent]").count() == 0
    page.locator("#sheetHead").click()
    tree.locator('[data-agent="stress999"]').wait_for()
    assert pending.locator('[data-agent="stress9999"]').is_visible()
    if width == 1280:
        result = page.evaluate("""async () => {
          const samples = [], long = [];
          const observer = new PerformanceObserver(list => long.push(...list.getEntries()));
          observer.observe({type:'longtask'});
          const dispatch = detail => document.dispatchEvent(new CustomEvent('test-state', {detail}));
          await new Promise(resolve => {
            let i = 0;
            const timer = setInterval(() => {
              const start = performance.now();
              dispatch([['stress'+i, 'waiting']]);
              requestAnimationFrame(() => samples.push(performance.now()-start));
              if (++i === 100) { clearInterval(timer); requestAnimationFrame(resolve); }
            }, 10);
          });
          const start = performance.now();
          dispatch(Array.from({length:500}, (_, i) => ['stress'+i,'running']));
          await new Promise(requestAnimationFrame);
          observer.disconnect();
          samples.sort((a,b) => a-b);
          return {p50: samples[49], p95:samples[94], burstMs:performance.now()-start, longTasks:long.length,
                  counts:Array.from(document.querySelectorAll('#sideBody .count'), el => el.textContent)};
        }""")
        assert result.pop("counts") == ["9000", "1000/10000"], result
        print(f"10,000 Agent state latency (ms) at 100 events/s with a 500-event burst: {result}")
    assert not errors, errors
    print(f"{width}x{height}: independent scroll and bounded Agent DOM passed for 10,000 agents")
    context.close()


def verify_chat_history_load(browser):
    context = browser.new_context(viewport={"width":1280, "height":720}, reduced_motion="reduce")
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.route("**/ui/main.mjs", lambda route: route.fulfill(
        content_type="text/javascript",
        body=r"""import {mountApp} from './app.mjs';
        const agents = Array.from({length:10000}, (_, i) => ({
            id:'room'+(i+1), name:'Conversation '+i, parent:null, status:'idle',
            manualName:true, order:i
        }));
        const items = Array.from({length:100000}, (_, i) => ({
            role:'user', text:'Message '+i + (i%11===0 ? '\nLong message.'.repeat(24) : '')
        }));
        mountApp({agents, messages:new Map([['room1', items]]), initialRoom:'room1'});"""))
    page.goto(f"http://127.0.0.1:{server.server_port}{ROUTE}")
    page.locator('#draft').wait_for(timeout=5000)
    assert not errors, errors
    entries = page.locator(".message-entry")
    page.locator('[data-message-id="100000"]').wait_for()
    assert entries.count() < 100
    viewport = page.locator(".messages")
    viewport.evaluate("el=>el.scrollTop=0")
    page.locator('[data-message-id="1"]').wait_for()
    assert entries.count() < 100
    page.locator("#draft").fill("Keep draft on resize")
    page.set_viewport_size({"width":600,"height":820})
    assert page.locator("#draft").input_value() == "Keep draft on resize"
    page.locator('[data-act="past"]').click()
    rows = page.locator("#results .history-row")
    assert 0 < rows.count() < 150
    page.locator("#filter").fill("Conversation 8248")
    assert rows.count() == 1
    rows.first.click(button="right")
    page.locator('[data-act="historyBegin"]').click()
    page.locator("#filter").fill("")
    page.locator("#historyAll").click()
    assert "10000" in page.locator("#historyCount").inner_text()
    assert rows.count() < 150
    assert not errors, errors
    print("1280x720: 100,000 variable-height messages and 10,000 history rows passed DOM and selection checks")
    context.close()


def verify_attachment_load(browser):
    context = browser.new_context(viewport={"width":1280,"height":720}, reduced_motion="reduce")
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.route("**/ui/main.mjs", lambda route: route.fulfill(
        content_type="text/javascript",
        body=r"""import {mountApp} from './app.mjs';
        const active = new Set();
        const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
        URL.createObjectURL = file => {
          const url = create(file); active.add(url);
          document.body.dataset.liveUrls = active.size;
          return url;
        };
        URL.revokeObjectURL = url => {
          active.delete(url); document.body.dataset.liveUrls = active.size; revoke(url);
        };
        const file = new Blob(['<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"/>'], {type:'image/svg+xml'});
        const files = Array.from({length:10000}, (_, i) => ({name:'picture-'+i+'.svg', file}));
        const agents = [{id:'images',name:'Image test',status:'idle'}];
        mountApp({agents, initialRoom:'images', messages:new Map([['images',files.map(item => ({role:'user',text:'Image',files:[item]}))]])});"""))
    page.goto(f"http://127.0.0.1:{server.server_port}{ROUTE}")
    page.locator('[data-act="tools"]').click()
    page.locator('[data-act="chatMenu"]').click()
    page.locator('[data-act="chatView:images"]').click()
    page.locator("#gallery img[src]").first.wait_for(timeout=5000)
    assert page.locator("#gallery button").count() < 300
    assert 0 < int(page.locator("body").get_attribute("data-live-urls")) <= 48
    page.locator("#librarySearch").fill("picture-9876.svg")
    assert page.locator("#gallery button").count() == 1
    page.locator("#gallery button").click()
    with page.expect_download() as download:
        page.locator('[data-file-action="download"]').click()
    page.keyboard.press("Escape")
    assert download.value.suggested_filename == "picture-9876.svg"
    page.locator('[data-act="chatBack"]').click()
    expect(page.locator("body")).to_have_attribute("data-live-urls", "0")
    assert not errors, errors
    print("10,000 image metadata entries: bounded DOM and URLs, stable filename and URL release passed")
    context.close()


def verify_responsive(browser):
    context = browser.new_context(viewport={"width":1280,"height":720}, reduced_motion="reduce", has_touch=True)
    page = context.new_page()
    page.goto(f"http://127.0.0.1:{server.server_port}{ROUTE}")
    page.locator("#draft").fill("Draft survives rotation and resizing")
    sizes = [(320,568),(390,844),(844,390),(600,960),(768,1024),(1024,768),(1280,720),(1920,1080),(2560,1440)]
    for width, height in sizes:
        page.set_viewport_size({"width":width,"height":height})
        assert page.locator("#draft").input_value() == "Draft survives rotation and resizing"
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        for control in ("#settings", "#draft", '[data-act="tools"]', '[data-act="submit"]'):
            box = page.locator(control).bounding_box()
            assert box["x"] >= -1 and box["x"] + box["width"] <= width + 1, (width, control, box)
            assert box["y"] >= -1 and box["y"] + box["height"] <= height + 1, (height, control, box)
    page.set_viewport_size({"width":320,"height":568})
    for language in range(6):
        page.locator("#settings").click()
        assert page.locator('#settingsDialog [data-act="diagnosisOpen"]').count() == 0
        page.locator('[data-act="language"]').click()
        page.locator(f'[data-act="lang:{language}"]').click()
        assert page.locator("#draft").input_value() == "Draft survives rotation and resizing"
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    screenshot_dir = os.environ.get("CLUSTER_TEST_SCREENSHOTS")
    if screenshot_dir:
        page.screenshot(path=str(Path(screenshot_dir)/"cluster-320.png"))
        page.set_viewport_size({"width":1280,"height":720})
        page.screenshot(path=str(Path(screenshot_dir)/"cluster-1280.png"))
    print("Responsive sweep: nine viewport sizes and six languages passed draft and overflow checks")
    context.close()


def verify_production(browser):
    context = browser.new_context()
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    page.clock.install()
    page.goto(f"http://127.0.0.1:{server.server_port}{ROUTE}")
    page.locator("#draft").wait_for()
    assert page.locator("#sideBody [data-agent]").count() == 0
    assert page.locator("#sideBody .count").all_inner_texts() == ["0", "0/0"]
    page.locator('[data-act="past"]').click()
    assert page.locator("#results [data-history-room]").count() == 0
    page.keyboard.press("Escape")
    page.locator("[data-binding]").click()
    page.locator("#bindList").click()
    assert page.locator(".bindingrow").count() == 0
    page.locator("#bindNew").click()
    assert page.locator("#bindValue").count() == 0
    page.keyboard.press("Escape")
    page.locator("#draft").fill("Local message")
    page.locator('[data-act="submit"]').click()
    page.clock.fast_forward(16000)
    assert page.locator(".message-entry.user").count() == 1
    assert page.locator(".message-entry.assistant, .composer.busy").count() == 0
    expect(page.locator(".execution-status, #chatStatus")).to_have_count(0)
    for work in ("editor", "module", "chat"):
        page.locator(f'[data-work="{work}"]').click()
    assert page.locator(".message-entry.user").count() == 1
    assert not errors, errors
    context.close()
    print("Production entry: empty startup, empty bindings and local-only send passed")


def verify(browser, width, height, dpr):
    context = browser.new_context(viewport={"width": width, "height": height},
                                  device_scale_factor=dpr, reduced_motion="reduce", has_touch=width < 900)
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    load_fixture(page)
    page.locator(".composer").wait_for()
    footer = page.locator(".composerwrap")
    messages = page.locator(".messages")
    draft = page.locator("#draft")
    initial = footer.bounding_box()["height"]
    send = page.locator('[data-act="submit"]')
    plus = page.locator('[data-act="tools"]')
    assert send.is_disabled()
    assert page.locator('.tasktop').count()==0
    assert page.locator('.ai-message-head .icon svg').first.is_visible()
    assert page.locator('.ai-message-head .icon svg path').first.get_attribute('d').startswith('M11 2')
    assert page.locator('.ai-message-head .icon').first.evaluate("el => getComputedStyle(el).backgroundColor === 'rgba(0, 0, 0, 0)' && getComputedStyle(el).borderTopWidth === '0px'")
    assert abs(send.bounding_box()["width"] - plus.bounding_box()["width"]) <= 1
    assert initial <= 78, (width, initial)
    message_height = messages.bounding_box()["height"]
    page.locator('[data-act="tools"]').click()
    tools = page.locator("#tools")
    assert tools.is_visible()
    assert tools.locator("button").count() == 4
    assert tools.locator('[data-act="reference"]').count()==0
    expanded_height = footer.bounding_box()["height"]
    assert 36 <= expanded_height - initial <= 44
    assert abs(messages.bounding_box()["height"] - message_height + expanded_height - initial) <= 1
    box = tools.bounding_box()
    composer_box = page.locator(".composer").bounding_box()
    assert box["x"] >= 0 and box["x"] + box["width"] <= width + 1
    assert abs(box["x"] - composer_box["x"]) <= 1
    assert abs(box["width"] - composer_box["width"]) <= 1
    assert 4 <= box["y"] - composer_box["y"] - composer_box["height"] <= 5
    assert tools.locator("button").first.evaluate("el => getComputedStyle(el).flexDirection") == "column"
    mode=page.locator('[data-act="workMode"]')
    assert mode.get_attribute('aria-pressed')=='true'
    # Cascading mode transitions have their own fresh-session suite below.
    # The five-entry Chat submenu retains the same row geometry.
    page.locator('[data-act="chatMenu"]').click()
    assert tools.locator("button").count()==5
    assert page.locator('[data-act="chatView:chat"]').get_attribute('aria-pressed')=='true'
    page.locator('[data-act="chatView:favorites"]').click()
    assert page.locator('.composer').is_hidden()
    page.locator('[data-act="chatBack"]').click()
    assert page.locator('.composer').is_visible()
    page.locator('[data-act="enter"]').click()
    assert page.locator('[data-act="enter"]').get_attribute("aria-pressed") == "true"
    page.keyboard.press("Escape")
    assert tools.get_attribute("aria-hidden") == "true"
    assert abs(footer.bounding_box()["height"] - initial) <= 1
    draft.fill("a\nb\nc\nd")
    assert footer.bounding_box()["height"] > initial + 30
    draft.fill("")
    assert abs(footer.bounding_box()["height"] - initial) <= 1
    # Attachment names are inside the same card, preserve the full label,
    # and never stretch the controls out of the available width.
    page.locator('#files').set_input_files({
        "name": "a_very_long_attachment_name_" * 5 + ".txt",
        "mimeType": "text/plain", "buffer": b"sample"
    })
    chip = page.locator('.composer #chips [data-act^="drop:"]')
    assert chip.is_visible() and not send.is_disabled()
    assert chip.locator('svg').is_visible()
    assert chip.get_attribute('aria-label').startswith('移除附件: ')
    assert chip.get_attribute('class').endswith('draft-remove')
    assert chip.evaluate("e=>{const card=e.closest('.attachment-row'),f=card.querySelector('.attachment-hit');return e.getBoundingClientRect().width>=44&&e.getBoundingClientRect().height>=44&&parseFloat(getComputedStyle(card).borderTopWidth)>=1&&parseFloat(getComputedStyle(e).borderTopWidth)>=1&&parseFloat(getComputedStyle(f).borderTopWidth)===0&&f.getBoundingClientRect().right<=e.getBoundingClientRect().left}")
    chip_box = chip.bounding_box()
    card_box = page.locator('.composer').bounding_box()
    assert chip_box['x'] >= card_box['x'] and chip_box['x'] + chip_box['width'] <= card_box['x'] + card_box['width']
    chip.click()
    assert send.is_disabled()
    assert abs(footer.bounding_box()["height"] - initial) <= 1
    # The main/subagent glyphs share a vector style yet are distinguishable.
    assert page.locator('.pending .node .icon svg rect').count() >= 2

    # Actual message operations: desktop left click, mobile long press.
    assert 'ID main' in page.locator('.ai-message-head').first.inner_text()
    message=page.locator('.msg.assistant').first
    message.scroll_into_view_if_needed()
    assert message.evaluate("el => getComputedStyle(el).userSelect")== 'none'
    if width < 900:
        box=message.bounding_box()
        pt={"x":box["x"]+box["width"]/2,"y":box["y"]+box["height"]/2}
        cdp=context.new_cdp_session(page)
        cdp.send("Input.dispatchTouchEvent",{"type":"touchStart","touchPoints":[pt]})
        page.wait_for_timeout(650)
        cdp.send("Input.dispatchTouchEvent",{"type":"touchEnd","touchPoints":[]})
        cdp.detach()
    else:
        message.click()
    page.locator('.message-ops').wait_for()
    assert page.locator('.file-op-grid button').count()==5
    assert page.locator('.file-op-grid button').evaluate_all("els=>els.every(e=>Math.abs(e.getBoundingClientRect().width-els[0].getBoundingClientRect().width)<1)")
    page.locator('[data-message-action="favorite"]').click()
    plus.click();page.locator('[data-act="chatMenu"]').click()
    page.locator('[data-act="chatView:favorites"]').click()
    assert page.locator('.msg.assistant').count()==1
    search=page.locator('#librarySearch')
    assert search.is_visible() and page.locator('#workSwitch').is_hidden()
    assert page.locator('#past button').count()==0 and page.locator('#fresh button').count()==0
    search.fill('no-such-favorite');assert page.locator('.msg.assistant').count()==0
    search.fill('資料庫');assert page.locator('.msg.assistant').count()==1
    assert 'ID main' in page.locator('.ai-message-head').first.inner_text()
    page.locator('[data-act="chatBack"]').click()
    assert search.is_hidden() and page.locator('#workSwitch').is_visible()
    page.keyboard.press('Escape')
    assert page.locator('[data-config]').count()==0
    page.locator('.msg.assistant').first.focus()
    page.keyboard.press('Enter')
    page.locator('[data-message-action="download"]').click()
    assert page.locator('.composerwrap').is_hidden()
    assert page.locator('.message-select[aria-pressed=true]').count()==1
    page.locator('[data-act="allMessages"]').click()
    assert page.locator('.message-select[aria-pressed=true]').count()==2
    page.locator('[data-act="confirmMessages"]').click()
    with page.expect_download() as batch:
        page.locator('[data-act="commitMessages"]').click()
    import zipfile
    with zipfile.ZipFile(batch.value.path()) as archive:
        assert len(archive.namelist())==2 and archive.testzip() is None
    page.locator('.composer').wait_for()
    page.locator('.msg.assistant').first.focus();page.keyboard.press('Enter')
    page.locator('[data-message-action="delete"]').click()
    page.locator('[data-act="confirmMessages"]').click()
    # Both the header X and footer Cancel close the confirmation. Exercise Cancel specifically.
    page.locator('#settingsDialog .history-actions [data-act="close"]').click()
    assert page.locator('.message-select[aria-pressed=true]').count()==1
    page.locator('[data-act="cancelMessages"]').click()
    assert page.locator('.message-entry').count()==2
    # Confirm deletion on the original user row; the other selected-state row survives.
    page.locator('.msg.user').first.focus();page.keyboard.press('Enter')
    page.locator('[data-message-action="delete"]').click()
    assert page.locator('.message-select[aria-pressed=true]').count()==1
    page.locator('.message-select[aria-pressed=true]').click()
    assert page.locator('[data-act="confirmMessages"]').is_disabled()
    page.locator('.message-entry.user .message-select').click()
    page.locator('[data-act="confirmMessages"]').click()
    page.locator('[data-act="commitMessages"]').click()
    assert page.locator('.message-entry.user').count()==0
    assert page.locator('.message-entry.assistant').count()==1
    assert page.locator('.composer').is_visible()

    # Check selected pill, full toolbar collapse and restoration.
    page.locator('[data-work="editor"]').click()
    assert page.locator('[data-work="editor"]').get_attribute("aria-pressed") == "true"
    assert page.locator("#workspace").inner_html() == ""
    page.locator('[data-work="chat"]').click()
    page.locator("#toolbarToggle").click()
    assert page.locator("#toolbarHost").evaluate("el => el.getBoundingClientRect().height") == 0
    assert page.locator("#sidebar").evaluate("el => el.inert")
    page.locator("#toolbarToggle").click()
    if width < 900:
        page.locator("#sideToggle").click()
    if page.locator("#sheetHead").get_attribute("aria-expanded")=="true":
        page.locator("#sheetHead").click()
    page.locator("#sheetHead").click()
    assert page.locator("#sheetHead").get_attribute("aria-expanded") == "true"
    assert page.locator("#agentTree").bounding_box()["height"] > 0
    agent = page.locator('#agentTree .node.active')
    assert agent.evaluate("el => getComputedStyle(el).boxShadow") == "none"
    assert agent.evaluate("el => getComputedStyle(el).backgroundColor") != "rgba(0, 0, 0, 0)"
    page.locator("#sheetHead").click()
    assert page.locator("#agentTree").evaluate("el => el.inert")
    if width < 900:
        page.locator("#sideToggle").click()

    # Short tap opens; hold opens history management without click-through.
    page.locator('[data-act="fresh"]').click()
    assert page.locator('.tasktop').count()==0 and page.locator('.agent-name').count()==0
    plus.click();assert mode.get_attribute('aria-pressed')=='false';mode.click()
    assert mode.get_attribute('aria-pressed')=='true'
    page.locator('#files').set_input_files([{'name':'local.txt','mimeType':'text/plain','buffer':b'local file'},{'name':'other.txt','mimeType':'text/plain','buffer':b'other file'}])
    page.locator('#draft').fill("History test room")
    page.locator('[data-act="submit"]').click()
    assert send.evaluate("el => el.classList.contains('stopping')") and not send.is_disabled()
    room_name = page.locator('#sideBody [data-agent^=room] .grow')
    expect(room_name).to_have_text('History test room : New Agent')
    plus.click();page.locator('[data-act="chatMenu"]').click();page.locator('[data-act="chatView:documents"]').click()
    assert page.locator('.chat-library button').count()==2
    search.fill('LOCAL')
    assert page.locator('.chat-library button .attachment-meta strong').inner_text()=='local.txt'
    page.locator('[data-act="chatView:images"]').click()
    assert search.input_value()==''
    search.fill('photo')
    page.locator('[data-act="chatView:documents"]').click()
    assert search.input_value()=='LOCAL'
    assert page.locator('.chat-library button .attachment-meta strong').inner_text()=='local.txt'
    assert search.bounding_box()['x']>=0 and search.bounding_box()['x']+search.bounding_box()['width']<=width
    page.locator('.chat-library button').click()
    with page.expect_download() as download:
        page.locator('[data-file-action="download"]').click()
    page.keyboard.press('Escape')
    assert download.value.suggested_filename=='local.txt'
    page.locator('[data-act="chatBack"]').click();page.keyboard.press('Escape')
    page.locator('#draft').fill('追加')
    assert send.evaluate("el => el.classList.contains('live-inject')")
    page.locator('#draft').fill('')
    assert send.evaluate("el => el.classList.contains('stopping')")
    send.click() # finish live demo before testing response-name gesture
    assert page.locator('.agent-name').inner_text() == 'History test room : New Agent'
    page.locator('[data-act="past"]').click()
    row = page.locator('#results [data-history-room]').filter(has_text="History test room")
    row.click()
    assert page.locator('#overlay').evaluate("el => el.inert")
    name = page.locator('.agent-name')
    name.click()
    assert page.locator('#overlay').evaluate("el => el.inert")
    if width < 900:
        box = name.bounding_box()
        pt = {"x": box["x"] + box["width"] / 2, "y": box["y"] + box["height"] / 2}
        cdp = context.new_cdp_session(page)
        cdp.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [pt]})
        page.wait_for_timeout(650)
        cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
        cdp.detach()
    else:
        name.click(delay=650)
    page.locator('#agentRenameInput').wait_for()
    page.locator('#agentRenameInput').fill("Renamed History test room")
    page.locator('#agentRenameForm button[type=submit]').click()
    assert name.inner_text() == "Renamed History test room"
    page.locator('[data-act="past"]').click()
    assert row.inner_text().startswith("Renamed History test room")
    settle_dialog(page)
    if width < 900:
        box = row.bounding_box()
        touch = {"x": box["x"] + box["width"] / 2, "y": box["y"] + box["height"] / 2}
        cdp = context.new_cdp_session(page)
        cdp.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [touch]})
        page.wait_for_timeout(650)
        cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
        cdp.detach()
    else:
        row.click(delay=650)
    assert page.locator('[data-act="historyBegin"]').is_visible()
    page.locator('[data-act="historyBegin"]').click()
    assert page.locator('#results [aria-pressed="true"]').count() == 1
    page.locator('#historyAll').click()
    assert page.locator('#results [aria-pressed="true"]').count() == 2
    page.locator('#historyAll').click()
    assert page.locator('#historyCommit').is_disabled()
    page.locator('#results button').filter(has_text="History test room").click()
    page.locator('#historyCommit').click()
    page.locator('[data-act="historyBack"].choice').click()
    assert page.locator('#results [aria-pressed="true"]').count() == 1
    page.locator('#historyCommit').click()
    page.locator('[data-act="historyDelete"]').click()
    assert page.locator('#results').get_by_text("History test room").count() == 0
    assert page.locator('#results').get_by_text("Main Agent").count() == 1
    assert page.locator('#sideBody').get_by_text("History test room").count() == 0
    page.locator('[data-act="close"]').click()

    # Turn on the selectable style and ensure the raster backing uses the device DPR.
    page.locator("#settings").click()
    assert page.locator('[data-act="config"]').count()==0
    page.locator('[data-act="palette"]').click()
    page.locator('[data-act="styles"]').click()
    page.locator('[data-act="style:1"]').click()
    page.locator('[data-act="palette"]').click()
    page.locator('[data-act="color:1"]').click()
    assert page.locator("body").evaluate("el => el.classList.contains('star')")
    assert page.locator('[data-act="color:1"]').get_attribute('aria-pressed')=='true'
    assert page.locator('html').evaluate("el=>el.style.getPropertyValue('--bg')")=='#f6f6f6'
    page.locator('[data-act="styles"]').click()
    assert page.locator('[data-act="style:1"]').get_attribute('aria-pressed')=='true'
    page.locator('[data-act="style:0"]').click()
    assert page.locator('html').evaluate("el=>el.style.getPropertyValue('--bg')")=='#f6f6f6'
    page.locator('[data-act="style:1"]').click()
    sky = page.locator("#sky")
    assert page.locator("body").evaluate("el => el.classList.contains('star')")
    assert sky.evaluate("el => el.width === Math.round(el.clientWidth * Math.min(devicePixelRatio,2))")
    assert sky.evaluate("el => el.getContext('2d').getImageData(0,0,el.width,el.height).data.some(v=>v>0)")
    page.locator('[data-act="close"]').click()
    assert page.locator("#overlay").evaluate("el => el.inert")
    page.locator('[data-work="editor"]').click()
    assert page.locator("#sky").count() == 0
    page.locator('[data-work="chat"]').click()
    assert page.locator("#sky").is_visible()
    assert not errors, errors
    context.close()
    print(f"{width}x{height}: compact footer {initial:.0f}px, tools and starlight passed")


def verify_agent_cards(browser, width, height, dpr):
    context=browser.new_context(viewport={"width":width,"height":height},device_scale_factor=dpr,
                                reduced_motion="reduce",has_touch=width<900)
    page=context.new_page()
    errors=[]
    page.on("pageerror",lambda err:errors.append(str(err)))
    page.clock.install()
    load_fixture(page)
    page.locator('.composer').wait_for()
    if width<900: page.locator('#sideToggle').click()
    page.locator('#sheetHead').click()
    assert page.locator('#agentTree [data-agent]').count()==5
    assert page.locator('.pending [data-agent]').count()==2
    assert page.locator('#agentTree [data-agent="a12"]').count()==0
    assert page.locator('.pending [data-agent="a12"]').count()==1

    def open_menu(row):
        row.scroll_into_view_if_needed()
        if width<900:
            box=row.bounding_box()
            cdp=context.new_cdp_session(page)
            cdp.send("Input.dispatchTouchEvent",{"type":"touchStart","touchPoints":[{"x":box["x"]+box["width"]/2,"y":box["y"]+box["height"]/2}]})
            page.wait_for_timeout(650)
            assert page.locator('.agent-card-menu').count()==0
            cdp.send("Input.dispatchTouchEvent",{"type":"touchEnd","touchPoints":[]})
            cdp.detach()
        else: row.click(button="right")
        page.locator('.agent-card-menu').wait_for()

    waiting_row=page.locator('.pending [data-agent="a12"]')
    waiting_neighbor=page.locator('.pending [data-agent="a21"]')
    waiting_row.scroll_into_view_if_needed()
    original_row=waiting_row.bounding_box()
    original_name=waiting_row.locator('.grow').bounding_box()
    neighbor_box=waiting_neighbor.bounding_box()
    pending_height=page.locator('.pending').evaluate("el=>el.scrollHeight")
    open_menu(waiting_row)
    popup=page.locator('#agentCardPopup .agent-card-menu')
    assert popup.is_visible()
    assert popup.locator('[data-act="agentCard:general"]').inner_text()=='移出工作區'
    assert popup.evaluate("el=>getComputedStyle(el.parentElement).position")=='fixed'
    assert waiting_neighbor.bounding_box()==neighbor_box
    assert page.locator('.pending').evaluate("el=>el.scrollHeight")==pending_height
    box=popup.bounding_box()
    assert box['x']>=0 and box['y']>=0 and box['x']+box['width']<=width+1 and box['y']+box['height']<=height+1
    assert min(abs(box['y']-original_row['y']-original_row['height']),abs(box['y']+box['height']-original_row['y']))<=7
    # Same gesture and the first 150 ms cannot accidentally select menu actions.
    page.locator('[data-act="agentCard:general"]').evaluate("el=>el.click()")
    assert page.locator('.pending [data-agent="a12"]').count()==1
    page.wait_for_timeout(200)
    page.locator('[data-act="agentCard:rename"]').click()
    editor_row=page.locator('[data-agent-rename="a12"]')
    inline=editor_row.locator('input')
    assert inline.is_visible() and page.locator('#overlay').evaluate("el=>el.inert")
    assert page.locator('#agentCardPopup').is_hidden()
    assert waiting_row.count()==0
    edited_box=editor_row.bounding_box()
    assert abs(edited_box['y']-original_row['y'])<=1 and abs(edited_box['height']-original_row['height'])<=1
    assert abs(inline.bounding_box()['x']-original_name['x'])<=1
    assert inline.input_value()=='Sub Agent 01.2'
    input_box=inline.bounding_box()
    assert input_box['height']<=original_row['height']-4
    assert inline.evaluate("el=>getComputedStyle(el).fontSize")=='12px'
    assert inline.evaluate("el=>getComputedStyle(el).outlineStyle")=='none'
    for control in editor_row.locator('button,.dot').all():
        b=control.bounding_box()
        assert b['x']>=input_box['x']+input_box['width']-1
        assert b['x']+b['width']<=edited_box['x']+edited_box['width']+1
    assert waiting_neighbor.bounding_box()==neighbor_box
    inline.fill("Unsaved")
    inline.press("Escape")
    assert waiting_row.locator('.grow').inner_text()=="Sub Agent 01.2"
    open_menu(waiting_row)
    page.wait_for_timeout(200)
    page.locator('[data-act="agentCard:rename"]').click()
    inline.fill("Dismiss without saving")
    inline.click()
    assert inline.is_visible()
    # A click outside the editor cancels without changing the associated name.
    page.locator('.pending .sectionhead').click()
    waiting_row.wait_for()
    assert waiting_row.locator('.grow').inner_text()=="Sub Agent 01.2"
    assert inline.count()==0
    open_menu(waiting_row)
    page.wait_for_timeout(200)
    page.locator('[data-act="agentCard:rename"]').click()
    inline.fill("Waiting Agent <renamed>")
    inline.press('Enter')
    assert page.locator('.pending [data-agent="a12"]').inner_text().startswith("Waiting Agent <renamed>")
    # Deletion is confirmed; deleting one agent does not remove its descendants.
    tree_height=page.locator('#agentTree').evaluate("el=>el.scrollHeight")
    open_menu(page.locator('#agentTree [data-agent="a2"]'))
    assert page.locator('#agentTree').evaluate("el=>el.scrollHeight")==tree_height
    box=page.locator('#agentCardPopup').bounding_box()
    assert box['x']>=0 and box['y']>=0 and box['y']+box['height']<=height+1
    page.wait_for_timeout(200)
    page.locator('[data-act="agentCard:delete"]').click()
    assert page.locator('[data-act="agentDelete:a2"]').is_visible()
    page.locator('[data-act="agentDelete:a2"]').click()
    assert page.locator('[data-agent="a2"]').count()==0
    assert page.locator('.pending [data-agent="a21"]').count()==1
    # Parent conversion cascades even to waiting and deeper descendants.
    open_menu(page.locator('#agentTree [data-agent="a1"]'))
    page.wait_for_timeout(200)
    page.locator('[data-act="agentCard:general"]').click()
    for aid in ['a1','a11','a12']:
        assert page.locator(f'[data-agent="{aid}"]').count()==0
    assert page.locator('#agentTree [data-agent="main"]').count()==1
    # Parent toggle itself disables every remaining descendant; enabling the
    # parent again does not silently re-enable descendants.
    if width<900: page.locator('#sideToggle').click()
    page.locator('[data-act="tools"]').click()
    mode=page.locator('[data-act="workMode"]')
    assert mode.get_attribute('aria-pressed')=='true'
    mode.click()
    assert mode.get_attribute('aria-pressed')=='false'
    assert page.locator('#sideBody [data-agent]').count()==0
    mode.click()
    assert mode.get_attribute('aria-pressed')=='true'
    assert page.locator('#agentTree [data-agent="main"]').count()==1
    assert page.locator('#sideBody [data-agent]').count()==1
    page.locator('[data-act="fresh"]').click()
    page.locator('[data-act="tools"]').click()
    page.locator('[data-act="workMode"]').click()
    page.locator('#draft').fill('work lifecycle')
    page.locator('[data-act="submit"]').click()
    page.clock.run_for(40)
    room=page.locator('#agentTree [data-agent^="room"]')
    assert room.count()==1 and page.locator('.pending [data-agent^="room"]').count()==0
    page.clock.fast_forward(15100)
    page.clock.run_for(40)
    assert page.locator('#agentTree [data-agent^="room"]').count()==0
    assert page.locator('.pending [data-agent^="room"]').count()==1
    page.locator('[data-act="past"]').click()
    row=page.locator('#results [data-history-room]').filter(has_text='work lifecycle')
    settle_dialog(page)
    original_history=row.bounding_box()
    row.click(button='right')
    page.locator('[data-act="historyRename"]').click()
    history_input=page.locator('#historyRenameInput')
    assert history_input.input_value()=='work lifecycle : New Agent'
    history_form=page.locator('#historyRenameForm')
    settle_dialog(page)
    form_box=history_form.bounding_box()
    input_box=history_input.bounding_box()
    assert abs(form_box['height']-original_history['height'])<=1
    assert input_box['height']<=24 and history_input.evaluate("el=>getComputedStyle(el).fontSize")=='13px'
    assert history_input.evaluate("el=>getComputedStyle(el).outlineStyle")=='none'
    for control in history_form.locator('button,.dot').all():
        b=control.bounding_box()
        assert b['x']>=input_box['x']+input_box['width']-1
        assert b['x']+b['width']<=form_box['x']+form_box['width']+1
    history_input.fill('Discard this history edit')
    history_input.click()
    assert history_input.is_visible()
    page.locator('#filter').click()
    row.wait_for()
    assert history_input.count()==0 and row.locator('.grow').inner_text()=='work lifecycle : New Agent'
    assert page.locator('#filter').evaluate("el=>document.activeElement===el")
    row.click(button='right')
    page.locator('[data-act="historyRename"]').click()
    history_input.fill('Renamed history')
    page.locator('#historyRenameForm button[type=submit]').click()
    assert page.locator('#results [data-history-room]').filter(has_text='Renamed history').count()==1
    page.locator('[data-act="close"]').click()
    if width<900: page.locator('#sideToggle').click()
    renamed=page.locator('.pending [data-agent^="room"] .grow')
    assert renamed.is_visible() and renamed.inner_text()=='Renamed history', renamed.text_content()
    assert not errors,errors
    context.close()
    print(f"{width}x{height}: cascading modes, sidebar gestures, rename/delete and task transitions passed")


def verify_auth_brand(browser):
    for width,height in ((1280,800),(320,640)):
        context=browser.new_context(viewport={"width":width,"height":height})
        page=context.new_page()
        url=f"http://127.0.0.1:{server.server_port}{ROUTE}"
        page.goto(url)
        logo=page.locator('link[rel="icon"]').get_attribute("href")
        response=context.request.get(url+logo.removeprefix("./"))
        assert response.ok and "image/svg+xml" in response.headers["content-type"]
        page.locator("#settings").click()
        offline=page.locator('#settingsDialog [data-act="account"] .account-identity')
        expect(offline).to_have_text("靜態預覽不提供身份服務，請使用正式站")
        page.locator('[data-act="account"]').click()
        screen=page.locator(".auth-screen")
        expect(screen).to_be_visible()
        expect(screen.locator(".portal-facet")).to_have_count(6)
        expect(screen.locator('[data-act="authGoogle"]')).to_be_disabled()
        settle_dialog(page)
        box=screen.bounding_box()
        assert box["x"]>=-1 and box["width"]>=width-1,box
        page.locator(".auth-close").click()
        context.close()

    context=browser.new_context(viewport={"width":390,"height":844})
    page=context.new_page()
    url=f"http://127.0.0.1:{server.server_port}{ROUTE}"
    html=Path(__file__).with_name("index.html").read_text().replace(
        "connect-src 'none'","connect-src 'self'").replace("</head>",'<meta name="cc-auth-enabled" content="true"></head>')
    page.route(url,lambda route:route.fulfill(content_type="text/html",body=html))
    requests=[]
    def visitor(route):
        requests.append(route.request.method)
        route.fulfill(json={"identity":{"type":"visitor","id":"00000000-0000-4000-8000-000000000001"}})
    page.route("**/api/auth/visitor",visitor)
    page.route("**/api/auth/session",lambda route:route.fulfill(json={"identity":{"type":"visitor","id":"00000000-0000-4000-8000-000000000001"} if requests else None}))
    page.goto(url)
    expect(page.locator("#globalLoader")).to_be_hidden()
    page.locator("#settings").click()
    expect(page.locator("#settingsDialog")).to_contain_text("00000000-0000-4000-8000-000000000001")
    page.locator('[data-act="account"]').click()
    expect(page.locator('[data-act="authVisitor"]')).to_be_enabled()
    page.locator('[data-act="authVisitor"]').click()
    expect(page.locator("#globalLoader")).to_be_hidden()
    page.locator("#settings").click()
    expect(page.locator("#settingsDialog")).to_contain_text("00000000-0000-4000-8000-000000000001")
    assert requests==["POST","POST"],requests
    context.close()
    # Frozen/aborted cross-tab bootstrap must recover a server-confirmed identity.
    context=browser.new_context(viewport={"width":390,"height":844})
    page=context.new_page()
    page.add_init_script("Object.defineProperty(navigator,'locks',{value:{request:()=>Promise.reject(new DOMException('timeout','TimeoutError'))}})")
    page.route(url,lambda route:route.fulfill(content_type="text/html",body=html))
    reads=[]
    def session(route):
        reads.append(route.request.method)
        route.fulfill(json={"identity":{"type":"visitor","id":"00000000-0000-4000-8000-000000000002"} if len(reads)>1 else None})
    writes=[]
    page.route("**/api/auth/session",session)
    page.route("**/api/auth/visitor",lambda route:(writes.append(route.request.method),route.abort()))
    page.goto(url)
    expect(page.locator("#globalLoader")).to_be_hidden()
    page.locator("#settings").click()
    expect(page.locator("#settingsDialog")).to_contain_text("00000000-0000-4000-8000-000000000002")
    assert reads==["GET","GET"] and not writes,(reads,writes)
    context.close()
    # A transient mobile network failure must not imply that the previous
    # account is verified. Online recovery updates the open menu in place;
    # a same-principal membership change must preserve the draft.
    context=browser.new_context(viewport={"width":390,"height":844})
    page=context.new_page()
    page.route(url,lambda route:route.fulfill(content_type="text/html",body=html))
    profile={"identity":{"type":"user","id":"test-user","name":"Account"},"offline":False}
    calls=[]
    def identity_session(route):
        calls.append(route.request.method)
        if profile["offline"]:
            route.fulfill(status=503,json={"code":"SERVICE_UNAVAILABLE"},headers={"X-CC-Trace-ID":"12345678-1234-1234-1234-123456789abc"})
        else:
            route.fulfill(json={"identity":profile["identity"]})
    page.route("**/api/auth/session",identity_session)
    def restore_guest(route):
        calls.append(route.request.method)
        profile['identity']={'type':'visitor','id':'recovered-visitor'}
        route.fulfill(json={'identity':profile['identity']})
    page.route("**/api/auth/visitor",restore_guest)
    page.goto(url)
    expect(page.locator("#globalLoader")).to_be_hidden()
    page.locator("#draft").fill("Preserve my draft")
    page.locator("#settings").click()
    expect(page.locator(".account-identity")).to_have_text("Account")
    profile["offline"]=True
    page.evaluate("window.dispatchEvent(new Event('online'))")
    expect(page.locator(".account-identity")).to_have_text("身份服務無法使用")
    expect(page.locator(".account-identity")).to_have_attribute("title",re.compile("SERVICE_UNAVAILABLE"))
    page.locator('[data-act="account"]').click()
    expect(page.locator('[data-act="authRetry"]')).to_be_enabled()
    profile["offline"]=False
    profile["identity"]={"type":"member","id":"test-user","name":"Account","memberLevel":1,"memberName":"plus"}
    page.locator('[data-act="authRetry"]').click()
    expect(page.locator('[data-act="authLogout"]')).to_be_enabled()
    expect(page.locator(".auth-entry p")).to_have_text("Account · plus")
    page.locator(".auth-close").click()
    expect(page.locator("#draft")).to_have_value("Preserve my draft")
    profile["identity"]=None
    page.evaluate("window.dispatchEvent(new Event('online'))")
    expect(page.locator("#draft")).to_have_value("")
    expect(page.locator("#draft")).to_be_enabled()
    page.wait_for_function("JSON.parse(localStorage.getItem('cc.identity.v1')||'null')?.id==='recovered-visitor'")
    profile["identity"]={"type":"user","id":"other-user","name":"Other"}
    page.evaluate("window.dispatchEvent(new Event('online'))")
    expect(page.locator("#draft")).to_be_enabled()
    expect(page.locator("#draft")).to_have_value("")
    page.locator("#draft").fill("Other scope")
    profile["identity"]={"type":"blacklist","id":"other-user"}
    page.evaluate("window.dispatchEvent(new Event('online'))")
    expect(page.locator("#draft")).to_have_value("")
    expect(page.locator("#draft")).to_be_disabled()
    assert calls.count("POST")==1,calls
    context.close()
    print("Brand favicon, responsive sign-in, offline disabled state, visitor identity and loader passed")


def verify_settings_loader_layout(browser):
    # HTTP identity fixtures exercise real settings/loader code; no live provider call.
    html=Path(__file__).with_name("index.html").read_text().replace(
        "connect-src 'none'","connect-src 'self'").replace("</head>",'<meta name="cc-auth-enabled" content="true"></head>')
    url=f"http://127.0.0.1:{server.server_port}{ROUTE}"
    locales=("zh-TW","en","fr","ja","es","hi")
    sizes=((320,568),(390,844),(768,1024),(844,390),(1280,720),(1920,1080))
    paths={"login":"M14 3h7v18h-7M3 12h13m-5-5 5 5-5 5","exit":"M10 3H3v18h7m-2-9h13m-5-5 5 5-5 5"}
    long_name="XC XC · "+("Very long account name "*12)
    for i,((width,height),locale) in enumerate(zip(sizes,locales)):
        context=browser.new_context(viewport={"width":width,"height":height},reduced_motion="reduce" if i==3 else "no-preference")
        page=context.new_page()
        page.add_init_script(f"localStorage.setItem('cluster-code.ui.lang',JSON.stringify('{locale}'));"
                             f"localStorage.setItem('cluster-code.ui.appearance4',JSON.stringify({{color:'{'#f6f6f6' if i%2 else '#141414'}'}}));")
        page.route(url,lambda route:route.fulfill(content_type="text/html",body=html))
        identity={"type":"user","id":"test-user","name":long_name} if i%2 else {"type":"visitor","id":"00000000-0000-4000-8000-000000000001"}
        page.route("**/api/auth/visitor",lambda route:route.fulfill(json={"identity":identity}))
        page.route("**/api/auth/session",lambda route:route.fulfill(json={"identity":identity}))
        page.goto(url)
        expect(page.locator("#globalLoader")).to_be_hidden()
        page.locator("#settings").click()
        menu=page.locator("#settingsDialog")
        account=menu.locator('[data-act="account"]')
        detail=account.locator(".account-identity")
        expect(detail).to_have_attribute("title", long_name if i%2 else detail.inner_text())
        expect(account.locator("svg path")).to_have_attribute("d",paths["exit" if i%2 else "login"])
        rows=menu.locator(".item")
        assert rows.evaluate_all("els=>els.map(el=>el.dataset.act)")==["language","palette","accountData","account"]
        expect(menu.locator('[data-act="diagnosisOpen"], [data-act="userDiagnosis"]')).to_have_count(0)
        assert menu.evaluate("el=>el.offsetWidth")<=252
        pop=menu.evaluate("el=>getComputedStyle(el).animationName")
        assert pop==("none" if i==3 else "modal-edge-in"),pop
        assert_edge_slide(menu,"right",width,height,i==3)
        # Read all boxes in the same animation frame: independent Playwright calls
        # can sample different points of the restored scale/slide transition.
        row, icon_box, label_box, name_box, menu_box=account.evaluate("""el=>
            [el,el.querySelector('.icon'),el.querySelector('.grow'),
             el.querySelector('.account-identity'),el.closest('.settings-menu')]
            .map(node=>{const r=node.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};})""")
        assert menu_box["x"]>=0 and menu_box["x"]+menu_box["width"]<=width+1, (width,height,menu_box)
        assert abs(icon_box["y"]+icon_box["height"]/2-name_box["y"]-name_box["height"]/2)<1.5
        assert label_box["x"]+label_box["width"]<=name_box["x"]+1
        assert name_box["x"]+name_box["width"]<=row["x"]+row["width"]
        assert detail.evaluate("(el)=>getComputedStyle(el).textOverflow")=="ellipsis"
        # Replacing the settings menu keeps the same overlay mounted. Verify
        # the actual browser animates each child stage rather than relying on
        # the overlay's already-completed entrance.
        animation_name=lambda:menu.evaluate("el=>getComputedStyle(el).animationName")
        panel_pop="none" if i==3 else "modal-edge-in"
        menu.locator('[data-act="language"]').click()
        assert animation_name()==panel_pop
        assert_edge_slide(menu,"diagonal",width,height,i==3)
        expect(menu.locator('[data-act="lang:0"]')).to_be_visible()
        menu.locator('[data-act="close"]').click()
        assert page.locator("#overlay").evaluate("el=>el.inert")
        assert animation_name()==("none" if i==3 else "modal-edge-out")
        if i!=3:
            exit_motion=menu.evaluate("""el=>{
              const a=el.getAnimations().find(a=>a.animationName==='modal-edge-out');
              const xy=()=>{const r=el.getBoundingClientRect();return [r.x,r.y]};
              a.pause();a.currentTime=0;const start=xy();a.currentTime=60;const mid=xy();a.finish();
              return [start,mid,xy()];
            }""")
            assert all(exit_motion[0][axis]<exit_motion[1][axis]<exit_motion[2][axis] for axis in (0,1)),exit_motion
            assert exit_motion[2][0]>=width-1 and exit_motion[2][1]>=height-1,exit_motion
        page.locator("#settings").click()
        menu.locator('[data-act="palette"]').click()
        assert animation_name()==panel_pop
        menu.locator('[data-act="styles"]').click()
        assert animation_name()=="none", "Tab switch must not replay the entire dialog"
        pill=menu.locator(".switch")
        assert pill.evaluate("el=>getComputedStyle(el,'::before').animationName")==("none" if i==3 else "settings-tab-shift")
        assert pill.evaluate("el=>el.style.getPropertyValue('--settings-segment-start')")=="0"
        expect(pill.locator('[data-act="styles"]')).to_have_attribute("aria-pressed","true")
        menu.locator('[data-act="style:1"]').click()
        assert animation_name()=="none"
        expect(menu.locator('[data-act="style:1"]')).to_have_attribute("aria-pressed","true")
        menu.locator('[data-act="tune"]').click()
        assert animation_name()==panel_pop
        expect(menu.locator("#demo")).to_be_visible()
        menu.locator('[data-act="resetStyle"]').click()
        assert animation_name()=="none", "Reset updates the same stage"
        menu.locator('[data-act="styles"]').click()
        assert animation_name()==panel_pop
        menu.locator(".switch [data-act=palette]").click()
        assert pill.evaluate("el=>el.style.getPropertyValue('--settings-segment-start')")=="1"
        menu.locator('[data-act="custom"]').click()
        assert animation_name()==panel_pop
        expect(menu.locator("#sv")).to_be_visible()
        menu.locator('[data-act="close"]').click()
        page.locator("#settings").click()
        account.click()
        assert animation_name()==("none" if i==3 else "modal-edge-in")
        screen=page.locator(".auth-screen")
        expect(screen).to_be_visible()
        assert_edge_slide(screen,"right",width,height,i==3)
        expect(screen.locator('[data-act="authLogout"]' if i%2 else '[data-act="authGoogle"]')).to_be_enabled()
        login_animation=screen.locator(".portal-facet>path").first.evaluate("el=>getComputedStyle(el).animationName")
        screen.locator(".auth-close").click()
        page.evaluate("""async()=>{const {createLoader}=await import('./ui/loader.mjs');window.layoutLoader=createLoader();window.layoutJob=window.layoutLoader.start('Loading');}""")
        loader=page.locator("#globalLoader")
        expect(loader).to_be_visible()
        box, logo, status=(x.bounding_box() for x in (loader,loader.locator("[data-portal-host]"),loader.locator(".loader-status")))
        assert abs(logo["x"]+logo["width"]/2-width/2)<1 and abs(logo["y"]+logo["height"]/2-height/2)<1
        assert status["y"]>=logo["y"]+logo["height"] and status["y"]+status["height"]<=height
        assert box["x"]==box["y"]==0 and box["width"]==width and box["height"]==height
        style=loader.evaluate("""el=>{const s=getComputedStyle(el);return [s.borderTopWidth,s.outlineStyle,s.boxShadow,s.backgroundColor,getComputedStyle(document.body).backgroundColor,getComputedStyle(el,'::backdrop').backgroundColor]}""")
        assert style[:3]==["0px","none","none"] and len(set(style[3:]))==1,style
        animation=loader.locator(".portal-facet>path").first.evaluate("el=>getComputedStyle(el).animationName")
        assert animation==login_animation==("none" if i==3 else "portal-activate"),(animation,login_animation)
        assert loader.locator("progress").get_attribute("value") is None
        # Completing a fast task must not switch the portal into idle before hiding it.
        page.evaluate("""window.layoutJob.finish()""")
        if i!=3 and loader.is_visible():
            expect(loader.locator(".portal-mark")).to_have_attribute("data-portal-mode","loading")
        expect(loader).to_be_hidden()
        # The same shared loader must restart activation even on a fast, known-total job.
        result=page.evaluate("""()=>{const job=window.layoutLoader.start('Loading',2);
            const host=document.querySelector('#globalLoader'),mark=host.querySelector('.portal-mark');
            const activation=getComputedStyle(mark.querySelector('.portal-facet>path')).animationName;
            job.update(2);job.finish();return {active:host.open,mode:mark.dataset.portalMode,activation,value:host.querySelector("progress").value};}""")
        assert result=={"active":i!=3,"mode":"idle" if i==3 else "loading","activation":animation,"value":100},result
        expect(loader).to_be_hidden()
        context.close()
    print("Compact animated settings and centered login-style loader (including repeat opening) passed six locales, six viewports, light/dark and reduced motion")



def verify_account_data(browser):
    """Account UI with explicit mocked authoritative usage and billing fixtures."""
    html=Path(__file__).with_name("index.html").read_text().replace("connect-src 'none'","connect-src 'self'")
    url=f"http://127.0.0.1:{server.server_port}{ROUTE}"
    for i,(locale,width,height) in enumerate((("zh-TW",320,568),("en",390,844),("fr",390,844),("ja",844,390),("es",1280,720),("hi",320,568))):
        context=browser.new_context(viewport={"width":width,"height":height},timezone_id="Asia/Taipei",reduced_motion="reduce" if i==3 else "no-preference",accept_downloads=True)
        page=context.new_page()
        errors=[]
        page.on("pageerror",lambda error:errors.append(str(error)))
        page.add_init_script(f"localStorage.setItem('cluster-code.ui.lang',JSON.stringify('{locale}'));"
                             f"localStorage.setItem('cluster-code.ui.appearance4',JSON.stringify({{color:'{'#f6f6f6' if i%2 else '#141414'}',star:{str(i>=3).lower()}}}));")
        page.route(url,lambda route:route.fulfill(content_type="text/html",body=html))
        # Visitor has no storage; registered and member fixtures supply authoritative
        # quota/usage, account-scoped LRU updates and selected CSV records.
        kind="visitor" if i==0 else "user" if i==1 else "member"
        identity={"type":kind,"id":"verified-account","name":"Account name "*12}
        page.route("**/api/auth/session",lambda route:route.fulfill(json={"identity":identity}))
        page.route("**/api/auth/visitor",lambda route:route.fulfill(json={"identity":identity}))
        lru={"enabled":True}
        quota=5_000_000_000 if kind=="user" else 10_000_000_000
        def usage_route(route):
            assert route.request.headers.get("x-cc-identity")==identity["id"]
            route.fulfill(json={"identityId":identity["id"],"cloudStorage":{"usedBytes":1_200_000_000,"totalBytes":quota,"lruEnabled":lru["enabled"]}})
        def lru_route(route):
            assert route.request.headers.get("x-cc-identity")==identity["id"]
            lru["enabled"]=route.request.post_data_json["enabled"]
            route.fulfill(json=lru)
        page.route("**/api/storage/usage",usage_route)
        page.route("**/api/storage/lru",lru_route)
        page.route("**/ui/main.mjs",lambda route:route.fulfill(content_type="text/javascript",body="""import {mountApp} from './app.mjs';
          mountApp({authEnabled:true,readAccountData:id=>""" + ("null" if i==0 else """({identityId:id,cloudStorage:{usedBytes:1200000000,totalBytes:5000000000},remainingTokens:7580000,tokenRecords:[
            {time:'2026-12-01T04:00:00Z',model:'Alpha',input:100,output:20,cached:70},
            {time:'2026-12-02T04:00:00Z',model:'Beta',input:50,output:10,cached:10}]})""") + "});"))
        page.goto(url)
        expect(page.locator("#globalLoader")).to_be_hidden()
        page.locator("#settings").click()
        page.locator('[data-act="accountData"]').click()
        view=page.locator("#accountDataPage")
        expect(view).to_be_visible()
        expect(page.locator("#account-permission")).to_contain_text("verified-account")
        assert page.locator("#toolbarHost").evaluate("el=>el.inert")
        assert page.locator(".shell").evaluate("el=>el.inert")
        assert page.url.endswith("#account-data")
        header=view.locator("header")
        box=header.bounding_box()
        assert box["height"]<=60 and box["width"]==width,box
        assert header.evaluate("el=>el.scrollWidth<=el.clientWidth"),locale
        assert all(b["x"]>=0 and b["x"]+b["width"]<=width+1 for b in [v.bounding_box() for v in header.locator("button").all()])
        assert header.locator("#settings").count()==0
        cleanup=page.locator("#account-cleanup")
        if kind=="visitor":
            expect(page.locator("#account-cleanup-card")).to_be_hidden()
        else:
            expect(page.locator("#account-cleanup-card")).to_be_visible()
            assert not cleanup.evaluate("el=>el.open")
            cleanup.locator("summary").click()
            # Check the scroll geometry throughout the chevron's transition,
            # including intermediate rotated bounds (not just the final state).
            overflow = cleanup.evaluate("""async el => {
              const widths = [];
              for (let i=0;i<16;i++) {
                await new Promise(resolve=>requestAnimationFrame(resolve));
                if (el.scrollWidth>el.clientWidth) widths.push([el.scrollWidth,el.clientWidth]);
              }
              return widths;
            }""")
            assert not overflow, (locale, width, overflow)
            expect(page.locator("#account-lru")).to_be_visible()
            expect(page.locator("#account-lru")).to_be_checked()
            page.locator("#account-lru").click()
            expect(page.locator("#account-lru")).not_to_be_checked()
            expect(page.locator("#account-lru")).to_be_enabled()
            assert not lru["enabled"]
            assert cleanup.evaluate("el=>el.open"),"Toggle refresh must preserve expanded card"
            assert cleanup.evaluate("el=>el.scrollWidth<=el.clientWidth")
            backup=page.locator("#account-backup")
            expect(backup).to_be_visible()
            assert not backup.evaluate("el=>el.open")
            backup.locator("summary").click()
            for selector in ["#account-cloud-sync","#account-force","#account-folder-button"]:
                expect(backup.locator(selector)).to_be_visible()
            assert backup.evaluate("el=>el.scrollWidth<=el.clientWidth")
            assert page.locator("#account-lru").evaluate("el=>getComputedStyle(el).width")==page.locator("#account-cloud-sync").evaluate("el=>getComputedStyle(el).width")
            assert page.locator("#account-lru").evaluate("el=>getComputedStyle(el).borderRadius")==page.locator("#account-cloud-sync").evaluate("el=>getComputedStyle(el).borderRadius")
            assert page.locator("#account-cloud-sync").bounding_box()["y"]<page.locator("#account-force").bounding_box()["y"]<page.locator("#account-folder-button").bounding_box()["y"]

        page.locator('[data-account-tab="usage"]').click()
        expect(page.locator("#account-usage")).to_be_visible()
        expect(page.locator("#account-lru")).to_be_hidden()
        assert page.locator("#account-storage #account-lru").count()==0
        expect(page.locator("#account-tokens")).not_to_have_text("—")
        assert page.locator("#account-tokens progress").count()==0
        expect(page.locator("#account-storage progress")).to_have_count(0 if kind=="visitor" else 1)
        if kind!="visitor":
            expect(page.locator("#account-storage progress")).to_have_attribute("value","24" if kind=="user" else "12")
            assert page.locator(".account-storage-label").bounding_box()["y"]>=page.locator("#account-storage progress").bounding_box()["y"]
        page.locator('[data-account-tab="billing"]').click()
        bill=page.locator("#account-bill")
        assert not bill.evaluate("el=>el.open")
        bill.locator("summary").click()
        assert bill.evaluate("el=>el.open")
        expect(page.locator("#account-start")).to_be_visible()
        assert header.bounding_box()==box
        if i==0:
            expect(page.locator("#account-download")).to_be_disabled()
            expect(page.locator("#account-metric-0")).to_have_text("—")
        else:
            expect(page.locator("#account-metric-0")).to_have_text("150")
            page.locator("#account-start").fill("2026-12-02")
            page.locator("#account-end").fill("2026-12-02")
            expect(page.locator("#account-metric-0")).to_have_text("50")
            with page.expect_download() as download:
                page.locator("#account-download").click()
            content=download.value.path().read_text(encoding="utf-8-sig")
            assert "Beta" in content and "Alpha" not in content
            page.locator("#account-start").fill("2026-12-03")
            expect(page.locator("#account-download")).to_be_disabled()
            page.locator('[data-account-action="reset"]').click()
            expect(page.locator("#account-metric-0")).to_have_text("150")
        page.locator('[data-account-tab="permission"]').click()
        page.locator('[data-account-tab="billing"]').click()
        assert not bill.evaluate("el=>el.open")
        page.go_back()
        expect(view).to_be_hidden()
        assert not page.locator(".shell").evaluate("el=>el.inert")
        page.go_forward()
        expect(view).to_be_visible()
        page.locator(".account-data-back").click()
        expect(view).to_be_hidden()
        assert not errors,errors
        context.close()
    print("Account data: six locales, palettes, narrow header, browser navigation, closed bill and CSV range passed")

def verify_account_sync_progress(browser):
    """Real account renderer: live progress from the existing status contract; no fake completion."""
    html=Path(__file__).with_name("index.html").read_text()
    url=f"http://127.0.0.1:{server.server_port}{ROUTE}"
    for locale,width,height,color,star in (("zh-TW",320,568,"#141414",True),("en",390,844,"#f6f6f6",False),
      ("fr",390,844,"#322a4a",True),("ja",844,390,"#e3e7ec",False),
      ("es",1280,720,"#141414",False),("hi",320,568,"#f6f6f6",True)):
        context=browser.new_context(viewport={"width":width,"height":height})
        page=context.new_page()
        errors=[]
        page.on("pageerror",lambda error:errors.append(str(error)))
        page.add_init_script(f"localStorage.setItem('cluster-code.ui.lang',JSON.stringify('{locale}'));"
                             f"localStorage.setItem('cluster-code.ui.appearance4',JSON.stringify({{color:'{color}',star:{str(star).lower()}}}));")
        page.route(url,lambda route:route.fulfill(content_type="text/html",body=html))
        # Test the actual shared account renderer, feeding only sync events (the real
        # storage pipeline has its own record sync integration tests).
        page.route("**/ui/main.mjs",lambda route:route.fulfill(content_type="text/javascript",body="""
          import {createAccountDataUI} from './account-data.mjs';
          import {translations} from './locale.mjs';
          import {createAppearance} from './theme.mjs';
          import {createPreferenceStore} from './preference-store.mjs';
          const lang=JSON.parse(localStorage.getItem('cluster-code.ui.lang'));
          const trans=translations(lang),t=k=>trans.t(k),L=i=>trans.label(i);
          createAppearance({store:createPreferenceStore(),L,t,language:()=>lang}).apply();
          let status=null,principal={type:'user',id:'fixture',name:'Account'};
          const snap={identityId:'fixture',cloudStorage:{usedBytes:95412,totalBytes:5000000000,lruEnabled:true}};
          const ui=createAccountDataUI({t,locale:()=>lang,identity:()=>principal,authState:()=>({phase:'confirmed'}),
              readData:()=>snap,loadData:async()=>snap,setLru:async(id,enabled)=>({enabled}),readSyncStatus:()=>status});
          window.setSync=(next)=>{status=next;ui.syncChanged();};
          window.setVisitor=()=>{principal={type:'visitor',id:'visitor'};ui.refresh();};
          document.querySelector('#globalLoader').hidden=true;try{document.querySelector('#globalLoader').close()}catch{}
          ui.open();
        """))
        page.goto(url)
        page.locator('[data-account-tab="usage"]').click()
        expect(page.locator("#account-sync")).to_be_hidden()
        page.evaluate("setSync({state:'running',done:13,total:20})")
        track=page.locator("#account-sync progress")
        expect(track).to_have_attribute("value","65")
        expect(page.locator("#account-sync")).to_be_visible()
        heading=page.locator(".account-storage-heading")
        assert heading.evaluate("el=>el.scrollWidth<=el.clientWidth"),locale
        assert track.bounding_box()["width"]>0,locale
        assert page.locator("#account-sync").bounding_box()["y"]<page.locator("#account-storage progress").bounding_box()["y"],locale
        page.evaluate("setSync({state:'running',done:0,total:null})")
        assert track.get_attribute("value") is None
        page.evaluate("setSync({state:'queued',done:1,total:1})")
        assert track.get_attribute("value") is None  # new queued work is not a completed sync
        page.evaluate("setSync({state:'paused',code:'QUOTA_EXCEEDED'})")
        expect(page.locator("#account-sync-notice")).to_be_visible()
        expect(track).to_have_count(0)
        page.evaluate("setSync({state:'idle',done:20,total:20})")
        expect(track).to_have_attribute("value","100")
        expect(page.locator("#account-sync-notice")).to_be_hidden()
        page.locator('[data-account-tab="permission"]').click()
        expect(page.locator("#account-sync")).to_be_hidden()
        page.locator('[data-account-tab="usage"]').click()
        expect(track).to_have_attribute("value","100")
        page.evaluate("setVisitor()")
        expect(page.locator("#account-sync")).to_be_hidden()
        assert not errors,errors
        context.close()
    print("Cloud sync: six locales, light/dark, narrow and desktop; real progress, queued, paused, idle and visitor verified")

def verify_background_cloud_sync_location(browser):
    """The real workspace must not show background cloud index activity as a floating bar."""
    html=Path(__file__).with_name("index.html").read_text().replace("connect-src 'none'","connect-src 'self'")
    url=f"http://127.0.0.1:{server.server_port}{ROUTE}"
    context=browser.new_context(viewport={"width":390,"height":844})
    page=context.new_page()
    errors=[]
    page.on("pageerror",lambda error:errors.append(str(error)))
    principal={"type":"user","id":"11111111-1111-4111-8111-111111111111","name":"Account"}
    pending=[]
    # Persistent, eligible real storage model; emulate denied native picker safely.
    page.add_init_script("""localStorage.setItem('cluster-code.ui.lang',JSON.stringify('en')); window.showDirectoryPicker = async () => { throw new DOMException('denied','NotAllowedError') };""")
    page.route(url,lambda r:r.fulfill(content_type="text/html",body=html))
    page.route("**/ui/main.mjs",lambda r:r.fulfill(content_type="text/javascript",body="import {mountApp} from './app.mjs'; mountApp({authEnabled:true,persist:true});"))
    page.route("**/api/auth/session",lambda r:r.fulfill(json={"identity":principal}))
    page.route("**/api/auth/visitor",lambda r:r.fulfill(json={"identity":principal}))
    page.route("**/api/storage/device/register",lambda r:r.fulfill(json={"state":"active","deviceToken":r.request.post_data_json["deviceToken"],"registeredSeq":1}))
    page.route("**/api/storage/pointer/ack",lambda r:r.fulfill(json={"pendingOps":[]}))
    page.route("**/api/storage/file/delete/ack",lambda r:r.fulfill(json={"pendingPaths":[]}))
    page.route("**/api/storage/usage",lambda r:r.fulfill(json={"identityId":principal["id"],"cloudStorage":{"usedBytes":0,"totalBytes":5000000000,"lruEnabled":True}}))
    page.route("**/api/storage/index",lambda r:pending.append(r))
    page.goto(url)
    expect(page.locator("#globalLoader")).to_be_hidden()
    page.locator("#settings").click()
    page.locator('[data-act="accountData"]').click()
    page.locator('[data-account-tab="usage"]').click()
    expect(page.locator("#account-sync progress")).to_be_visible()
    assert page.locator("#account-sync progress").get_attribute("value") is None
    assert pending,"Real cloud directory request must be pending"
    expect(page.locator("#storageNotice")).to_be_hidden()
    expect(page.locator("#workspaceProgress")).to_be_hidden()
    pending[0].fulfill(status=503,json={"code":"STORAGE_UNAVAILABLE"})
    expect(page.locator("#account-sync-notice")).to_be_visible()
    page.locator('[data-account-tab="permission"]').click()
    page.locator("#account-backup summary").click()
    folder_button=page.locator("#account-folder-button")
    expect(folder_button).to_be_enabled()
    folder_button.click()
    expect(page.locator("#account-folder-status")).to_contain_text("Cannot obtain folder write permission.")
    expect(folder_button).to_be_enabled()
    page.locator(".account-data-back").click()
    expect(page.locator("#accountDataPage")).to_be_hidden()
    expect(page.locator("#storageNotice")).to_be_hidden()
    assert not errors,errors
    context.close()
    print("Real background cloud directory activity and errors are confined to account Usage")

if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    Thread(target=server.serve_forever, daemon=True).start()
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE"))
            verify_auth_brand(browser)
            verify_settings_loader_layout(browser)
            verify_account_data(browser)
            verify_account_sync_progress(browser)
            verify_background_cloud_sync_location(browser)
            verify_sidebar_motion(browser)
            verify_production(browser)
            verify_responsive(browser)
            for viewport in [(1280, 720), (390, 844), (844, 390), (320, 568)]:
                verify_sidebar_load(browser, *viewport)
            verify_chat_history_load(browser)
            verify_attachment_load(browser)
            for size in [(1280, 800, 1), (390, 844, 2), (320, 640, 2)]:
                verify(browser, *size)
                verify_agent_cards(browser, *size)
            browser.close()
    finally:
        server.shutdown()
        server.server_close()
