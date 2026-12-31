"""Build only public Cluster Code assets."""
from pathlib import Path
import shutil
from vendor_assets import ASSETS as VENDOR

ROOT = Path(__file__).resolve().parent
OUT = ROOT / "dist"


def build():
    if OUT.exists():
        shutil.rmtree(OUT)
    (OUT / "ui").mkdir(parents=True)
    shutil.copyfile(ROOT / "index.html", OUT / "index.html")
    (OUT / "diagnosis").mkdir()
    shutil.copyfile(ROOT / "diagnosis" / "index.html", OUT / "diagnosis" / "index.html")
    for path in sorted((ROOT / "ui").iterdir()):
        if path.is_file() and not path.is_symlink() and (path.suffix in {".mjs", ".css"} or path.name == "favicon.svg"):
            shutil.copyfile(path, OUT / "ui" / path.name)
    (OUT / "contracts/public").mkdir(parents=True)
    for path in sorted((ROOT / "contracts/public").glob("*.mjs")):
        if path.is_file() and not path.is_symlink():
            shutil.copyfile(path, OUT / "contracts/public" / path.name)
    for path in sorted((ROOT / "client").rglob("*.mjs")):
        if path.is_file() and not path.is_symlink():
            target = OUT / path.relative_to(ROOT)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, target)
    for name, source in VENDOR.items():
        target = OUT / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)
    (OUT / ".nojekyll").touch()


if __name__ == "__main__":
    build()
