"""Local static preview. No parent repository or third-party packages needed."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit
import argparse
from vendor_assets import ASSETS as VENDOR

ROOT = Path(__file__).resolve().parent
ROUTE = "/ClusterCode/"
TYPES = {".html": "text/html", ".css": "text/css", ".mjs": "text/javascript", ".svg": "image/svg+xml", ".js": "text/javascript", ".woff2": "font/woff2", ".txt": "text/plain"}
ASSETS = {"": ROOT / "index.html", "index.html": ROOT / "index.html"}
ASSETS.update({"diagnosis/": ROOT / "diagnosis" / "index.html", "diagnosis/index.html": ROOT / "diagnosis" / "index.html"})
ASSETS.update({"ui/" + p.name: p for p in (ROOT / "ui").iterdir()
               if (p.suffix in (".css", ".mjs") or p.name == "favicon.svg") and not p.is_symlink()})

ASSETS.update({"contracts/public/" + p.name: p for p in (ROOT / "contracts/public").glob("*.mjs") if p.is_file() and not p.is_symlink()})

ASSETS.update({p.relative_to(ROOT).as_posix(): p for p in (ROOT / "client").rglob("*.mjs") if p.is_file() and not p.is_symlink()})
ASSETS.update(VENDOR)

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        path = urlsplit(self.path).path
        if path in ("/", "/ClusterCode", "/cluster-code", "/cluster-code/", "/cluster%20code", "/cluster%20code/"):
            self.send_response(302)
            self.send_header("Location", ROUTE)
            self.end_headers()
            return
        if path in ("/diagnosis", "/diagnosis/", ROUTE + "diagnosis"):
            self.send_response(302)
            self.send_header("Location", ROUTE + "diagnosis/")
            self.end_headers()
            return
        asset = ASSETS.get(path[len(ROUTE):]) if path.startswith(ROUTE) else None
        if not asset:
            self.send_error(404)
            return
        data = asset.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", TYPES.get(asset.suffix, "text/plain") + "; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("port", nargs="?", type=int, default=8765)
    parser.add_argument("--bind", default="127.0.0.1")
    args = parser.parse_args()
    ThreadingHTTPServer((args.bind, args.port), Handler).serve_forever()
