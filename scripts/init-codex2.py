#!/usr/bin/env python3
"""Copy settings, never conversation/runtime state, into an independent Codex home."""

import argparse
import os
from pathlib import Path
import shutil
import tempfile

import toml


FILES = ("auth.json", ".credentials.json", "AGENTS.md", "settings.json", "models.json")
DIRECTORIES = ("skills", "rules", "prompts", "agents")


def relocate(value, source, destination):
    if isinstance(value, dict):
        return {key: relocate(item, source, destination) for key, item in value.items()}
    if isinstance(value, list):
        return [relocate(item, source, destination) for item in value]
    if isinstance(value, str):
        for prefix in (str(source), "~/.codex"):
            if value == prefix or value.startswith(prefix + "/"):
                return str(destination) + value[len(prefix):]
    return value


def initialize(source, destination):
    source = source.expanduser().resolve()
    if not source.is_dir():
        raise FileNotFoundError(f"Source Codex home does not exist: {source}")
    destination = destination.expanduser().absolute()
    if destination.is_symlink() or destination.resolve() == source:
        raise ValueError("Codex2 home must not alias the original Codex home")
    if destination.exists():
        raise FileExistsError(f"Refusing to overwrite existing home: {destination}")
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".codex2-init-", dir=destination.parent) as temporary:
        staging = Path(temporary) / "home"
        staging.mkdir(mode=0o700)
        for name in FILES:
            path = source / name
            if path.is_file():
                shutil.copyfile(path, staging / name)
        for name in DIRECTORIES:
            if (source / name).is_dir():
                shutil.copytree(source / name, staging / name)
        config_path = source / "config.toml"
        config = toml.load(config_path) if config_path.is_file() else {}
        config = relocate(config, source, destination)
        config["sqlite_home"] = str(destination)
        config["log_dir"] = str(destination / "log")
        config["cli_auth_credentials_store"] = "file"
        for profile in config.get("profiles", {}).values():
            for key in ("sqlite_home", "log_dir", "cli_auth_credentials_store"):
                if key in profile:
                    profile[key] = config[key]
        with (staging / "config.toml").open("w", encoding="utf-8") as output:
            toml.dump(config, output)
        for path in staging.rglob("*"):
            mode = 0o700 if path.is_dir() or os.access(path, os.X_OK) else 0o600
            path.chmod(mode)
        staging.rename(destination)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=Path.home() / ".codex")
    parser.add_argument("--home", type=Path, default=Path.home() / ".codex2")
    options = parser.parse_args()
    initialize(options.source, options.home)
    print(f"Initialized {options.home}; sessions and runtime state were not copied.")


if __name__ == "__main__":
    main()
