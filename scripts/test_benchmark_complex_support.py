import tempfile
from pathlib import Path
import unittest

from benchmark_complex_support import apply_diff, assess, declared_interfaces, implementation_mask, initial_source, parse_junit, restore_declared_interfaces, restore_verifier


class ComplexBenchmarkTests(unittest.TestCase):
    def test_declared_contract_control_preserves_decorators_and_unlisted_code(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            original = root / "original"
            candidate = root / "candidate"
            original.mkdir()
            candidate.mkdir()
            (original / "module.py").write_text('class Record:\n    """record docs"""\n    @classmethod\n    def load(cls):\n        return 42\n    def other(self):\n        return 1\n\ndef value():\n    return 7\n')
            (candidate / "module.py").write_text('class Record:\n    """record docs"""\n    def other(self):\n        return 99\n')
            method = 'Path: `/testbed/module.py`\n```python\nclass Record:\n    @classmethod\n    def load(cls):\n        ...\n```\n'
            statement = method + method + 'Path: `/testbed/module.py`\n```python\ndef value():\n    ...\n```\n'
            self.assertEqual(declared_interfaces(statement), [("module.py", "Record.load"), ("module.py", "value")])
            task = {"original": original, "row": {"problem_statement": statement}}
            restore_declared_interfaces(task, candidate)
            namespace = {}
            exec((candidate / "module.py").read_text(), namespace)
            self.assertEqual(namespace["Record"].__doc__, "record docs")
            self.assertEqual(namespace["Record"].load(), 42)
            self.assertEqual(namespace["Record"]().other(), 99)
            self.assertEqual(namespace["value"](), 7)

    def test_corruption_and_hidden_test_overlap_restore_the_original_verifier(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            original = root / "original"
            (original / "tests").mkdir(parents=True)
            (original / "module.py").write_text("def value():\n    return 1\n")
            (original / "tests/test_hidden.py").write_text("def test_value():\n    assert True\n")
            patch = "diff --git a/module.py b/module.py\n--- a/module.py\n+++ b/module.py\n@@ -1,2 +1,2 @@\n def value():\n-    return 1\n+    pass\ndiff --git a/tests/test_hidden.py b/tests/test_hidden.py\n--- a/tests/test_hidden.py\n+++ b/tests/test_hidden.py\n@@ -1,2 +1,2 @@\n def test_value():\n-    assert True\n+    assert False\n"
            task = {"label": "feature", "original": original, "row": {"patch": patch, "FAIL_TO_PASS": ["tests/test_hidden.py"]}}
            candidate = root / "candidate"
            initial_source(task, candidate, public=False)
            self.assertIn("pass", (candidate / "module.py").read_text())
            self.assertFalse((candidate / "tests/test_hidden.py").exists())
            apply_diff(candidate, implementation_mask(task), reverse=True)
            restore_verifier(task, candidate)
            self.assertEqual((candidate / "module.py").read_text(), (original / "module.py").read_text())
            self.assertEqual((candidate / "tests/test_hidden.py").read_text(), (original / "tests/test_hidden.py").read_text())

    def test_junit_keeps_classes_parameters_and_failure_precedence(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "junit.xml"
            path.write_text('<testsuites><testsuite><testcase file="tests/test_module.py" classname="tests.test_module.TestRecord" name="test_value[中文 space]"><failure/></testcase><testcase file="tests/test_module.py" classname="tests.test_module.TestRecord" name="test_value[中文 space]"/><testcase file="tests/test_module.py" classname="tests.test_module" name="test_skipped"><skipped/></testcase></testsuite></testsuites>')
            parsed = parse_junit(path)
            self.assertEqual(parsed["tests/test_module.py::TestRecord::test_value[中文 space]"], "failed")
            self.assertEqual(parsed["tests/test_module.py::test_skipped"], "skipped")

    def test_missing_or_skipped_required_tests_cannot_pass(self):
        expected = {"f2p": ["test_new"], "p2p": ["test_old"]}
        result = {"reports": [{"exit_code": 0, "timed_out": False}], "observed": {"test_new": "passed", "test_old": "skipped"}}
        self.assertFalse(assess({"label": "pro"}, result, expected)["resolved"])
        result["observed"] = {}
        scored = assess({"label": "pro"}, result, expected)
        self.assertFalse(scored["resolved"])
        self.assertEqual(scored["missing"], ["test_new", "test_old"])

    def test_feature_file_gate_and_pro_explicit_test_lists_have_distinct_rules(self):
        expected = {"f2p": ["test_new"], "p2p": ["test_old"]}
        result = {"reports": [{"exit_code": 1, "timed_out": False}], "observed": {"test_new": "passed", "test_old": "passed", "ungraded_legacy_case": "failed"}}
        self.assertFalse(assess({"label": "feature"}, result, expected)["resolved"])
        self.assertTrue(assess({"label": "pro"}, result, expected)["resolved"])


if __name__ == "__main__":
    unittest.main()
