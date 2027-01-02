import os, re, struct, zlib, zipfile
from threading import Thread
from http.server import ThreadingHTTPServer
from playwright.sync_api import sync_playwright, expect
from serve import Handler, ROUTE

def png():
    def chunk(tag, data):
        return struct.pack(">I",len(data))+tag+data+struct.pack(">I",zlib.crc32(tag+data))
    return b"\x89PNG\r\n\x1a\n"+chunk(b"IHDR",struct.pack(">IIBBBBB",4,3,8,2,0,0,0))+chunk(b"IDAT",zlib.compress((b"\0"+b"\x80\x40\x10"*4)*3))+chunk(b"IEND",b"")

server=ThreadingHTTPServer(("127.0.0.1",0),Handler)
Thread(target=server.serve_forever,daemon=True).start()
try:
    with sync_playwright() as p:
        browser=p.chromium.launch(executable_path=os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE"))
        for width in (320,390,1280):
            page=browser.new_page(viewport={"width":width,"height":800},reduced_motion="reduce",has_touch=width<900)
            page.goto(f"http://127.0.0.1:{server.server_port}{ROUTE}")
            page.wait_for_function("typeof document.querySelector('#draft')?.oninput==='function'")
            page.locator("#files").set_input_files([
                {"name":"photo.png","mimeType":"image/png","buffer":png()},
                {"name":"notes.md","mimeType":"text/markdown","buffer":b"# Chapter\n\n**hello** world\n\n## Child\n\nhello world\n\n# End"},
                {"name":"report.pdf","mimeType":"application/pdf","buffer":b"pdf fixture"}])
            page.locator("#chips .attachment-group").click()
            expect(page.locator(".attachment-list .attachment-row")).to_have_count(3)
            assert page.locator(".attachment-footer button").evaluate_all("els=>els.length===4&&els.every(e=>e.offsetHeight>=44&&Math.abs(e.offsetWidth-els[0].offsetWidth)<=1&&e.offsetTop===els[0].offsetTop&&e.querySelector('.attachment-action-label')?.textContent.trim())")
            assert page.locator('.attachment-footer [data-act="close"] svg path').get_attribute("d")!=page.locator('.attachment-footer [data-act="collectionMode:remove"] svg path').get_attribute("d")
            page.locator('[data-act="collectionMode:remove"]').click()
            page.locator("[data-collection-pick]").nth(2).check()
            page.locator('[data-act="collectionConfirm"]').click()
            expect(page.locator(".attachment-list .attachment-row")).to_have_count(2)
            page.locator("#files").set_input_files({"name":"next.png","mimeType":"image/png","buffer":png()})
            expect(page.locator(".attachment-list .attachment-row")).to_have_count(3)
            page.keyboard.press("Escape")
            # Native file paste follows the same staging path without auto-send.
            page.locator("#draft").evaluate("""el=>{const dt=new DataTransfer();dt.items.add(new File(['pasted'],'paste.txt',{type:'text/plain'}));el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}));}""")
            expect(page.locator("#chips .attachment-group small")).to_contain_text("4")
            page.locator('[data-act="submit"]').click()
            expect(page.locator(".message-entry.user .attachment-group")).to_have_count(1)
            page.locator(".message-entry.user .attachment-group").click()
            expect(page.locator(".attachment-list .attachment-row")).to_have_count(4)
            assert page.locator(".message-entry.user .msg").count()==0
            page.locator('[data-act="collectionMode:download"]').click()
            header=page.locator(".attachment-header")
            title=header.locator("strong").bounding_box();all_button=header.locator('[data-act="collectionAll"]').bounding_box()
            assert title["width"]>0 and title["x"]+title["width"]<=all_button["x"]
            assert header.locator('[data-act="collectionAll"]').evaluate("el=>parseFloat(getComputedStyle(el).borderTopWidth)")>=1
            assert page.locator(".attachment-footer button").evaluate_all("els=>els.every(e=>e.textContent.trim()!==''&&e.getAttribute('aria-label')&&e.querySelector('svg')&&e.getBoundingClientRect().height>=44&&e.offsetTop===els[0].offsetTop)")
            page.locator('[data-act="collectionAll"]').click()
            if width==390:
                page.evaluate("""()=>{window.originalBlobStream=Blob.prototype.stream;Blob.prototype.stream=function(){return window.originalBlobStream.call(this).pipeThrough(new TransformStream({async transform(chunk,controller){await new Promise(r=>setTimeout(r,1000));controller.enqueue(chunk)}}))}}""")
                page.locator('[data-act="collectionConfirm"]').click()
                expect(page.locator(".collection-progress")).to_be_visible()
                expect(page.locator('[data-act="collectionConfirm"]')).to_be_disabled()
                page.locator('[data-act="collectionCancel"]').click()
                expect(page.locator(".attachment-hit")).to_have_count(4)
                page.evaluate("()=>{Blob.prototype.stream=window.originalBlobStream;delete window.originalBlobStream}")
                page.locator('[data-act="collectionMode:download"]').click()
                page.locator('[data-act="collectionAll"]').click()
            with page.expect_download() as result: page.locator('[data-act="collectionConfirm"]').click()
            with zipfile.ZipFile(result.value.path()) as z:
                assert set(z.namelist())=={"photo.png","notes.md","next.png","paste.txt"}
                assert z.read("photo.png")==png()
            page.locator(".attachment-hit",has_text="photo.png").click()
            page.locator('[data-file-action="view"]').click()
            expect(page.locator("#imageContent")).to_be_visible()
            assert page.locator("#imageClose").evaluate("el=>el.classList.contains('close-control')&&parseFloat(getComputedStyle(el).borderTopWidth)===2")
            assert page.locator("#imageClose svg path").get_attribute("d")=="M6 6l12 12M18 6 6 18"
            page.locator("#imagePlus").click();expect(page.locator("#imageFit")).to_have_text("125%")
            assert page.locator("#settingsDialog").evaluate("el=>el.getBoundingClientRect().width")==width
            expect(page.locator("#imageInfo")).to_have_text("1 / 2 · PNG")
            expect(page.locator("#imageHint")).to_be_visible()
            page.locator("#imageReset").click();expect(page.locator("#imageFit")).to_have_text("100%")
            if width<900:
                stage=page.locator("#imageStage").bounding_box()
                cdp=page.context.new_cdp_session(page)
                y=stage["y"]+stage["height"]/2
                cdp.send("Input.dispatchTouchEvent",{"type":"touchStart","touchPoints":[{"x":stage["x"]+stage["width"]*.8,"y":y}]})
                cdp.send("Input.dispatchTouchEvent",{"type":"touchMove","touchPoints":[{"x":stage["x"]+stage["width"]*.2,"y":y}]})
                cdp.send("Input.dispatchTouchEvent",{"type":"touchEnd","touchPoints":[]})
                cdp.detach()
            else:
                page.locator("#imageNext").click()
            expect(page.locator("#imageName")).to_have_text("next.png")
            page.locator("#imageClose").click()
            page.locator(".attachment-hit",has_text="notes.md").click()
            page.locator('[data-file-action="view"]').click()
            expect(page.locator("#mdDocumentBody h1").first).to_have_text("Chapter")
            assert page.locator("#settingsDialog").evaluate("el=>el.getBoundingClientRect().width")==width
            page.locator("#mdOutline").click()
            expect(page.locator("#mdOutlinePanel")).to_be_visible()
            assert page.locator("#mdClose").evaluate("el=>el.classList.contains('close-control')&&parseFloat(getComputedStyle(el).borderTopWidth)===2")
            assert page.locator("#mdClose svg path").get_attribute("d")=="M6 6l12 12M18 6 6 18"
            branch=page.locator("#mdOutlinePanel .md-outline-branch").first
            assert branch.evaluate("el=>getComputedStyle(el).backgroundColor")== "rgba(0, 0, 0, 0)"
            assert branch.evaluate("""el=>{const root=document.documentElement,old=root.style.getPropertyValue('--text');root.style.setProperty('--text','#192b40');const light=getComputedStyle(el.querySelector('svg')).color;root.style.setProperty('--text','#f1e9ff');const dark=getComputedStyle(el.querySelector('svg')).color;if(old)root.style.setProperty('--text',old);else root.style.removeProperty('--text');return light==='rgb(25, 43, 64)'&&dark==='rgb(241, 233, 255)'}""")
            jump=page.locator("#mdOutlinePanel .md-outline-jump",has_text="Child")
            page.locator("#mdOutlinePanel .md-outline-branch").first.click();expect(jump).to_be_hidden()
            page.locator("#mdOutlinePanel .md-outline-branch").first.click();expect(jump).to_be_visible()
            jump.click();expect(jump).to_have_attribute("aria-current","location")
            expect(page.locator("#mdOutlinePanel")).to_be_visible()
            assert page.locator("#mdSearch").bounding_box()["width"]>=80
            page.locator("#mdSearch").click();page.locator("#mdSearch").fill("hello world")
            expect(page.locator("#mdCount")).to_have_text("2")
            assert page.locator("#mdSearch").evaluate("e=>getComputedStyle(e).outlineStyle")== "none"
            assert page.locator(".md-search").evaluate("""e=>{const [a,b,c]=[e.querySelector('input'),e.querySelector('small'),e.querySelector('button')].map(x=>x.getBoundingClientRect());return a.width>35&&a.right<=b.left&&b.right<=c.left&&c.right<=e.getBoundingClientRect().right}""")
            page.locator("#mdClear").click()
            expect(page.locator("#mdSearch")).to_have_value("")
            expect(page.locator("#mdCount")).to_be_hidden()
            expect(page.locator("#mdClear")).to_be_hidden()
            expect(page.locator(".md-match")).to_have_count(0)
            page.locator("#mdSearch").fill("hello world")
            expect(page.locator("#mdCount")).to_have_text("2")
            expect(page.locator("#mdOutlinePanel")).to_be_hidden()
            page.locator("#mdFind").click();expect(page.locator("#mdCount")).to_have_text("1/2")
            assert page.locator(".md-match[data-current]").count()==2 # spans inline bold boundary
            page.locator("#mdFind").click();expect(page.locator("#mdCount")).to_have_text("2/2")
            page.locator("#mdPrev").click();expect(page.locator("#mdCount")).to_have_text("1/2")
            page.locator("#mdSearch").fill("no such text");expect(page.locator("#mdCount")).to_have_text("0/0")
            expect(page.locator("#mdFind")).to_be_disabled()
            page.locator("#mdMode").click();expect(page.locator("#mdSource")).to_have_value("# Chapter\n\n**hello** world\n\n## Child\n\nhello world\n\n# End")
            page.locator("#mdOutline").click();expect(page.locator("#mdOutlinePanel")).to_be_visible()
            page.keyboard.press("Escape");expect(page.locator("#mdOutlinePanel")).to_be_hidden()
            expect(page.locator("#mdSource")).to_be_visible()
            page.locator("#mdSearch").fill("**");expect(page.locator("#mdCount")).to_have_text("2")
            page.locator("#mdSearch").fill("hello");page.locator("#mdFind").click()
            assert page.locator("#mdSource").evaluate("el=>el.value.slice(el.selectionStart,el.selectionEnd)")=="hello"
            expect(page.locator("#mdSource")).to_be_editable()
            page.locator("#mdSource").fill("# Updated\n\nhello")
            expect(page.locator("#mdSave")).to_be_enabled()
            page.locator("#mdSave").click()
            page.locator("#mdMode").click()
            expect(page.locator("#mdDocumentBody")).to_be_visible()
            expect(page.locator("#mdDocumentBody h1")).to_have_count(1)
            expect(page.locator("#mdDocumentBody h1")).to_have_text("Updated")
            page.locator("#mdClose").click();expect(page.locator(".attachment-list .attachment-row")).to_have_count(4)
            page.locator(".attachment-hit",has_text="notes.md").click()
            page.locator('[data-file-action="rename"]').click()
            assert page.locator("#fileRename").evaluate("el=>el.getBoundingClientRect().height")>=40
            assert page.locator(".compact-actions button").evaluate_all("els=>els.every(e=>e.offsetWidth===44&&e.offsetHeight===44)")
            assert page.locator(".compact-actions button").first.get_attribute("type")=="button"
            page.locator("#fileRename").fill("renamed.md")
            page.locator("#fileRenameForm").press("Enter")
            expect(page.locator(".attachment-hit",has_text="renamed.md")).to_have_count(1)
            page.locator('[data-act="collectionMode:remove"]').click()
            page.locator(".attachment-select-row",has_text="paste.txt").locator("input").check()
            page.locator('[data-act="collectionConfirm"]').click()
            expect(page.locator(".attachment-list .attachment-row")).to_have_count(3)
            with page.expect_file_chooser() as chooser:
                page.locator('[data-act="collectionAdd"]').click()
            chooser.value.set_files({"name":"added.txt","mimeType":"text/plain","buffer":b"added after send"})
            expect(page.locator(".attachment-hit",has_text="added.txt")).to_have_count(1)
            assert page.locator(".message-entry.user").count()==1
            page.keyboard.press("Escape")
            page.locator("#files").set_input_files({"name":"single.png","mimeType":"image/png","buffer":png()})
            page.locator("#draft").fill("text and image")
            page.locator('[data-act="submit"]').click()
            row=page.locator(".message-entry.user").last
            expect(row.locator(".msg")).to_have_text("text and image")
            expect(row.locator(".message-attachments .attachment-image img")).to_have_attribute("src",re.compile("^blob:"))
            assert row.locator(".msg .attachment-image").count()==0
            row.locator(".attachment-image").click()
            expect(page.locator('[data-file-action="view"]')).to_be_visible()
            assert page.locator(".file-op-grid button").evaluate_all("els=>els.every(e=>getComputedStyle(e).backgroundColor==='rgba(0, 0, 0, 0)'&&e.offsetHeight>=44&&e.offsetHeight<=60&&e.offsetWidth<=64&&e.offsetWidth>=44)")
            assert page.locator(".file-op-row").evaluate_all("els=>els.every(e=>e.children.length<=5)&&Math.abs(els[0].children.length-els.at(-1).children.length)<=1")
            page.locator('[data-file-action="delete"]').click()
            assert page.locator(".compact-actions button").evaluate_all("els=>els.every(e=>e.offsetWidth===44&&e.offsetHeight===44)")
            paths=page.locator("#settingsDialog .row button svg path,.compact-actions button svg path").evaluate_all("els=>els.map(e=>e.getAttribute('d'))")
            assert len(paths)==3 and len(set(paths))==3
            page.locator('.compact-actions [data-act="close"]').click()
            expect(row.locator(".attachment-image")).to_be_visible()
            row.locator(".msg").focus()
            page.keyboard.press("Enter")
            page.locator('[data-message-action="edit"]').click()
            edit=page.locator("#messageEditText")
            expect(edit).to_have_value("text and image")
            assert edit.bounding_box()["height"]>=560
            assert page.locator("#settingsDialog").evaluate("e=>e.getBoundingClientRect().height>=innerHeight-40")
            page.set_viewport_size({"width":width,"height":420})
            page.wait_for_function("()=>{const e=document.querySelector('#messageEditForm'),a=e.querySelector('textarea').getBoundingClientRect(),b=e.querySelector('.compact-actions').getBoundingClientRect();return a.height>=180&&a.bottom<=b.top&&b.bottom<=innerHeight}")
            edit.fill("edited during keyboard resize")
            page.locator("#messageEditForm button[type=submit]").click()
            expect(row.locator(".msg")).to_have_text("edited during keyboard resize")
            page.set_viewport_size({"width":width,"height":800})
            if width<900:
                row.locator(".attachment-image").tap()
                expect(page.locator("#imageContent")).to_be_visible()
                page.keyboard.press("Escape")
                bounds=row.locator(".attachment-image").bounding_box()
                cdp=page.context.new_cdp_session(page)
                cdp.send("Input.dispatchTouchEvent",{"type":"touchStart","touchPoints":[{"x":bounds["x"]+bounds["width"]/2,"y":bounds["y"]+bounds["height"]/2}]})
                page.wait_for_timeout(600)
                cdp.send("Input.dispatchTouchEvent",{"type":"touchEnd","touchPoints":[]})
                expect(page.locator('[data-file-action="view"]')).to_be_visible()
                page.keyboard.press("Escape")
            page.locator('[data-act="tools"]').click()
            page.locator('[data-act="chatMenu"]').click()
            page.locator('[data-act="chatView:images"]').click()
            expect(page.locator("#gallery img[src]")).to_have_count(3)
            tile=page.locator("#gallery button").first
            box=tile.bounding_box();assert abs(box["width"]-box["height"])<2
            tile.click();expect(page.locator('[data-file-action="view"]')).to_be_visible()
            page.keyboard.press("Escape")
            page.locator("#settings").click();page.locator('[data-act="language"]').click()
            assert page.locator(".settings-stage-language .choice").first.evaluate("el=>parseFloat(getComputedStyle(el).borderTopWidth)")>=1
            print(f"{width}px: draft and sent collections, ZIP bytes, paste, image zoom/browse, Markdown source/search and language border passed",flush=True)
            page.close()
        browser.close()
finally:
    server.shutdown()
