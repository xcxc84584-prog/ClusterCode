"""Real Chromium IndexedDB, version reconstruction, cross-tab CAS and production UI."""
from http.server import ThreadingHTTPServer
from threading import Thread, Lock
from pathlib import Path
from urllib.parse import urlsplit, parse_qs, unquote
from datetime import datetime, timezone, timedelta
import hashlib, json, os, uuid
from playwright.sync_api import sync_playwright, expect
from serve import Handler, ROUTE


def _norm_rel(path: str) -> str:
    if path.startswith("virtual path/"):
        return path[13:].rstrip("/")
    if path.startswith("vp/"):
        return path[3:].rstrip("/")
    return path.lstrip("/").rstrip("/")


def _make_storage_server():
    lock = Lock()
    state = {
        "rows": {},        # rev -> dict
        "heads": {},       # rel -> rev (main)
        "branches": {},    # (rel, branchId) -> dict
        "devices": {},     # devId -> {deviceId, registeredSeq, revokedAt, tokenHash}
        "pointers": {},    # (devId, rel) -> dict
        "intents": {},     # rel -> dict
        "ops": {},         # opId -> dict
        "pointer_seq": 0,
        "get_counts": {},  # rel -> int
        "total_gets": 0,
        "tick": 0,
    }

    def _tok_hash(tok):
        return hashlib.sha256(tok.encode("utf-8")).hexdigest() if tok else None

    def _check_dev(dev_id, raw_tok):
        dev = state["devices"].get(dev_id)
        if not dev:
            return None, "DEVICE_UNREGISTERED"
        if dev.get("revokedAt"):
            return None, "DEVICE_REVOKED"
        if dev.get("tokenHash") and _tok_hash(raw_tok) != dev["tokenHash"]:
            return None, "DEVICE_UNAUTHORIZED"
        return dev, None

    def _latest(rel):
        cands = []
        for r in state["rows"].values():
            if r["path"] != rel:
                continue
            br = state["branches"].get((rel, r["branchId"]))
            if br and br.get("state") != "active":
                continue
            cands.append(r)
        cands.sort(key=lambda r: (r["tick"], r["revision"]), reverse=True)
        return cands[0] if cands else None

    def _head_view(row):
        if not row:
            return None
        return {k: row[k] for k in ("revision", "hash", "size", "branchId", "tombstone", "contentHash", "committedAt") if k in row}

    def _resolve(dev_id, rel, raw_tok):
        dev, err = _check_dev(dev_id, raw_tok)
        if err:
            return {"state": err}, err
        ptr = state["pointers"].get((dev_id, rel))
        lat = _latest(rel)
        intent = state["intents"].get(rel)
        pending_op = state["ops"].get(intent["opId"]) if intent else None
        apply_intent = bool(
            intent and dev and dev["registeredSeq"] < intent["intentGeneration"]
            and intent["intentGeneration"] > (ptr["generation"] if ptr else 0)
            and pending_op and pending_op["state"] in ("committed", "pending_devices", "completed")
        )
        return {
            "state": "ok" if ptr else ("pending_intent" if apply_intent else "uninitialized"),
            "erased": False,
            "pointer": ptr,
            "latest": _head_view(lat),
            "pendingIntent": {
                "opId": intent["opId"], "opKind": intent["opKind"],
                "branchId": intent["targetBranch"], "revision": intent["targetRevision"],
                "intentGeneration": intent["intentGeneration"],
            } if apply_intent else None,
        }, None

    class StorageMockHandler(Handler):
        def log_message(self, *args):
            pass

        def _req_dev_tok(self):
            hdr = self.headers.get("X-CC-Device-Token")
            if hdr:
                return hdr
            ck = self.headers.get("Cookie", "")
            for part in ck.split(";"):
                if "=" in part:
                    k, v = part.strip().split("=", 1)
                    if k == "__Host-cc_device":
                        return v
            return None

        def _send_json(self, obj, status=200, extra_headers=None):
            data = json.dumps(obj).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            for k, v in (extra_headers or {}).items():
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            parsed = urlsplit(self.path)
            if parsed.path in (ROUTE, ROUTE + "index.html"):
                html = (Path(__file__).resolve().parent / "index.html").read_text("utf-8").replace("connect-src 'none'", "connect-src 'self'", 1).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(html)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(html)
                return
            if parsed.path == "/api/storage/usage":
                self._send_json({"totalBytes": 5_000_000_000, "usedBytes": 0, "reservedBytes": 0, "lruEnabled": True, "generation": state["pointer_seq"]})
                return
            if parsed.path == "/api/storage/block":
                qs = parse_qs(parsed.query)
                rel = _norm_rel(qs.get("path", [""])[0])
                rev = qs.get("revision", [None])[0]
                br = qs.get("branch", [None])[0]
                with lock:
                    state["total_gets"] += 1
                    state["get_counts"][rel] = state["get_counts"].get(rel, 0) + 1
                    if rev:
                        cand = state["rows"].get(rev)
                        row = cand if cand and cand["path"] == rel and (not br or cand["branchId"] == br) else None
                    elif br:
                        b = state["branches"].get((rel, br))
                        row = state["rows"].get(b["headRevision"]) if b and b.get("state") == "active" else None
                    else:
                        h = state["heads"].get(rel)
                        row = state["rows"].get(h) if h else None
                if not row:
                    self._send_json({"code": "NOT_FOUND"}, 404)
                    return
                raw = row["bytes"]
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(raw)))
                self.send_header("X-CC-Hash", row["hash"])
                self.send_header("X-CC-Revision", row["revision"])
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(raw)
                return
            super().do_GET()

        def do_POST(self):
            parsed = urlsplit(self.path)
            if not parsed.path.startswith("/api/storage/"):
                self.send_error(404)
                return
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length else b""
            raw_tok = self._req_dev_tok()
            route = parsed.path[len("/api/storage/"):]
            if route == "block":
                rel = _norm_rel(unquote(self.headers.get("X-CC-Path", "")))
                exp_hdr = self.headers.get("X-CC-Expected", "")
                expected = exp_hdr if exp_hdr else None
                op_id = self.headers.get("X-CC-Operation", str(uuid.uuid4()))
                h = self.headers.get("X-CC-Hash", "")
                branch_id = self.headers.get("X-CC-Branch") or "main"
                dev_id = self.headers.get("X-CC-Device") or None
                tombstone = self.headers.get("X-CC-Tombstone") == "1"
                content_hash = self.headers.get("X-CC-Content-Hash") or None
                crud_op = self.headers.get("X-CC-Crud-Op") or None
                if hashlib.sha256(raw).hexdigest() != h:
                    self._send_json({"code": "INVALID_REQUEST"}, 400)
                    return
                rev = hashlib.sha256(json.dumps([rel, op_id, expected, h, len(raw)], separators=(",", ":")).encode("utf-8")).hexdigest()
                with lock:
                    if dev_id:
                        _, err = _check_dev(dev_id, raw_tok)
                        if err:
                            self._send_json({"code": err}, 403)
                            return
                    br = state["branches"].get((rel, branch_id))
                    br_head = br["headRevision"] if br else (state["heads"].get(rel) if branch_id == "main" else None)
                    if crud_op == "11" and br_head is not None:
                        self._send_json({"code": "ALREADY_EXISTS"}, 409)
                        return
                    if br_head is None and branch_id != "main" and expected is not None:
                        if expected not in state["rows"]:
                            self._send_json({"code": "REVISION_CONFLICT"}, 409)
                            return
                    elif br_head != expected:
                        self._send_json({"code": "REVISION_CONFLICT"}, 409)
                        return
                    state["tick"] += 1
                    state["pointer_seq"] += 1
                    now_iso = datetime.now(timezone.utc).isoformat()
                    row = {
                        "path": rel, "revision": rev, "parent": expected, "hash": h, "size": len(raw),
                        "branchId": branch_id, "tombstone": tombstone, "contentHash": content_hash,
                        "committedAt": now_iso, "tick": state["tick"], "bytes": raw,
                    }
                    state["rows"][rev] = row
                    state["branches"][(rel, branch_id)] = {"branchId": branch_id, "headRevision": rev, "baseRevision": expected, "state": "active", "committedAt": now_iso}
                    if branch_id == "main":
                        state["heads"][rel] = rev
                    if dev_id:
                        state["pointers"][(dev_id, rel)] = {
                            "deviceId": dev_id, "path": rel, "branchId": branch_id,
                            "headRevision": rev, "baselineRevision": rev,
                            "generation": state["pointer_seq"], "accountIntentGeneration": 0,
                        }
                    seq = state["pointer_seq"]
                self._send_json({"state": "committed", "revision": rev, "hash": h, "size": len(raw), "branchId": branch_id, "committedAt": now_iso, "tombstone": tombstone, "pointerGeneration": seq})
                return
            body = json.loads(raw.decode("utf-8")) if raw else {}
            with lock:
                if route == "device/register":
                    dev_id = body["deviceId"]
                    supplied = body.get("deviceToken") or raw_tok
                    dev = state["devices"].get(dev_id)
                    if dev:
                        if dev.get("revokedAt"):
                            self._send_json({"code": "DEVICE_REVOKED"}, 403)
                            return
                        if dev.get("tokenHash") and _tok_hash(supplied) != dev["tokenHash"]:
                            self._send_json({"code": "DEVICE_UNAUTHORIZED"}, 403)
                            return
                        tok = supplied or uuid.uuid4().hex + uuid.uuid4().hex[:11]
                        if not dev.get("tokenHash"):
                            dev["tokenHash"] = _tok_hash(tok)
                        self._send_json({"state": "active", "deviceId": dev_id, "registeredSeq": dev["registeredSeq"], "deviceToken": tok})
                        return
                    tok = supplied or (uuid.uuid4().hex + uuid.uuid4().hex[:11])
                    dev = {"deviceId": dev_id, "registeredSeq": state["pointer_seq"], "revokedAt": None, "tokenHash": _tok_hash(tok)}
                    state["devices"][dev_id] = dev
                    self._send_json({"state": "active", "deviceId": dev_id, "registeredSeq": dev["registeredSeq"], "deviceToken": tok})
                    return
                if route == "head":
                    rel = _norm_rel(body["path"])
                    br = body.get("branchId")
                    dev_id = body.get("deviceId")
                    if br:
                        b = state["branches"].get((rel, br))
                        row = state["rows"].get(b["headRevision"]) if b and b.get("state") == "active" else None
                    else:
                        h = state["heads"].get(rel)
                        row = state["rows"].get(h) if h else None
                    out = {"head": _head_view(row)}
                    if dev_id:
                        res, err = _resolve(dev_id, rel, raw_tok)
                        if err:
                            self._send_json({"code": err}, 403)
                            return
                        out["pointer"] = res
                    self._send_json(out)
                    return
                if route == "file/branches":
                    rel = _norm_rel(body["path"])
                    inc = bool(body.get("includeArchived"))
                    items = [v for (p, _), v in state["branches"].items() if p == rel and (inc or v.get("state") == "active")]
                    self._send_json({"path": rel, "items": items})
                    return
                if route == "pointer/get":
                    rel = _norm_rel(body["path"])
                    scope = body.get("scope", "device")
                    if scope == "account":
                        lat = _latest(rel)
                        self._send_json({"scope": "account", "path": rel, "intent": state["intents"].get(rel), "latest": _head_view(lat), "newDeviceRule": "latest"})
                    else:
                        res, err = _resolve(body["deviceId"], rel, raw_tok)
                        if err:
                            self._send_json({"code": err}, 403)
                            return
                        self._send_json({"scope": "device", "deviceId": body["deviceId"], "path": rel, **res})
                    return
                if route in ("pointer/select", "pointer/reset"):
                    rel = _norm_rel(body["path"])
                    scope = body.get("scope", "device")
                    confirm = bool(body.get("confirm"))
                    op_kind = "reset" if route.endswith("reset") else "select"
                    dev_id = body.get("deviceId")
                    if scope == "device":
                        _, err = _check_dev(dev_id, raw_tok)
                        if err:
                            self._send_json({"code": err}, 403)
                            return
                    if not confirm:
                        lat = _latest(rel)
                        br_id = lat["branchId"] if op_kind == "reset" else body["branchId"]
                        if op_kind == "select":
                            br_row = state["branches"].get((rel, br_id))
                            if not br_row or br_row.get("state") != "active":
                                self._send_json({"code": "INVALID_BRANCH"}, 400)
                                return
                            rev_id = body.get("revision") or br_row["headRevision"]
                        else:
                            rev_id = lat["revision"]
                        plan_id = str(uuid.uuid4())
                        exp = (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()
                        state["ops"][plan_id] = {
                            "id": plan_id, "scope": scope, "opKind": op_kind, "path": rel,
                            "deviceId": dev_id, "targetBranch": br_id, "targetRevision": rev_id,
                            "state": "preview", "pendingDevices": [], "confirmedDevices": [], "failedDevices": [],
                        }
                        self._send_json({"state": "preview", "planId": plan_id, "confirmRequired": True, "expiresAt": exp, "preview": {"scope": scope, "opKind": op_kind, "path": rel, "targetBranch": br_id, "targetRevision": rev_id}})
                        return
                    plan_id = body.get("plan")
                    op = state["ops"].get(plan_id) if plan_id else None
                    if not op and scope == "device":
                        lat = _latest(rel)
                        br_id = lat["branchId"] if op_kind == "reset" else body["branchId"]
                        rev_id = lat["revision"] if op_kind == "reset" else (body.get("revision") or state["branches"][(rel, br_id)]["headRevision"])
                        plan_id = str(uuid.uuid4())
                        op = {"id": plan_id, "scope": "device", "opKind": op_kind, "path": rel, "deviceId": dev_id, "targetBranch": br_id, "targetRevision": rev_id, "state": "preview", "pendingDevices": [], "confirmedDevices": [], "failedDevices": []}
                        state["ops"][plan_id] = op
                    if not op:
                        self._send_json({"code": "UNKNOWN_POINTER_PLAN"}, 404)
                        return
                    if op["scope"] != scope or op["opKind"] != op_kind or op["path"] != rel or (scope == "device" and op["deviceId"] != dev_id):
                        self._send_json({"code": "STALE_POINTER_PLAN"}, 409)
                        return
                    if op_kind == "select":
                        if body.get("branchId") and body["branchId"] != op["targetBranch"]:
                            self._send_json({"code": "STALE_POINTER_PLAN"}, 409)
                            return
                        if body.get("revision") and body["revision"] != op["targetRevision"]:
                            self._send_json({"code": "STALE_POINTER_PLAN"}, 409)
                            return
                        br_row = state["branches"].get((rel, op["targetBranch"]))
                        if not br_row or br_row.get("state") != "active" or (not body.get("revision") and br_row["headRevision"] != op["targetRevision"]):
                            self._send_json({"code": "STALE_POINTER_PLAN"}, 409)
                            return
                    state["pointer_seq"] += 1
                    seq = state["pointer_seq"]
                    if scope == "device":
                        state["pointers"][(op["deviceId"], rel)] = {
                            "deviceId": op["deviceId"], "path": rel, "branchId": op["targetBranch"],
                            "headRevision": op["targetRevision"], "baselineRevision": op["targetRevision"],
                            "generation": seq, "accountIntentGeneration": 0,
                        }
                        op["state"] = "completed"
                        self._send_json({"opId": op["id"], "scope": "device", "branchId": op["targetBranch"], "revision": op["targetRevision"], "generation": seq, "state": "completed"})
                        return
                    pending = sorted(d["deviceId"] for d in state["devices"].values() if not d.get("revokedAt") and d["registeredSeq"] < seq)
                    op["intentGeneration"] = seq
                    op["pendingDevices"] = list(pending)
                    op["state"] = "pending_devices" if pending else "completed"
                    state["intents"][rel] = {"path": rel, "targetBranch": op["targetBranch"], "targetRevision": op["targetRevision"], "opKind": op["opKind"], "intentGeneration": seq, "opId": op["id"]}
                    self._send_json({"opId": op["id"], "scope": "account", "branchId": op["targetBranch"], "revision": op["targetRevision"], "intentGeneration": seq, "pendingDevices": pending, "confirmedDevices": [], "failedDevices": [], "newDeviceRule": "latest", "state": op["state"]})
                    return
                if route == "pointer/ack":
                    dev_id = body["deviceId"]
                    _, err = _check_dev(dev_id, raw_tok)
                    if err:
                        self._send_json({"code": err}, 403)
                        return
                    for item in body.get("ops", []):
                        op = state["ops"].get(item["opId"])
                        if not op or op["scope"] != "account" or op["state"] != "pending_devices" or dev_id not in op["pendingDevices"]:
                            continue
                        if item.get("applied"):
                            if ("branchId" in item and item["branchId"] != op["targetBranch"]) or ("revision" in item and item["revision"] != op["targetRevision"]):
                                self._send_json({"code": "INVALID_REQUEST", "reason": "ACK_TARGET_MISMATCH"}, 400)
                                return
                        op["pendingDevices"].remove(dev_id)
                        if item.get("failed"):
                            if dev_id not in op["failedDevices"]:
                                op["failedDevices"].append(dev_id)
                        else:
                            if dev_id not in op["confirmedDevices"]:
                                op["confirmedDevices"].append(dev_id)
                            ptr = state["pointers"].get((dev_id, op["path"]))
                            if item.get("applied") and op["intentGeneration"] > (ptr["generation"] if ptr else 0):
                                state["pointers"][(dev_id, op["path"])] = {
                                    "deviceId": dev_id, "path": op["path"],
                                    "branchId": op["targetBranch"],
                                    "headRevision": op["targetRevision"],
                                    "baselineRevision": op["targetRevision"],
                                    "generation": op["intentGeneration"],
                                    "accountIntentGeneration": op["intentGeneration"],
                                }
                        if not op["pendingDevices"]:
                            op["state"] = "completed"
                    rem = [{"opId": o["id"], "path": o["path"], "opKind": o["opKind"], "branchId": o["targetBranch"], "revision": o["targetRevision"], "intentGeneration": o["intentGeneration"]} for o in state["ops"].values() if o["state"] == "pending_devices" and dev_id in o["pendingDevices"]]
                    self._send_json({"state": "ok", "pendingOps": rem})
                    return
                if route == "file/delete/ack":
                    self._send_json({"pendingPaths": []})
                    return
            self._send_json({"code": "NOT_FOUND"}, 404)

    return ThreadingHTTPServer(("127.0.0.1", 0), StorageMockHandler), state, lock


server, storage_state, storage_lock = _make_storage_server()
Thread(target=server.serve_forever, daemon=True).start()
url = f"http://127.0.0.1:{server.server_port}{ROUTE}"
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
    # File-level conflict versions are canonical IndexedDB DAG branches, deduplicated across reopening.
    assert page.evaluate("""async()=>{
      const {createLocalStorageModel}=await import('./client/model/local-storage.mjs');
      const id='branch-test-'+crypto.randomUUID(),key='chat/r/messages/m',sibling='chat/r/messages/sibling',revision='b'.repeat(64);
      let m=await createLocalStorageModel(id);
      m.stage(key,{id:'m',text:'local'});
      m.stage(sibling,{id:'sibling',text:'keep'});
      await m.flush();
      if(!await m.preserveFileConflict(key,{revisionId:revision,value:{id:'m',text:'remote'}}))throw Error('branch missing');
      if(await m.preserveFileConflict(key,{revisionId:revision,value:{id:'m',text:'remote'}}))throw Error('duplicate branch');
      if((await m.readRecord(key)).value.text!=='local')throw Error('main overwritten');
      let globalErr=null;
      try{await m.branch('select','cloud-'+revision,{confirm:true});}catch(e){globalErr=e.code;}
      if(globalErr!=='FILE_SCOPE_REQUIRED')throw Error('expected FILE_SCOPE_REQUIRED, got '+globalErr);
      await m.close();m=await createLocalStorageModel(id);
      const fb=await m.fileBranches(key);
      if((await m.verify()).integrity!=='PASS'||!fb.branches.some(b=>b.branchId==='cloud-'+revision))throw Error('branch lost on reload');
      await m.selectFileBranch(key,'cloud-'+revision,{confirm:true});
      if((await m.readRecord(key)).value.text!=='remote')throw Error('branch not restorable');
      if((await m.readRecord(sibling)).value.text!=='keep')throw Error('sibling VP was modified');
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

    # Multi-profile Chromium A/B/C test using 100% real normal-user APIs (no manual X-CC-Branch or setFilePointer).
    acct_id = "11111111-1111-4111-8111-111111111111"
    ctx_a = browser.new_context()
    ctx_b = browser.new_context()
    ctx_c = browser.new_context()
    pa, pb, pc = ctx_a.new_page(), ctx_b.new_page(), ctx_c.new_page()
    for p in (pa, pb, pc):
        p.goto(url)
        expect(p.locator("#globalLoader")).not_to_be_visible()

    # Profile A writes m1 ("from-A"), m2 ("sibling-A"), m3 ("same-text") and flushes via real createRecordSync.
    res_a = pa.evaluate("""async(acctId)=>{
      const {createLocalStorageModel}=await import('./client/model/local-storage.mjs');
      const {createRecordSync}=await import('./client/model/record-sync.mjs');
      const {createCloudStorageClient}=await import('./client/model/cloud-storage.mjs');
      const cfg=()=>({localFlushMs:10000,localSnapshotEvery:512,storageSyncMaxParallelVPs:4,storageOutboxBaseMs:1,storageOutboxMaxRetries:3});
      const local=await createLocalStorageModel(acctId,{cloudEnabled:true,policy:cfg});
      local.stage('chat/r1/messages/m1',{id:'m1',text:'from-A'});
      local.stage('chat/r1/messages/m2',{id:'m2',text:'sibling-A'});
      local.stage('chat/r1/messages/m3',{id:'m3',text:'same-text'});
      await local.flush();
      const sync=await createRecordSync(acctId,local,{deviceId:'dev-a',policy:cfg});
      await sync.flush({manual:true});
      const outbox=(await local.recordOutbox()).length;
      const saved=await local.deviceIdentityGet();
      const cloud=createCloudStorageClient({identityId:acctId,deviceId:'dev-a',deviceToken:saved.deviceToken});
      const ptr=(await cloud.getPointer('vp/chat/r1/messages/m1',{scope:'device',deviceId:'dev-a'})).pointer;
      await sync.close();await local.close();
      return {outbox,branchId:ptr.branchId,rev:ptr.headRevision};
    }""", acct_id)
    assert res_a["outbox"] == 0 and res_a["branchId"] == "main", res_a

    # Profile B concurrently writes m1 ("from-B" -> auto-fork!) and m3 ("same-text" -> 111->001 dedup!).
    res_b = pb.evaluate("""async(acctId)=>{
      const {createLocalStorageModel}=await import('./client/model/local-storage.mjs');
      const {createRecordSync}=await import('./client/model/record-sync.mjs');
      const {createCloudStorageClient}=await import('./client/model/cloud-storage.mjs');
      const cfg=()=>({localFlushMs:10000,localSnapshotEvery:512,storageSyncMaxParallelVPs:4,storageOutboxBaseMs:1,storageOutboxMaxRetries:3});
      const local=await createLocalStorageModel(acctId,{cloudEnabled:true,policy:cfg});
      local.stage('chat/r1/messages/m1',{id:'m1',text:'from-B'});
      local.stage('chat/r1/messages/m3',{id:'m3',text:'same-text'});
      await local.flush();
      const sync=await createRecordSync(acctId,local,{deviceId:'dev-b',policy:cfg});
      await sync.flush({manual:true});
      const outbox=(await local.recordOutbox()).length;
      const saved=await local.deviceIdentityGet();
      const cloud=createCloudStorageClient({identityId:acctId,deviceId:'dev-b',deviceToken:saved.deviceToken});
      const m1Ptr=(await cloud.getPointer('vp/chat/r1/messages/m1',{scope:'device',deviceId:'dev-b'})).pointer;
      const m1Branches=(await cloud.listBranches('vp/chat/r1/messages/m1')).items.map(b=>b.branchId);
      const m3Branches=(await cloud.listBranches('vp/chat/r1/messages/m3')).items.map(b=>b.branchId);
      const localM1Branches=(await local.fileBranches('chat/r1/messages/m1')).branches.map(b=>b.branchId);
      const integrity=(await local.verify()).integrity;
      await sync.close();await local.close();
      return {outbox,m1Branch:m1Ptr.branchId,m1Branches,m3Branches,localM1Branches,integrity};
    }""", acct_id)
    assert res_b["outbox"] == 0 and res_b["m1Branch"].startswith("branch-dev-b-"), res_b
    assert "main" in res_b["m1Branches"] and res_b["m1Branch"] in res_b["m1Branches"], res_b
    assert res_b["m3Branches"] == ["main"], res_b
    assert res_b["integrity"] == "PASS", res_b

    # Verify Profile A still holds main while B holds its auto-forked branch.
    branch_a = pa.evaluate("""async(acctId)=>{
      const {createLocalStorageModel}=await import('./client/model/local-storage.mjs');
      const local=await createLocalStorageModel(acctId,{cloudEnabled:true});
      const ptr=await local.filePointer('chat/r1/messages/m1');
      await local.close();
      return ptr?.branchId??null;
    }""", acct_id)
    assert branch_a == "main", branch_a

    # Cold Profile C uses real syncC.pullRecord('chat/r1/messages/m1') -> gets "from-B"; m2 stays sparse (null).
    c_init = pc.evaluate("""async(acctId)=>{
      const {createLocalStorageModel}=await import('./client/model/local-storage.mjs');
      const {createRecordSync}=await import('./client/model/record-sync.mjs');
      const cfg=()=>({localFlushMs:10000,localSnapshotEvery:512,storageSyncMaxParallelVPs:4,storageOutboxBaseMs:1,storageOutboxMaxRetries:3});
      const local=await createLocalStorageModel(acctId,{cloudEnabled:true,policy:cfg});
      const sync=await createRecordSync(acctId,local,{deviceId:'dev-c',policy:cfg});
      const val=await sync.pullRecord('chat/r1/messages/m1');
      const m1Ptr=await local.filePointer('chat/r1/messages/m1');
      const m2Ptr=await local.filePointer('chat/r1/messages/m2');
      await sync.close();await local.close();
      return {text:val?.text??null,branchId:m1Ptr?.branchId??null,m2Sparse:m2Ptr===null};
    }""", acct_id)
    assert c_init["text"] == "from-B" and c_init["branchId"] == res_b["m1Branch"] and c_init["m2Sparse"], c_init

    # Revisit m1 on Profile C -> zero GET /api/storage/block requests (T32).
    with storage_lock:
        gets_before = storage_state["get_counts"].get("chat/r1/messages/m1", 0)
    revisit = pc.evaluate("""async(acctId)=>{
      const {createLocalStorageModel}=await import('./client/model/local-storage.mjs');
      const {createRecordSync}=await import('./client/model/record-sync.mjs');
      const cfg=()=>({localFlushMs:10000,localSnapshotEvery:512,storageSyncMaxParallelVPs:4,storageOutboxBaseMs:1,storageOutboxMaxRetries:3});
      const local=await createLocalStorageModel(acctId,{cloudEnabled:true,policy:cfg});
      const sync=await createRecordSync(acctId,local,{deviceId:'dev-c',policy:cfg});
      const val=await sync.pullRecord('chat/r1/messages/m1');
      await sync.close();await local.close();
      return {text:val?.text??null};
    }""", acct_id)
    with storage_lock:
        gets_after = storage_state["get_counts"].get("chat/r1/messages/m1", 0)
    assert revisit["text"] == "from-B" and gets_after == gets_before, (revisit, gets_before, gets_after)

    # Profile A makes 5 offline edits (localSeq >> cloudGeneration); Account preview (0 mutations) ->
    # mismatched confirm rejected -> valid confirm -> reconcilePointerIntents preserves edit #5 in local-*,
    # switches m1 to "from-B", clears superseded outbox, keeps m2="sibling-A", and passes verify().integrity === 'PASS'.
    acc_res = pa.evaluate("""async({acctId,targetBranch})=>{
      const {createLocalStorageModel}=await import('./client/model/local-storage.mjs');
      const {createCloudStorageClient}=await import('./client/model/cloud-storage.mjs');
      const {createRecordSync}=await import('./client/model/record-sync.mjs');
      const cfg=()=>({localFlushMs:10000,localSnapshotEvery:512,storageSyncMaxParallelVPs:4,storageOutboxBaseMs:1,storageOutboxMaxRetries:3});
      const local=await createLocalStorageModel(acctId,{cloudEnabled:true,policy:cfg});
      for(let i=1;i<=5;i++){
        local.stage('chat/r1/messages/m1',{id:'m1',text:'offline-A-'+i});
        await local.flush();
      }
      const saved=await local.deviceIdentityGet();
      const cloud=createCloudStorageClient({identityId:acctId,deviceId:'dev-a',deviceToken:saved.deviceToken});
      const prev=await cloud.selectPointer({path:'vp/chat/r1/messages/m1',branchId:targetBranch,scope:'account',confirm:false});
      const beforePtr=(await cloud.getPointer('vp/chat/r1/messages/m1',{scope:'device',deviceId:'dev-a'})).pointer;
      if(beforePtr.branchId!=='main')throw Error('preview mutated dev-a pointer');
      let mismatchCode=null;
      try{
        await cloud.selectPointer({path:'vp/chat/r1/messages/m2',branchId:targetBranch,scope:'account',plan:prev.planId,confirm:true});
      }catch(e){mismatchCode=e.code;}
      if(mismatchCode!=='STALE_POINTER_PLAN')throw Error('expected STALE_POINTER_PLAN on mismatched confirm, got '+mismatchCode);
      await cloud.selectPointer({path:'vp/chat/r1/messages/m1',branchId:targetBranch,scope:'account',plan:prev.planId,confirm:true,idempotencyKey:'browser-acc-1'});
      const sync=await createRecordSync(acctId,local,{deviceId:'dev-a',policy:cfg});
      await sync.reconcilePointerIntents();
      const m1Text=(await local.readRecord('chat/r1/messages/m1')).value.text;
      const m2Text=(await local.readRecord('chat/r1/messages/m2')).value.text;
      const outboxLeft=(await local.recordOutbox()).filter(e=>e.path==='virtual path/chat/r1/messages/m1').length;
      const branches=(await local.fileBranches('chat/r1/messages/m1')).branches.map(b=>b.branchId);
      const localPtr=await local.filePointer('chat/r1/messages/m1');
      const integrity=(await local.verify()).integrity;
      await sync.close();await local.close();
      return {m1Text,m2Text,outboxLeft,localBranch:localPtr.branchId,hasLocalPreserved:branches.some(b=>b.startsWith('local-')),previewState:prev.state,mismatchCode,integrity};
    }""", {"acctId": acct_id, "targetBranch": res_b["m1Branch"]})
    assert acc_res["previewState"] == "preview" and acc_res["mismatchCode"] == "STALE_POINTER_PLAN", acc_res
    assert acc_res["hasLocalPreserved"] and acc_res["m1Text"] == "from-B" and acc_res["m2Text"] == "sibling-A", acc_res
    assert acc_res["outboxLeft"] == 0 and acc_res["localBranch"] == res_b["m1Branch"] and acc_res["integrity"] == "PASS", acc_res
    for p in (pa, pb, pc):
        expect(p.locator("#workspaceProgress")).not_to_be_visible()
    ctx_a.close()
    ctx_b.close()
    ctx_c.close()
    browser.close()
server.shutdown()
print("Local storage browser regression passed.")

