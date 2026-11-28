#!/usr/bin/env python3
"""Build the DIY CLI, Web UI, and required Code Mode companion together (Python 3.11+)."""

import os
from pathlib import Path
import subprocess


def main():
    root = Path(__file__).resolve().parent.parent
    os.environ["CODEX_REPO_ROOT"] = str(root)
    from codex_package.targets import TARGET_SPECS
    from codex_package.v8 import resolve_codex_v8_cargo_env

    environment = dict(os.environ)
    environment.setdefault("CARGO_TARGET_DIR", str(Path.home() / ".cache/codex-target"))
    rust_info = subprocess.check_output(["rustc", "-vV"], text=True, cwd=root / "codex-rs")
    target = environment.get("CARGO_BUILD_TARGET") or next(line.removeprefix("host: ") for line in rust_info.splitlines() if line.startswith("host: "))
    environment.update(resolve_codex_v8_cargo_env(
        TARGET_SPECS[target], cache_root=Path.home() / ".cache/codex2-build",
    ))
    subprocess.run([
        "cargo", "build", "--manifest-path", str(root / "codex-rs/Cargo.toml"),
        "-p", "codex-cli", "-p", "codex-web-ui", "-p", "codex-code-mode-host",
        "--bin", "codex", "--bin", "codex-web", "--bin", "codex-code-mode-host",
        "-j", environment.get("CARGO_BUILD_JOBS", "1"),
    ], env=environment, cwd=root / "codex-rs", check=True)


if __name__ == "__main__":
    main()
