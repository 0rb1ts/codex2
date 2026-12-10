import json
from pathlib import Path
import tempfile
import unittest

from benchmark_swe_support import apply_patch, candidate_patch, copy_source, run_tests


class BenchmarkSweSupportTests(unittest.TestCase):
    def test_new_nested_file_replays_without_a_preceding_deletion(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            base = root / "base"
            (base / "tests").mkdir(parents=True)
            candidate = root / "candidate"
            copy_source(base, candidate)
            (candidate / "tests/test_regression.py").write_text("assert True\n")
            patch, _ = candidate_patch(base, candidate)
            self.assertIn("new file mode 100644", patch)
            target = root / "target"
            copy_source(base, target)
            apply_patch(target, patch)
            self.assertEqual((target / "tests/test_regression.py").read_text(), "assert True\n")

    def test_candidate_patch_replays_changes_additions_and_removals(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            base = root / "base"
            base.mkdir()
            (base / "module.py").write_text("def answer():\n    return 0\n")
            (base / "obsolete.py").write_text("old = True\n")
            candidate = root / "candidate"
            copy_source(base, candidate)
            (candidate / "module.py").write_text("def answer():\n    return 42\n")
            (candidate / "obsolete.py").unlink()
            (candidate / "test_module.py").write_text("from module import answer\nassert answer() == 42\n")
            (candidate / "BENCHMARK_TASK.md").write_text("Private harness metadata\n")
            patch, files = candidate_patch(base, candidate)
            target = root / "target"
            copy_source(base, target)
            apply_patch(target, patch)
            self.assertEqual((target / "module.py").read_text(), (candidate / "module.py").read_text())
            self.assertEqual((target / "test_module.py").read_text(), (candidate / "test_module.py").read_text())
            self.assertFalse((target / "obsolete.py").exists())
            self.assertNotIn("BENCHMARK_TASK.md", files)

    def test_successful_process_with_no_required_tests_is_not_a_pass(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "bin").mkdir()
            (root / "bin/test").write_text("print('tests finished: 0 passed')\n")
            row = {"instance_id": "fixture", "test_patch": "+++ b/test_module.py\n", "FAIL_TO_PASS": json.dumps(["test_regression"]), "PASS_TO_PASS": json.dumps(["test_existing"])}
            result = run_tests(root, row, root / "test.log")
            self.assertEqual(result["exit_code"], 0)
            self.assertFalse(result["resolved"])
            self.assertEqual(set(result["missing"]), {"test_regression", "test_existing"})


if __name__ == "__main__":
    unittest.main()
