from threading import Thread
from http.server import ThreadingHTTPServer
import os
from playwright.sync_api import sync_playwright, expect
from serve import Handler, ROUTE

server=ThreadingHTTPServer(("127.0.0.1",0),Handler)
Thread(target=server.serve_forever,daemon=True).start()
try:
    with sync_playwright() as p:
        browser=p.chromium.launch(executable_path=os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE"))
        for width in (390,1280):
            page=browser.new_page(viewport={"width":width,"height":800})
            url=f"http://127.0.0.1:{server.server_port}{ROUTE}"
            page.goto(url)
            result=page.evaluate(r"""async () => {
              const {loadMarkdown,renderMarkdown}=await import('./ui/markdown.mjs');
              const parser=await loadMarkdown();
              const source='# Heading\n\n**strong** and $x^2$\n\n|A|B|\n|---|---|\n|1|2|\n\n'+
                '\x60\x60\x60js\nconst x = 1;\n\x60\x60\x60\n\n'+
                '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><circle r="2"/></svg>\n\n'+
                '<img src="https://example.org/track" onerror="alert(1)"><a href="javascript:alert(1)" data-act="close">bad</a><button data-act="close">button</button>';
              const div=document.createElement('div'); div.className='markdown-body';div.innerHTML=renderMarkdown(source,parser);
              return {heading:!!div.querySelector('h1'),strong:!!div.querySelector('strong'),math:!!div.querySelector('.katex'),
                      table:!!div.querySelector('.mdTable table'),highlight:!!div.querySelector('.mdToken'),svg:!!div.querySelector('img.mdSvg'),
                      unsafe:!!div.querySelector('[onerror],[data-act],script,button,[href^="javascript:"],[src^="http"]')};
            }""")
            assert all(result[k] for k in ("heading","strong","math","table","highlight","svg")),result
            assert not result["unsafe"],result
            # Test actual chat input -> shared DOM renderer rather than just helper.
            draft=page.locator("#draft")
            page.wait_for_function("typeof document.querySelector('#draft')?.oninput === 'function'")
            page.wait_for_timeout(600)
            draft.fill("**test bold**")
            page.locator('[data-act="submit"]').click()
            expect(page.locator(".msg.user .markdown-body strong")).to_have_text("test bold")
            page.locator("#files").set_input_files({"name":"notes.md","mimeType":"text/markdown","buffer":b"# File heading\n\n**File body**"})
            page.locator('[data-act="submit"]').click()
            # Open the document library via the existing tools menu.
            page.locator('[data-act="tools"]').click()
            page.locator('[data-act="chatMenu"]').click()
            page.locator('[data-act="chatView:documents"]').click()
            page.locator('[data-act^="previewMarkdown:"]').click()
            expect(page.locator("#mdDocumentBody h1")).to_have_text("File heading")
            expect(page.locator("#mdDocumentBody strong")).to_have_text("File body")
            page.close()
        browser.close()
finally:
    server.shutdown()
