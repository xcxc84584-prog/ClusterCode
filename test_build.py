"""Ensure the independent Pages artifact contains only public static assets."""
import unittest
from build import build, ROOT, OUT
from vendor_assets import ASSETS as VENDOR


class PagesTest(unittest.TestCase):
    def test_assets(self):
        build()
        expected = {"index.html", "diagnosis/index.html", ".nojekyll"}
        expected.update(p.relative_to(ROOT).as_posix() for p in (ROOT / "ui").iterdir()
                        if p.is_file() and (p.suffix in {".mjs", ".css"} or p.name == "favicon.svg"))
        expected.update(p.relative_to(ROOT).as_posix() for p in (ROOT / "contracts/public").glob("*.mjs") if p.is_file())
        expected.update(p.relative_to(ROOT).as_posix() for p in (ROOT / "client").rglob("*.mjs") if p.is_file())
        expected.update(VENDOR)
        actual = {p.relative_to(OUT).as_posix() for p in OUT.rglob("*") if p.is_file()}
        self.assertEqual(actual, expected)
        for path in expected - {".nojekyll"}:
            artifact = (OUT / path).read_bytes()
            self.assertEqual(artifact, (VENDOR.get(path, ROOT / path)).read_bytes())
            if path in VENDOR:
                continue
            for fixture_marker in (b"mountFixture", b"Sub Agent 01", b"example.invalid", b"nextMessage(),role:'assistant',stopped"):
                self.assertNotIn(fixture_marker, artifact)


if __name__ == "__main__":
    unittest.main()
