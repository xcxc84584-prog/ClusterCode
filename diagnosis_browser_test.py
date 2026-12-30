"""Diagnosis layout and terminal interaction in a real browser (fixture only in tests)."""
from http.server import ThreadingHTTPServer
from threading import Thread
import os
import socket
import subprocess
import tempfile
import time
import urllib.request
from playwright.sync_api import expect, sync_playwright
from serve import Handler, ROUTE


def batch(page, lines):
    page.locator("#diagInput").fill("\n".join(lines))
    page.locator("#diagInput").press("Enter")
    expect(page.locator("#diagPromptLine")).not_to_have_attribute("aria-busy", "true")


def verify(browser, origin, width):
    page=browser.new_page(viewport={"width":width,"height":820}, reduced_motion="reduce")
    errors=[]
    page.on("pageerror",lambda err:errors.append(str(err)))
    response=page.goto(origin+ROUTE+"diagnosis/")
    assert response.status==200
    expect(page.locator("#diagCharts")).to_be_hidden()
    expect(page.locator("#diagDivider")).to_be_hidden()
    assert page.evaluate("Math.abs(document.querySelector('#diagTerminal').clientHeight - document.querySelector('#diagnosis').clientHeight) < 3")
    assert page.locator("textarea, #diagRun, #diagStop").count()==0
    expect(page.locator("#diagInput")).to_be_editable()
    # A composed Enter must not execute; then Shift+Enter inserts a newline.
    editor=page.locator("#diagInput")
    editor.fill("help diagnosis chart")
    editor.evaluate("el=>el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true,cancelable:true}))")
    assert "NAME" not in page.locator("#diagOutput").inner_text()
    editor.press("End")
    editor.press("Shift+Enter")
    editor.type("Get-Help diagnosis chart window create -Examples")
    assert "\n" in editor.evaluate("el=>el.textContent")
    editor.press("Enter")
    expect(page.locator("#diagPromptLine")).not_to_have_attribute("aria-busy", "true")
    expect(page.locator("#diagOutput")).to_contain_text("EXAMPLES")
    batch(page,["diagnosis chart window create -Id 1","diagnosis chart axis set -Id 1 -X time -Y database.capacity","diagnosis chart window create -Id 2"])
    expect(page.locator(".diag-card")).to_have_count(2)
    expect(page.locator(".diag-card[data-id='1']")).to_contain_text("尚未連接數據來源")
    expect(page.locator("#diagDivider")).to_be_visible()
    divider=page.locator("#diagDivider")
    before=int(divider.get_attribute("aria-valuenow"))
    box=divider.bounding_box()
    page.mouse.move(box["x"]+box["width"]/2,box["y"]+box["height"]/2)
    page.mouse.down()
    page.mouse.move(box["x"]+box["width"]/2,box["y"]-70,steps=5)
    page.mouse.up()
    assert int(divider.get_attribute("aria-valuenow"))<before
    divider.focus()
    before=int(divider.get_attribute("aria-valuenow"))
    divider.press("ArrowDown")
    assert int(divider.get_attribute("aria-valuenow"))>before
    batch(page,["diagnosis chart window create"]*7)
    expect(page.locator(".diag-card")).to_have_count(9)
    batch(page,["diagnosis chart window create"])
    expect(page.locator("#diagOutput")).to_contain_text("WINDOW_LIMIT")
    batch(page,["diagnosis chart layout set -Mode custom","diagnosis chart window delete -Id 2","diagnosis chart window resize -Id 1 -Rows 1 -Columns 2"])
    expect(page.locator("#diagCharts")).to_have_class("custom")
    assert page.locator(".diag-card[data-id='1']").evaluate("el=>el.style.gridArea.includes('span 2')")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    batch(page,["diagnosis chart window clear"])
    expect(page.locator("#diagCharts")).to_be_hidden()
    expect(page.locator("#diagDivider")).to_be_hidden()
    page.locator("#diagInput").fill("diagnosis chart win")
    page.locator("#diagInput").press("Tab")
    assert page.locator("#diagInput").evaluate("el=>el.textContent")=="diagnosis chart window "
    # Multiline paste stays editable until Enter and never inserts HTML.
    editor.fill("")
    editor.evaluate("""el=>{
      const data=new DataTransfer();data.setData('text/plain','help diagnosis chart\\nhelp diagnosis data');
      data.setData('text/html','<b>unsafe</b>');
      el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
    }""")
    actual=editor.evaluate("el=>el.textContent")
    assert actual=="help diagnosis chart\nhelp diagnosis data",repr(actual)
    assert editor.locator("b").count()==0
    editor.press("Enter")
    expect(page.locator("#diagOutput")).to_contain_text("help diagnosis data")
    editor.press("ArrowUp")
    assert editor.evaluate("el=>el.textContent")=="help diagnosis chart\nhelp diagnosis data"
    batch(page,['/admin ""'])
    expect(page.locator("#diagOutput")).to_contain_text("SOURCE_UNAVAILABLE")
    batch(page,["cls"])
    expect(page.locator("#diagOutput")).to_have_text("")
    assert not errors,errors
    page.close()


def verify_source(browser,origin):
    page=browser.new_page(viewport={"width":1280,"height":820})
    page.route("**/ui/diagnosis-main.mjs",lambda route:route.fulfill(content_type="text/javascript",body="""
      import {mountDiagnosis} from './diagnosis-ui.mjs';
      const source={query:async()=>({points:[{x:1700000000000,y:10},{x:1700003600000,y:20}]}),execute:async()=>{await new Promise(r=>setTimeout(r,1400));return {status:'fixture-complete'};}};
      mountDiagnosis({source});
    """))
    page.goto(origin+ROUTE+"diagnosis/")
    batch(page,["diagnosis chart window create","diagnosis chart axis set -Id 1 -X time -Y database.capacity"])
    expect(page.locator(".diag-card svg circle")).to_have_count(2)
    batch(page,["diagnosis chart type set -Id 1 -Type bar"])
    expect(page.locator(".diag-card svg rect")).to_have_count(2)
    page.locator("#diagInput").fill("task status -Id iam-expiry-cleanup")
    page.locator("#diagInput").press("Enter")
    expect(page.locator("#diagProgress")).to_be_visible()
    expect(page.locator("#diagProgress")).to_be_hidden()
    expect(page.locator("#diagOutput")).to_contain_text("fixture-complete")
    page.close()


def verify_admin(browser):
    # Real local management runtime, not an injected mock source.
    with tempfile.TemporaryDirectory() as state:
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port=sock.getsockname()[1]
        origin=f"http://127.0.0.1:{port}"
        env=dict(os.environ, CLUSTER_ADMIN_STATE_DIR=state, CLUSTER_ADMIN_ORIGIN=origin, CLUSTER_ADMIN_HOST="0.0.0.0")
        env.pop("CLUSTER_ADMIN_PASSWORD",None)
        env["CLUSTER_ADMIN_PASSWORD_HASH"]=subprocess.check_output(["node","scripts/admin-password.mjs"],input=b"test-password-value").decode().strip()
        process=subprocess.Popen(["node","backend/admin.mjs","--web",str(port)],env=env,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)
        try:
            for _ in range(100):
                try:
                    with urllib.request.urlopen(origin,timeout=0.5) as response:
                        if response.status==200:
                            break
                except OSError:
                    if process.poll() is not None:
                        raise AssertionError("Local admin failed to start: "+process.stderr.read().decode(errors="replace"))
                    time.sleep(0.05)
            else:
                raise AssertionError("Local admin not ready")
            context=browser.new_context(viewport={"width":390,"height":820})
            page=context.new_page()
            errors=[]
            page.on("pageerror",lambda error:errors.append(str(error)))
            assert page.goto(origin+ROUTE+"diagnosis/").status==200
            batch(page,["system api list -Id system.api.available"])
            output=page.locator("#diagOutput")
            expect(output).to_contain_text("ADMIN_LOGIN_REQUIRED")
            batch(page,['/admin "do-not-retain"'])
            expect(output).to_contain_text("INVALID_CREDENTIALS")
            expect(output).not_to_contain_text("do-not-retain")
            editor=page.locator("#diagInput")
            editor.press("ArrowUp")
            expect(editor).not_to_contain_text("do-not-retain")
            batch(page,['/admin "test-password-value"',"system api list -Id system.api.available"])
            expect(output).to_contain_text('"status": "authenticated"')
            expect(output).to_contain_text('"role": "admin"')
            expect(output).to_contain_text('"mode": "administrator"')
            expect(output).to_contain_text('"status": "active"')
            editor.press("ArrowUp")
            expect(editor).to_have_text("system api list -Id system.api.available")
            batch(page,["system api identity set -Id system.api.available -Type mapi -Revision 0 -Confirm"])
            expect(page.locator("#diagOutput")).to_contain_text('"identity": "mapi"')
            batch(page,["system api identity reset -Id system.api.available -Revision 1 -Confirm"])
            expect(page.locator("#diagOutput")).to_contain_text('"revision": 2')
            batch(page,["database cluster list","database node list","database provider describe -Id neon","database topology status","database backup maintenance plan","system api describe -Id database.node.register -Full"])
            expect(output).to_contain_text('"id": "DB01"')
            expect(output).to_contain_text('"id": "DB02"')
            expect(output).to_contain_text('"id": "DB03"')
            expect(output).to_contain_text("database.node.register")
            expect(output).to_contain_text('"mode": "single-writer"')
            expect(output).to_contain_text('"fullBackupDue": false')
            batch(page,["parameter list -Module database","parameter set -Id database.routing.maxActive -Value 16 -Revision 0 -Confirm","database routing status"])
            expect(output).to_contain_text("database.routing.maxActive")
            expect(output).to_contain_text('"maxActive": 16')
            batch(page,["/logout","system api list -Id system.api.available"])
            expect(output).to_contain_text('"status": "signed-out"')
            assert output.inner_text().count("ADMIN_LOGIN_REQUIRED")==2
            batch(page,['/admin "test-password-value"',"system api list -Id system.api.available"])
            assert output.inner_text().count('"status": "authenticated"')==2
            assert not errors,errors
            context.close()
        finally:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


if __name__=="__main__":
    server=ThreadingHTTPServer(("127.0.0.1",0),Handler)
    Thread(target=server.serve_forever,daemon=True).start()
    try:
        with sync_playwright() as p:
            browser=p.chromium.launch(executable_path=os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE"))
            origin=f"http://127.0.0.1:{server.server_port}"
            for width in (1280,390,320):
                verify(browser,origin,width)
            verify_source(browser,origin)
            verify_admin(browser)
            browser.close()
    finally:
        server.shutdown()
