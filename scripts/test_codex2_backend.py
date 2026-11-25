import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("backend", Path(__file__).with_name("codex2-backend.py"))
backend = importlib.util.module_from_spec(spec)
spec.loader.exec_module(backend)


class BackendTests(unittest.TestCase):
    def test_missing_or_non_executable_host_fails_before_starting_backend(self):
        with tempfile.TemporaryDirectory() as home:
            binary = Path(home) / "codex"
            binary.touch(mode=0o755)
            host = binary.with_name("codex-code-mode-host")
            with patch.object(backend, "listening", return_value=False), patch.object(backend.subprocess, "Popen") as spawn:
                with self.assertRaisesRegex(RuntimeError, "Code Mode host is missing"):
                    backend.ensure_backend(binary, Path(home) / "socket", home)
                host.touch(mode=0o644)
                with self.assertRaisesRegex(RuntimeError, "Code Mode host is missing"):
                    backend.ensure_backend(binary, Path(home) / "socket", home)
                spawn.assert_not_called()

    def test_reuses_existing_backend_without_starting_another_process(self):
        with patch.object(backend, "listening", return_value=True), patch.object(backend.subprocess, "Popen") as spawn:
            backend.ensure_backend("/not/installed/codex", "/not/installed/socket", "/not/installed/home")
            spawn.assert_not_called()


if __name__ == "__main__":
    unittest.main()
