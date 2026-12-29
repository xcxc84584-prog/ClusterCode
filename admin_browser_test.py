"""Standalone management UI regression; fixture exists only in this test."""
from http.server import ThreadingHTTPServer
from threading import Thread
import os
from playwright.sync_api import expect, sync_playwright
from serve import Handler, ROUTE

FIXTURE = """
import {mountAdmin} from './admin.mjs';
let provider='a',enabled=true;
const iso=()=>new Date().toISOString();
const items=[{id:'compute',label:'Compute',metrics:[{id:'latency',label:'Latency'},{id:'requests',label:'Requests'}]}];
const source={
 async list(kind,query){
   window.lastQuery=query;
   const rows={
     services:[{id:'compute',label:'Compute',activeProviderId:provider,activeProviderName:provider==='a'?'Provider A':'Provider B',strategy:'manual',status:'ready',revision:1,candidates:[{id:'a',label:'Provider A',eligible:true},{id:'b',label:'Provider B',eligible:true}]}],
     providers:[{id:'a',label:'Provider A',region:'test',capabilities:['compute']}],
     users:[{id:'u',name:'<unsafe>',role:'member',enabled,revision:1,updatedAt:iso()}],
     logs:[{ts:iso(),level:'info',userId:'u',module:'test',event:'tested',summary:'safe summary'}]
   };
   return {rows:rows[kind],nextCursor:query.cursor?null:'page2'};
 },
 async catalog(){return {items}},
 async metrics(){return {unit:'ms',points:[{ts:new Date(Date.now()-10000).toISOString(),value:10},{ts:new Date(Date.now()-1000).toISOString(),value:25}]}},
 async summary(){return {rows:[{label:'Latency',average:12,latest:25,sampleCount:2,unit:'ms',observedAt:iso()}]}},
 async switchSupplier(request){if(request.expectedRevision!==1)throw Error();provider=request.providerId;return {applied:true}},
 async setUserEnabled(request){enabled=request.enabled;return {applied:true}}
};
mountAdmin({page:document.body.dataset.adminPage,source,confirmChange:()=>true});
"""

def verify(browser, origin, width):
    page=browser.new_page(viewport={"width":width,"height":850})
    errors=[]
    page.on("pageerror", lambda err: errors.append(str(err)))
    for route in ("log", "supplier"):
        response=page.goto(origin+ROUTE+route+"/")
        assert response.status==200
        expect(page.locator("h1")).to_have_text("日誌管理" if route=="log" else "供應商管理")
        expect(page.locator("#connectionStatus")).to_have_text("尚未連接管理服務")
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        if route=="supplier":
            expect(page.locator("#metricChart")).to_contain_text("尚無觀測資料")
            page.locator("#chartType").select_option("bar")
            assert page.locator(".bar").count()==0
        else:
            page.locator('[data-tab="logs"]').click()
            expect(page.locator("#logLevel")).to_be_visible()
    page.route("**/ui/admin-main.mjs",lambda route:route.fulfill(content_type="text/javascript",body=FIXTURE))
    page.goto(origin+ROUTE+"supplier/")
    expect(page.locator("#list-services")).to_contain_text("Provider A")
    expect(page.locator("#metricSummary")).to_contain_text("12 ms")
    page.locator("#chartType").select_option("bar")
    expect(page.locator("#metricChart .bar")).to_have_count(2)
    page.locator("#inspectionType").select_option("requests")
    page.locator("#inspectionRange").select_option("last5")
    expect(page.locator("#metricChart .bar")).to_have_count(2)
    page.locator("#candidate-0").select_option("b")
    page.locator('[data-switch="0"]').click()
    expect(page.locator("#list-services")).to_contain_text("Provider B")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    page.goto(origin+ROUTE+"log/")
    expect(page.locator("#list-users")).to_contain_text("<unsafe>")
    assert page.locator("unsafe").count()==0
    page.locator('[data-user-action="0"]').click()
    expect(page.locator("#list-users")).to_contain_text("已停用")
    page.locator('[data-next="users"]').click()
    expect(page.locator('[data-next="users"]')).to_be_disabled()
    page.locator('[data-user-logs="0"]').click()
    expect(page.locator("#list-logs")).to_contain_text("tested")
    assert page.evaluate("window.lastQuery.userId")== "u"
    page.locator("#logLevel").select_option("error")
    expect(page.locator("#list-logs")).to_contain_text("tested")
    assert page.evaluate("window.lastQuery.level")== "error"
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    assert not errors, errors
    page.close()

if __name__=="__main__":
    server=ThreadingHTTPServer(("127.0.0.1",0),Handler)
    Thread(target=server.serve_forever,daemon=True).start()
    try:
        with sync_playwright() as p:
            browser=p.chromium.launch(executable_path=os.environ.get("PLAYWRIGHT_CHROMIUM_EXECUTABLE"))
            for width in (1280,390,320):
                verify(browser,f"http://127.0.0.1:{server.server_port}",width)
            browser.close()
    finally:
        server.shutdown()
