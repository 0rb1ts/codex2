"""Checks for repo-scan region partitioning."""

from __future__ import annotations

import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parents[1] / "examples/ohagent-bench/helpers"))

from ohagent.gitx import GitRepo
from regions import build_regions


def git(root: Path, *args: str) -> str:
    return subprocess.check_output(["git", "-C", str(root), *args], text=True).strip()


class RegionTests(unittest.TestCase):
    def test_regions_are_source_only_non_overlapping_and_budgeted(self):
        with tempfile.TemporaryDirectory(prefix="ohagent-regions-") as directory:
            root = Path(directory)
            subprocess.run(["git", "init", "-q", str(root)], check=True)
            git(root, "config", "user.email", "bench@example.invalid")
            git(root, "config", "user.name", "Bench")
            (root / "src").mkdir()
            (root / "tests").mkdir()
            (root / "vendor").mkdir()
            (root / "src/a.c").write_text(
                "void a(void) {\n  char *p = 0;\n  p[0] = 1;\n}\n"
                "void b(void) {\n  memcpy(0, 0, 1);\n}\n"
                "void c(void) {\n  int x = 1;\n}\n",
                encoding="utf-8",
            )
            (root / "src/b.cpp").write_text(
                "void d() {\n  GetCallingTokenID();\n}\n",
                encoding="utf-8",
            )
            (root / "tests/test.c").write_text("void test() {}\n", encoding="utf-8")
            (root / "vendor/v.c").write_text("void vendor() {}\n", encoding="utf-8")
            git(root, "add", ".")
            git(root, "commit", "-qm", "initial")
            head = git(root, "rev-parse", "HEAD")

            result = build_regions(
                GitRepo(root),
                head,
                max_regions=10,
                max_files=10,
                max_investigators=2,
                max_region_lines=30,
                max_functions=2,
            )
            regions = result["regions"]
            self.assertTrue(regions)
            self.assertTrue(all(region["path"].startswith("src/") for region in regions))
            for path in {region["path"] for region in regions}:
                ranges = sorted(
                    (region["start"], region["end"])
                    for region in regions
                    if region["path"] == path
                )
                for left, right in zip(ranges, ranges[1:]):
                    self.assertLessEqual(left[1], right[0])
            for region in regions:
                self.assertGreaterEqual(region["steps"], 12)
                self.assertLessEqual(region["steps"], 40)
                self.assertIn(region["runs"], (1, 2))

    def test_oversized_functions_are_split_at_bounded_boundaries(self):
        with tempfile.TemporaryDirectory(prefix="ohagent-regions-split-") as directory:
            root = Path(directory)
            subprocess.run(["git", "init", "-q", str(root)], check=True)
            git(root, "config", "user.email", "bench@example.invalid")
            git(root, "config", "user.name", "Bench")
            (root / "src").mkdir()
            body = "\n".join(f"  x += {index};" for index in range(1, 240))
            (root / "src/huge.c").write_text(
                "int huge(void) {\n  int x = 0;\n" + body + "\n  return x;\n}\n",
                encoding="utf-8",
            )
            git(root, "add", ".")
            git(root, "commit", "-qm", "initial")
            head = git(root, "rev-parse", "HEAD")

            result = build_regions(
                GitRepo(root),
                head,
                max_regions=20,
                max_files=10,
                max_region_lines=80,
                max_functions=2,
                context_refs=0,
            )
            parts = [region for region in result["regions"] if region["path"] == "src/huge.c"]
            self.assertGreaterEqual(len(parts), 2)
            self.assertTrue(all(region["kind"] == "function-part" for region in parts))
            self.assertTrue(all(region["parts"] == len(parts) for region in parts))
            self.assertTrue(all(region["end"] - region["start"] + 1 <= 80 for region in parts))
            ordered = sorted(parts, key=lambda region: region["start"])
            for left, right in zip(ordered, ordered[1:]):
                self.assertLess(left["end"], right["start"])
                self.assertEqual(left["end"] + 1, right["start"])

    def test_selected_regions_receive_bounded_cross_file_caller_context(self):
        with tempfile.TemporaryDirectory(prefix="ohagent-regions-context-") as directory:
            root = Path(directory)
            subprocess.run(["git", "init", "-q", str(root)], check=True)
            git(root, "config", "user.email", "bench@example.invalid")
            git(root, "config", "user.name", "Bench")
            (root / "src").mkdir()
            (root / "src/a.c").write_text(
                "void target(void) {\n  int value = 1;\n}\n",
                encoding="utf-8",
            )
            (root / "src/caller.c").write_text(
                "void caller(void) {\n  target();\n}\n",
                encoding="utf-8",
            )
            (root / "src/caller2.c").write_text(
                "void caller2(void) {\n  target();\n}\n",
                encoding="utf-8",
            )
            git(root, "add", ".")
            git(root, "commit", "-qm", "initial")
            head = git(root, "rev-parse", "HEAD")

            result = build_regions(
                GitRepo(root),
                head,
                max_regions=10,
                max_files=10,
                max_region_lines=200,
                max_functions=2,
                context_refs=2,
                context_lines=2,
            )
            target = next(region for region in result["regions"] if region["path"] == "src/a.c")
            callers = target.get("context", {}).get("callers", [])
            self.assertTrue(callers)
            self.assertLessEqual(len(callers), 2)
            self.assertEqual({caller["symbol"] for caller in callers}, {"target"})
            self.assertEqual({caller["path"] for caller in callers}, {"src/caller.c", "src/caller2.c"})
            self.assertTrue(all("target();" in caller["snippet"] for caller in callers))

    def test_only_paths_restricts_the_scan_without_losing_regions(self):
        with tempfile.TemporaryDirectory(prefix="ohagent-regions-only-") as directory:
            root = Path(directory)
            subprocess.run(["git", "init", "-q", str(root)], check=True)
            git(root, "config", "user.email", "bench@example.invalid")
            git(root, "config", "user.name", "Bench")
            (root / "src").mkdir()
            (root / "src/a.c").write_text("void a(void) {\n  memcpy(0, 0, 1);\n}\n", encoding="utf-8")
            (root / "src/b.c").write_text("void b(void) {\n  GetCallingTokenID();\n}\n", encoding="utf-8")
            git(root, "add", ".")
            git(root, "commit", "-qm", "initial")
            head = git(root, "rev-parse", "HEAD")

            result = build_regions(
                GitRepo(root),
                head,
                max_regions=10,
                max_files=10,
                context_refs=0,
                only_paths=["src/a.c"],
            )
            self.assertTrue(result["regions"])
            self.assertEqual({region["path"] for region in result["regions"]}, {"src/a.c"})


if __name__ == "__main__":
    unittest.main()
