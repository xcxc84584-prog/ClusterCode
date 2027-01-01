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
        for width in (320,390,1280):
            page=browser.new_page(viewport={"width":width,"height":800},reduced_motion="reduce")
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
            # Clipboard adapter records the exact text sent to the native API
            # and supports deterministic permission-denial coverage.
            page.evaluate("""() => {
              window.ccCopied=[];
              Object.defineProperty(navigator,'clipboard',{configurable:true,
                value:{writeText:async text=>{if(window.ccCopyDenied)throw Error('denied');window.ccCopied.push(text)}}});
            }""")
            source=(
                "| A | B |\n| :--- | ---: |\n| **bold** | $x^2$ |\n\n"
                "```js\nconst x = 1;\n```\n\n"
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 150" width="100%">'
                '<script>alert(1)</script><circle r="2"/><rect x="10" y="10" width="70" height="30" rx="5" fill="#2563eb"/>'
                '<path d="M80 25 L235 45 M80 75 L235 115 M80 125 L235 45" stroke="#64748b" fill="none"/>'
                '<rect x="235" y="30" width="75" height="30" rx="5" fill="#2563eb"/></svg>\n\n'
                '$$x+1$$\n\n'
                '![pixel](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nV8AAAAASUVORK5CYII=)'
            )
            draft.fill(source)
            page.locator('[data-act="submit"]').click()
            message=page.locator(".msg.user").last
            buttons=message.locator(".mdCopy")
            expect(buttons).to_have_count(4)
            expect(buttons.first).to_have_text("複製")
            expect(message.locator(".mdMath .mdCopy")).to_have_count(0)
            for i in range(4):
                buttons.nth(i).click()
                expect(page.locator("#toast")).to_have_text("已複製區塊")
                assert not page.locator("#overlay").evaluate("el=>el.classList.contains('show')")
            copies=page.evaluate("window.ccCopied")
            assert copies[0]=="| A | B |\n| :--- | ---: |\n| **bold** | $x^2$ |",copies[0]
            assert copies[1].strip()=="const x = 1;",copies[1]
            assert '<circle' in copies[2] and '<script' not in copies[2],copies[2]
            assert copies[3].startswith('![pixel](<data:image/png;base64,'),copies[3]
            page.evaluate("window.ccCopyDenied=true")
            buttons.first.click()
            expect(page.locator("#toast")).to_have_text("複製失敗")
            page.evaluate("window.ccCopyDenied=false")
            bounds=message.locator(".mdCopyBlock").evaluate_all("""els=>els.every(el=>{
              const a=el.getBoundingClientRect(),b=el.querySelector('.mdCopy').getBoundingClientRect();
              return b.right<=a.right+1 && b.left>=a.left-1;
            })""")
            assert bounds,"copy pill exceeds block"
            # Percentage-width SVGs must use the Markdown column, not the
            # shrink-to-fit copy button width. Check real layout and ratio.
            def assert_diagram(selector):
                diagram=page.locator(selector)
                expect(diagram).to_be_visible()
                diagram.scroll_into_view_if_needed()
                page.wait_for_function("(selector)=>{const im=document.querySelector(selector);return im?.complete&&im.naturalWidth>0}",arg=selector)
                geometry=diagram.evaluate("""im=>{
                  const parent=im.closest('.markdown-body'),p=getComputedStyle(parent);
                  const available=parent.clientWidth-parseFloat(p.paddingLeft)-parseFloat(p.paddingRight);
                  const r=im.getBoundingClientRect(),w=im.parentElement.getBoundingClientRect();
                  return {available,width:r.width,height:r.height,wrapper:w.width,overflow:parent.scrollWidth-parent.clientWidth};
                }""")
                assert abs(geometry["width"]-geometry["available"])<=2,geometry
                assert abs(geometry["height"]-geometry["width"]*150/320)<=2,geometry
                assert abs(geometry["wrapper"]-geometry["width"])<=2,geometry
                assert geometry["overflow"]<=2,geometry
            assert_diagram(".msg.user img.mdSvg")
            # Six-locale switching must replace mounted labels and preserve
            # language-neutral cached Markdown content.
            for index,label in [(1,"Copy"),(2,"Copier"),(3,"コピー"),(4,"Copiar"),(5,"कॉपी"),(0,"複製")]:
                page.locator("#settings").click()
                page.locator('[data-act="language"]').click()
                page.locator(f'[data-act="lang:{index}"]').click()
                expect(page.locator(".msg.user").last.locator(".mdCopy").first).to_have_text(label)

            # Same surface roles on the actual menu and modal. Star mode
            # gradients never reuse the toolbar's or the other overlay's band.
            page.locator("#settings").click()
            dialog=page.locator("#settingsDialog")
            bg=lambda selector:page.locator(selector).evaluate("el=>getComputedStyle(el).backgroundColor")
            gradient=lambda selector:page.locator(selector).evaluate("el=>getComputedStyle(el).backgroundImage")
            menu=bg("#settingsDialog")
            assert menu!=bg(".toolbar") and gradient("#settingsDialog")=="none"
            dialog.locator('[data-act="palette"]').click()
            assert bg("#settingsDialog")!=menu
            dialog.locator('[data-act="styles"]').click()
            dialog.locator('[data-act="style:1"]').click()
            star_modal=gradient("#settingsDialog")
            assert "linear-gradient" in star_modal and star_modal!=gradient(".toolbar")
            dialog.locator('[data-act="tune"]').click()
            saved=page.evaluate("document.documentElement.style.getPropertyValue('--dialog')")
            dialog.locator('input[type="range"]').nth(3).evaluate("(el)=>{el.value=12;el.dispatchEvent(new Event('input',{bubbles:true}))}")
            assert gradient("#settingsDialog")!=star_modal
            assert page.evaluate("document.documentElement.style.getPropertyValue('--dialog')")==saved
            dialog.locator('[data-act="styles"]').click()
            assert gradient("#settingsDialog")==star_modal
            page.keyboard.press("Escape")
            page.locator("#settings").click()
            star_menu=gradient("#settingsDialog")
            assert "linear-gradient" in star_menu and star_menu!=star_modal and star_menu!=gradient(".toolbar")
            page.keyboard.press("Escape")

            # A diagram-only message must not shrink with its copy control.
            draft.fill('<svg xmlns="http://www.w3.org/2000/svg" width="100%" viewBox="0 0 320 150"><rect width="320" height="150" fill="#2563eb"/></svg>')
            page.locator('[data-act="submit"]').click()
            solo=page.locator('.msg.user').last
            expect(solo.locator('img.mdSvg')).to_be_visible()
            assert solo.evaluate("el=>el.getBoundingClientRect().width>=el.parentElement.clientWidth*.85")
            assert_diagram('.msg.user:has(img.mdSvg):not(:has(.mdTable)) img.mdSvg')

            # The viewer uses the exact same controls (not a separate parser).
            page.locator("#files").set_input_files({"name":"notes.md","mimeType":"text/markdown","buffer":("# File heading\n\n**File body**\n\n"+source).encode("utf-8")})
            page.locator('[data-act="submit"]').click()
            page.locator('[data-act="tools"]').click()
            page.locator('[data-act="chatMenu"]').click()
            page.locator('[data-act="chatView:documents"]').click()
            page.locator('[data-act^="previewMarkdown:"]').click()
            page.locator('[data-file-action="view"]').click()
            expect(page.locator("#mdDocumentBody h1")).to_have_text("File heading")
            expect(page.locator("#mdDocumentBody strong").first).to_have_text("File body")
            expect(page.locator("#mdDocumentBody .mdCopy")).to_have_count(4)
            assert_diagram("#mdDocumentBody img.mdSvg")
            page.locator("#mdDocumentBody .mdCopy").first.click()
            expect(page.locator("#toast")).to_have_text("已複製區塊")
            assert page.evaluate("window.ccCopied.at(-1)")==copies[0]
            # Keep the two toolbar surfaces visually continuous with the article.
            # Measure rendered RGB and contrast rather than relying on CSS text.
            results=page.evaluate("""async () => {
              const {palette}=await import('./ui/starlight.mjs');
              const canvas=document.createElement('canvas');canvas.width=canvas.height=1;
              const ctx=canvas.getContext('2d',{willReadFrequently:true});
              const rgb=color=>{ctx.clearRect(0,0,1,1);ctx.fillStyle=color;ctx.fillRect(0,0,1,1);return Array.from(ctx.getImageData(0,0,1,1).data).slice(0,3)};
              const style=(selector,property='backgroundColor')=>getComputedStyle(document.querySelector(selector))[property];
              const delta=(a,b)=>Math.max(...a.map((c,i)=>Math.abs(c-b[i])));
              const luminance=color=>color.map(c=>c/255).map(c=>c<=.04045?c/12.92:((c+.055)/1.055)**2.4).reduce((n,c,i)=>n+c*[.2126,.7152,.0722][i],0);
              const contrast=(a,b)=>{const x=luminance(a),y=luminance(b);return (Math.max(x,y)+.05)/(Math.min(x,y)+.05)};
              const out=[];
              for(const color of ['#141414','#f6f6f6','#d7dcdf','#d6e6eb','#dce6d3','#e9e1f0','#f7f3e7','#f0dcde','#170e20','#777777']){
                for(const star of [false,true]){
                  const {values,light}=palette({color,star,params:[35,22,50,12,40]});
                  for(const [key,value] of Object.entries(values))document.documentElement.style.setProperty('--'+key,value);
                  document.documentElement.style.colorScheme=light?'light':'dark';
                  document.body.classList.toggle('star',star);
                  const main=rgb(style('.md-view-main')),header=rgb(style('.md-view-header')),footer=rgb(style('#mdDocumentControls'));
                  const button=rgb(style('#mdMode'));
                  out.push({color,star,headerDelta:delta(main,header),footerDelta:delta(main,footer),
                    priorDelta:delta(main,rgb(values.dialog)),buttonDelta:delta(main,button),
                    textContrast:contrast(header,rgb(style('.md-view-meta strong','color'))),
                    buttonContrast:contrast(button,rgb(style('#mdMode','color')))});
                }
              }
              return out;
            }""")
            for result in results:
                assert result["headerDelta"]==result["footerDelta"],result
                assert result["headerDelta"]<=7 and result["headerDelta"]<=result["priorDelta"]*.20+1,result
                assert result["buttonDelta"]<=16,result
                assert result["textContrast"]>=4.5 and result["buttonContrast"]>=4.5,result
            print(f"{width}px: Markdown copy, responsive document preview and 20 toolbar palette combinations passed",flush=True)
            page.close()
        browser.close()
finally:
    server.shutdown()
