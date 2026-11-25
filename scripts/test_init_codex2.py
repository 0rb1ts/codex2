import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest import mock
import os
import subprocess

import toml


spec = importlib.util.spec_from_file_location("init_codex2", Path(__file__).with_name("init-codex2.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
backend_spec = importlib.util.spec_from_file_location("codex2_backend", Path(__file__).with_name("codex2-backend.py"))
backend = importlib.util.module_from_spec(backend_spec)
backend_spec.loader.exec_module(backend)


class HomeIsolationTests(unittest.TestCase):
    def test_launcher_ignores_inherited_official_paths(self):
        with tempfile.TemporaryDirectory() as temporary:
            (Path(temporary) / ".codex2").mkdir()
            script = Path(__file__).with_name("codex2-env.sh")
            environment = dict(os.environ, HOME=temporary, CODEX_HOME="/official",
                               CODEX_APP_SERVER_SOCKET="/official/socket", CODEX_WEB_UI_STATE_DIR="/official/web")
            for key in ("CODEX2_HOME", "CODEX2_SOCKET", "CODEX2_WEB_STATE_DIR"):
                environment.pop(key, None)
            result = subprocess.run(["bash", "-c", 'source "$1"; printf "%s\\n" "$CODEX_HOME" "$CODEX_APP_SERVER_SOCKET" "$CODEX_WEB_UI_STATE_DIR"', "bash", str(script)],
                                    env=environment, check=True, text=True, capture_output=True)
            self.assertEqual(result.stdout.splitlines(), [str(Path(temporary) / ".codex2"),
                str(Path(temporary) / ".codex2/app-server-control/app-server-control.sock"),
                str(Path(temporary) / ".codex2/web-ui")])

    def test_copy_is_private_independent_and_excludes_runtime(self):
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary) / "old"
            destination = Path(temporary) / "new"
            source.mkdir()
            (source / "auth.json").write_text('{"key":"example"}')
            (source / "config.toml").write_text(toml.dumps({
                "model_catalog_json": str(source / "models.json"),
                "sqlite_home": "/shared/database",
                "model": "example-model",
            }))
            for name in ("sessions", "skills", "app-server-control"):
                (source / name).mkdir()
                (source / name / "example").write_text("data")
            (source / "state_5.sqlite").write_text("database")
            module.initialize(source, destination)
            config = toml.load(destination / "config.toml")
            self.assertEqual(config["model_catalog_json"], str(destination / "models.json"))
            self.assertEqual(config["sqlite_home"], str(destination))
            self.assertEqual(config["model"], "example-model")
            self.assertFalse((destination / "sessions").exists())
            self.assertFalse((destination / "app-server-control").exists())
            self.assertFalse((destination / "state_5.sqlite").exists())
            self.assertTrue((destination / "skills/example").is_file())
            self.assertEqual((destination / "auth.json").stat().st_mode & 0o777, 0o600)
            (destination / "auth.json").write_text("changed")
            self.assertNotEqual((source / "auth.json").read_text(), "changed")
            with self.assertRaises(FileExistsError):
                module.initialize(source, destination)
            with self.assertRaises(ValueError):
                module.initialize(source, source)


class BackendLaunchTests(unittest.TestCase):
    def test_existing_socket_does_not_start_another_process(self):
        with mock.patch.object(backend, "listening", return_value=True), mock.patch.object(backend.subprocess, "Popen") as spawn:
            backend.ensure_backend("/not/needed", "/existing", "/temporary")
            spawn.assert_not_called()

    def test_new_backend_uses_isolated_home_and_no_model_request(self):
        with tempfile.TemporaryDirectory() as temporary:
            with mock.patch.object(backend, "listening", side_effect=[False, False, True]), mock.patch.object(backend.subprocess, "Popen") as spawn:
                spawn.return_value.poll.return_value = None
                backend.ensure_backend("/bin/true", "/test.sock", temporary)
                self.assertEqual(spawn.call_args.args[0], ["/bin/true", "app-server", "--listen", "unix:///test.sock"])
                self.assertEqual(spawn.call_args.kwargs["env"]["CODEX_HOME"], temporary)
                self.assertTrue(spawn.call_args.kwargs["start_new_session"])
                spawn.return_value.terminate.assert_not_called()

    def test_failed_start_does_not_leave_a_process(self):
        with tempfile.TemporaryDirectory() as temporary:
            with mock.patch.object(backend, "listening", return_value=False), mock.patch.object(backend.subprocess, "Popen") as spawn, mock.patch.object(backend.time, "sleep"):
                spawn.return_value.poll.return_value = None
                with self.assertRaises(RuntimeError):
                    backend.ensure_backend("/bin/true", "/test.sock", temporary)
                spawn.return_value.terminate.assert_called_once()
                spawn.return_value.wait.assert_called_once_with(timeout=5)


if __name__ == "__main__":
    unittest.main()
