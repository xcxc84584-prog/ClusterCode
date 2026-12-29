"""Optional Chromium regression for the standalone UI; no Cluster server needed."""
from http.server import ThreadingHTTPServer
from threading import Thread
from pathlib import Path
import os

from playwright.sync_api import sync_playwright

from serve import Handler, ROUTE


def load_fixture(page):
    fixture = Path(__file__).with_name("tests") / "fixture.mjs"
    page.route("**/ui/fixture.mjs", lambda route: route.fulfill(
        content_type="text/javascript", body=fixture.read_text()))
    page.route("**/ui/main.mjs", lambda route: route.fulfill(
        content_type="text/javascript",
        body="import {mountApp} from './app.mjs'; import {mountFixture} from './fixture.mjs'; mountFixture(mountApp);"))
    page.goto(f"http://127.0.0.1:{server.server_port}{ROUTE}")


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
    assert page.locator(".execution-status").inner_text() == "尚未連接執行器。訊息僅保留於本頁。"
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
    chip = page.locator('.composer #chips button')
    assert chip.is_visible() and not send.is_disabled()
    assert chip.locator('svg').is_visible()
    assert chip.get_attribute('aria-label').startswith('移除附件: ')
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
    assert page.locator('.message-op-row button').count()==5
    assert page.locator('.message-op-row button').evaluate_all("els=>els.every(e=>Math.abs(e.getBoundingClientRect().width-els[0].getBoundingClientRect().width)<1)")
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
    assert page.locator('#sideBody [data-agent^=room]').inner_text().startswith('History test room : New Agent')
    plus.click();page.locator('[data-act="chatMenu"]').click();page.locator('[data-act="chatView:documents"]').click()
    assert page.locator('.chat-library button').count()==2
    search.fill('LOCAL')
    assert page.locator('.chat-library button').inner_text()=='local.txt'
    page.locator('[data-act="chatView:images"]').click()
    assert search.input_value()==''
    search.fill('photo')
    page.locator('[data-act="chatView:documents"]').click()
    assert search.input_value()=='LOCAL'
    assert page.locator('.chat-library button').inner_text()=='local.txt'
    assert search.bounding_box()['x']>=0 and search.bounding_box()['x']+search.bounding_box()['width']<=width
    with page.expect_download() as download:
        page.locator('.chat-library button').click()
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
    room=page.locator('#agentTree [data-agent^="room"]')
    assert room.count()==1 and page.locator('.pending [data-agent^="room"]').count()==0
    page.clock.fast_forward(15100)
    assert page.locator('#agentTree [data-agent^="room"]').count()==0
    assert page.locator('.pending [data-agent^="room"]').count()==1
    page.locator('[data-act="past"]').click()
    row=page.locator('#results [data-history-room]').filter(has_text='work lifecycle')
    original_history=row.bounding_box()
    row.click(button='right')
    page.locator('[data-act="historyRename"]').click()
    history_input=page.locator('#historyRenameInput')
    assert history_input.input_value()=='work lifecycle : New Agent'
    history_form=page.locator('#historyRenameForm')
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


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    Thread(target=server.serve_forever, daemon=True).start()
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(executable_path=os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE"))
            verify_production(browser)
            for size in [(1280, 800, 1), (390, 844, 2), (320, 640, 2)]:
                verify(browser, *size)
                verify_agent_cards(browser, *size)
            browser.close()
    finally:
        server.shutdown()
        server.server_close()
