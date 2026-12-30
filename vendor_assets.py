"""Explicit browser-only allowlist for the locally pinned Markdown libraries."""
from pathlib import Path
ROOT = Path(__file__).resolve().parent
MODULES = ROOT / "node_modules"
ASSETS = {
    "vendor/marked.mjs": MODULES / "marked/lib/marked.esm.js",
    "vendor/purify.mjs": MODULES / "dompurify/dist/purify.es.mjs",
    "vendor/katex.mjs": MODULES / "katex/dist/katex.mjs",
    "vendor/katex.css": MODULES / "katex/dist/katex.min.css",
}
ASSETS.update({"vendor/fonts/" + p.name: p for p in (MODULES / "katex/dist/fonts").glob("*.woff2")})
ASSETS.update({"vendor/licenses/" + name + ".txt": MODULES / name / ("LICENSE.md" if name == "marked" else "LICENSE")
               for name in ("marked", "dompurify", "katex")})
