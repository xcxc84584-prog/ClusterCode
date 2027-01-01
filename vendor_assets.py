"""Shared browser-only allowlist for pinned Markdown libraries."""
import json
from pathlib import Path
ROOT = Path(__file__).resolve().parent
MODULES = ROOT / "node_modules"
MANIFEST = json.loads((ROOT / "config/public-vendor-assets.json").read_text())
ASSETS = {name: MODULES / source for name, source in MANIFEST["files"].items()}
ASSETS.update({"vendor/fonts/" + p.name: p for p in (MODULES / MANIFEST["fonts"]).glob("*.woff2") if p.is_file() and not p.is_symlink()})

ASSETS.update({"vendor/chunks/mermaid.esm.min/" + p.name: p for p in (MODULES / MANIFEST["mermaidChunks"]).glob("*.mjs") if p.is_file() and not p.is_symlink()})
