"""Build only public Cluster Code assets."""
from pathlib import Path
import shutil

ROOT = Path(__file__).resolve().parent
OUT = ROOT / "dist"


def build():
    if OUT.exists():
        shutil.rmtree(OUT)
    (OUT / "ui").mkdir(parents=True)
    shutil.copyfile(ROOT / "index.html", OUT / "index.html")
    for route in ("log", "supplier"):
        (OUT / route).mkdir()
        shutil.copyfile(ROOT / route / "index.html", OUT / route / "index.html")
    for path in sorted((ROOT / "ui").iterdir()):
        if path.is_file() and not path.is_symlink() and path.suffix in {".mjs", ".css"}:
            shutil.copyfile(path, OUT / "ui" / path.name)
    (OUT / ".nojekyll").touch()


if __name__ == "__main__":
    build()
