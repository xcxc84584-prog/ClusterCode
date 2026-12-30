import os, struct, zlib, zipfile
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
        for width in (390,1280):
            page=browser.new_page(viewport={"width":width,"height":800},reduced_motion="reduce",has_touch=width<900)
            page.goto(f"http://127.0.0.1:{server.server_port}{ROUTE}")
            page.wait_for_function("typeof document.querySelector('#draft')?.oninput==='function'")
            page.locator("#files").set_input_files([
                {"name":"photo.png","mimeType":"image/png","buffer":png()},
                {"name":"notes.md","mimeType":"text/markdown","buffer":b"# Chapter\n\n**hello**"},
                {"name":"report.pdf","mimeType":"application/pdf","buffer":b"pdf fixture"}])
            page.locator("#chips .attachment-group").click()
            expect(page.locator(".attachment-list .attachment-row")).to_have_count(3)
            page.locator('[data-act="collectionRemove:2"]').click()
            expect(page.locator(".attachment-list .attachment-row")).to_have_count(2)
            page.locator("#files").set_input_files({"name":"next.png","mimeType":"image/png","buffer":png()})
            expect(page.locator(".attachment-list .attachment-row")).to_have_count(3)
            page.keyboard.press("Escape")
            # Native file paste follows the same staging path without auto-send.
            page.locator("#draft").evaluate("""el=>{const dt=new DataTransfer();dt.items.add(new File(['pasted'],'paste.txt',{type:'text/plain'}));el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}));}""")
            expect(page.locator("#chips .attachment-group small")).to_contain_text("4")
            page.locator('[data-act="submit"]').click()
            expect(page.locator(".msg.user .attachment-group")).to_have_count(1)
            page.locator(".msg.user .attachment-group").click()
            expect(page.locator(".attachment-list .attachment-row")).to_have_count(4)
            with page.expect_download() as result: page.locator('[data-act="attachmentZip"]').click()
            with zipfile.ZipFile(result.value.path()) as z:
                assert set(z.namelist())=={"photo.png","notes.md","next.png","paste.txt"}
                assert z.read("photo.png")==png()
            page.locator(".attachment-hit",has_text="photo.png").click()
            expect(page.locator("#imageContent")).to_be_visible()
            page.locator("#imagePlus").click();expect(page.locator("#imageFit")).to_have_text("125%")
            page.locator("#imageNext").click();expect(page.locator("#imageName")).to_have_text("next.png")
            page.locator("#imageBack").click()
            page.locator(".attachment-hit",has_text="notes.md").click()
            expect(page.locator("#mdDocumentBody h1")).to_have_text("Chapter")
            page.locator("#mdMode").click();expect(page.locator("#mdSource")).to_have_value("# Chapter\n\n**hello**")
            page.locator("#mdSearch").fill("hello");page.locator("#mdFind").click()
            assert page.locator("#mdSource").evaluate("el=>el.value.slice(el.selectionStart,el.selectionEnd)")=="hello"
            page.locator("#mdBack").click();expect(page.locator(".attachment-list .attachment-row")).to_have_count(4)
            page.keyboard.press("Escape")
            page.locator("#settings").click();page.locator('[data-act="language"]').click()
            assert page.locator(".settings-stage-language .choice").first.evaluate("el=>parseFloat(getComputedStyle(el).borderTopWidth)")>=1
            print(f"{width}px: draft and sent collections, ZIP bytes, paste, image zoom/browse, Markdown source/search and language border passed",flush=True)
            page.close()
        browser.close()
finally:
    server.shutdown()
