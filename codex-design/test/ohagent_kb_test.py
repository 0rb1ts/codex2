"""Checks for the benchmark KB modes."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parents[1] / "examples/ohagent-bench/helpers"))

from ohagent.gitx import GitRepo
from kb import build_fix_kb, build_history_kb, build_oracle_kb


def git(root: Path, *args: str) -> str:
    return subprocess.check_output(["git", "-C", str(root), *args], text=True).strip()


def init_repo(root: Path) -> None:
    subprocess.run(["git", "init", "-q", str(root)], check=True)
    git(root, "config", "user.email", "bench@example.invalid")
    git(root, "config", "user.name", "Bench")


class KnowledgeBaseTests(unittest.TestCase):
    def test_history_kb_only_contains_ancestor_fixes(self):
        with tempfile.TemporaryDirectory(prefix="ohagent-kb-history-") as directory:
            root = Path(directory)
            init_repo(root)
            (root / "src").mkdir()
            (root / "src/source.c").write_text("void f() {\n  p->run();\n}\n", encoding="utf-8")
            git(root, "add", ".")
            git(root, "commit", "-qm", "initial")
            vulnerable = git(root, "rev-parse", "HEAD")

            before = build_history_kb(GitRepo(root), vulnerable, "src/source.c", max_commits=20)
            self.assertEqual(before["mode"], "history")
            self.assertEqual(before["records"], 0)

            (root / "src/source.c").write_text(
                "void f() {\n  if (!p) return;\n  p->run();\n}\n", encoding="utf-8"
            )
            git(root, "add", ".")
            git(root, "commit", "-qm", "fix: add null check (CVE-2024-0001)")
            fixed = git(root, "rev-parse", "HEAD")

            after = build_history_kb(GitRepo(root), fixed, "src/source.c", max_commits=20)
            self.assertEqual(after["records"], 1)
            self.assertEqual(after["entries"][0]["sha"], fixed)
            self.assertIn("CVE-2024-0001", after["entries"][0]["subject"])

    def test_oracle_kb_exposes_target_repair_metadata(self):
        with tempfile.TemporaryDirectory(prefix="ohagent-kb-oracle-") as directory:
            root = Path(directory)
            init_repo(root)
            (root / "src").mkdir()
            (root / "src/source.c").write_text("int x;\n", encoding="utf-8")
            git(root, "add", ".")
            git(root, "commit", "-qm", "initial")
            head = git(root, "rev-parse", "HEAD")

            control = root / "control"
            control.mkdir()
            cases = {
                "cases": [
                    {
                        "id": "demo",
                        "repo": "repo",
                        "path": "src/source.c",
                        "lines": [1, 1],
                        "commit": head,
                        "cwes": ["CWE-476"],
                        "fix": "f" * 40,
                        "note": "demo note",
                    }
                ]
            }
            (control / "cases.json").write_text(json.dumps(cases), encoding="utf-8")
            (control / "mapping.json").write_text(
                json.dumps(
                    {
                        "c001": {
                            "suite": "standard",
                            "id": "demo",
                            "casesFile": str(control / "cases.json"),
                        }
                    }
                ),
                encoding="utf-8",
            )
            kb = build_oracle_kb(
                GitRepo(root),
                head,
                "src/source.c",
                control=str(control),
                task_key="c001",
            )
            self.assertTrue(kb["oracle"])
            self.assertEqual(kb["entries"][0]["sha"], "f" * 40)
            self.assertEqual(kb["entries"][0]["introducing_commit"], head)
            self.assertEqual(kb["hints"][0]["cwes"], ["CWE-476"])
            self.assertTrue(kb["warnings"])

    def test_fix_kb_derives_l1_l2_l3_from_a_diff_without_a_vuln_name(self):
        with tempfile.TemporaryDirectory(prefix="ohagent-kb-fix-") as directory:
            root = Path(directory)
            init_repo(root)
            (root / "src").mkdir()
            (root / "src/source.c").write_text("void f() {\n  p->run();\n}\n", encoding="utf-8")
            git(root, "add", ".")
            git(root, "commit", "-qm", "initial")
            vulnerable = git(root, "rev-parse", "HEAD")

            (root / "src/source.c").write_text(
                "void f() {\n  if (!p) return;\n  p->run();\n}\n", encoding="utf-8"
            )
            git(root, "add", ".")
            git(root, "commit", "-qm", "modify code")
            fixed = git(root, "rev-parse", "HEAD")

            kb = build_fix_kb(
                GitRepo(root),
                vulnerable,
                "src/source.c",
                fix_commit=fixed,
            )
            self.assertEqual(kb["mode"], "fix")
            self.assertTrue(kb["assisted"])
            self.assertEqual(kb["fix_commit"], fixed)
            self.assertEqual(kb["fix_parent"], vulnerable)
            self.assertEqual(len(kb["hints"]), 1)
            hint = kb["hints"][0]
            self.assertEqual(hint["line"], 2)
            self.assertIn("CWE-476", hint["cwes"])
            self.assertEqual(hint["introducers"][0]["sha"], vulnerable)
            self.assertEqual(hint["levels"]["L1"]["line"], 2)
            self.assertEqual(hint["levels"]["L2"]["commits"][0], vulnerable)
            self.assertIn("CWE-476", hint["levels"]["L3"]["cwes"])


if __name__ == "__main__":
    unittest.main()
