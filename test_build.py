"""Ensure the independent Pages artifact contains only public static assets."""
from pathlib import Path
import unittest
from build import build, ROOT, OUT


class PagesTest(unittest.TestCase):
    def test_assets(self):
        build()
        expected = {"index.html", ".nojekyll"}
        expected.update(p.relative_to(ROOT).as_posix() for p in (ROOT / "ui").iterdir()
                        if p.is_file() and p.suffix in {".mjs", ".css"})
        actual = {p.relative_to(OUT).as_posix() for p in OUT.rglob("*") if p.is_file()}
        self.assertEqual(actual, expected)
        for path in expected - {".nojekyll"}:
            self.assertEqual((OUT / path).read_bytes(), (ROOT / path).read_bytes())


if __name__ == "__main__":
    unittest.main()
