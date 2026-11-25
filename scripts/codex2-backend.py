#!/usr/bin/env python3
"""Start the local DIY backend on demand without installing a managed release."""

import fcntl
import os
from pathlib import Path
import socket
import subprocess
import sys
import time


def listening(path):
    with socket.socket(socket.AF_UNIX) as connection:
        connection.settimeout(0.2)
        try:
            connection.connect(str(path))
            return True
        except (OSError, TimeoutError):
            return False


def ensure_backend(binary, socket_path, home):
    home = Path(home).resolve()
    socket_path = Path(socket_path)
    if listening(socket_path):
        return
    if not Path(binary).is_file() or not os.access(binary, os.X_OK):
        raise RuntimeError(f"Codex2 backend executable is missing: {binary}")
    host = Path(binary).resolve().with_name("codex-code-mode-host")
    if not host.is_file() or not os.access(host, os.X_OK):
        raise RuntimeError(
            f"Codex2 Code Mode host is missing: {host}; "
            "run python3.11 scripts/build-codex2.py from the DIY checkout"
        )
    runtime = home / "app-server-daemon"
    runtime.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (runtime / "codex2-launch.lock").open("a") as lock:
        os.chmod(lock.name, 0o600)
        fcntl.flock(lock, fcntl.LOCK_EX)
        if listening(socket_path):
            return
        log_path = runtime / "codex2.log"
        with log_path.open("ab") as output:
            os.chmod(log_path, 0o600)
            environment = dict(os.environ, CODEX_HOME=str(home))
            process = subprocess.Popen(
                [str(binary), "app-server", "--listen", f"unix://{socket_path}"],
                stdin=subprocess.DEVNULL, stdout=output, stderr=output,
                start_new_session=True, env=environment,
            )
        try:
            for _ in range(200):
                if process.poll() is not None:
                    raise RuntimeError(f"Codex2 backend exited during startup; see {log_path}")
                if listening(socket_path):
                    return
                time.sleep(0.05)
            raise RuntimeError(f"Codex2 backend did not become ready; see {log_path}")
        except BaseException:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
            raise


if __name__ == "__main__":
    try:
        ensure_backend(sys.argv[1], sys.argv[2], os.environ["CODEX_HOME"])
    except (OSError, RuntimeError, KeyError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
