<p align="center"><strong>Codex2</strong> is a local-first Codex fork with a separate CLI home, a standalone browser UI and a programmable workflow workbench.</p>

> This repository is an independent fork, not the official OpenAI Codex distribution.
> The official installers and packages (`codex`, `@openai/codex`) do **not** include
> the `codex2`, `codex2-web` or `codex-design` features described here.
> Upstream project: <https://github.com/openai/codex>.

## What is in this fork

| Entry point | Purpose | State |
| --- | --- | --- |
| `codex2` | CLI/TUI with the fork's task graph, preferences and agent features | `~/.codex2` |
| `codex2-web` / `codex-web` | Browser UI for sessions, subagents, MCP, settings and approvals | shares the Codex2 app-server |
| `codex-design` | Workflow workbench: shared canvas, one designer or optional team, source IDE, runnable and persistent event-driven instances | `~/.codex2/design` |

Cargo itself is used normally. Only Codex state is isolated: this fork must not
write to or share sessions with the official `~/.codex` home.

## Build

Requirements: Rust toolchain, Python 3.11+, Node.js 24+ for Codex Design, and the
system libraries listed in [docs/install.md](docs/install.md).

Build the Codex2 CLI, Web host and Code Mode host together:

```sh
LIBCLANG_PATH=/usr/lib/llvm-14/lib python3.11 scripts/build-codex2.py
```

For a CLI-only debug build, use the existing helper:

```sh
./build-linux.sh -j 2
```

The debug CLI is written to `~/.cache/codex-target/debug/codex`. The Web binary
is written to `codex-rs/target/debug/codex-web` unless `CARGO_TARGET_DIR` is set.
Neither command installs or replaces the system `codex`.

## Isolated Codex2 home

Initialize a separate home once. This copies configuration, credentials, skills,
rules and prompts, but deliberately does not copy sessions or runtime state:

```sh
python3 scripts/init-codex2.py
install -D -m 644 scripts/codex2-env.sh "$HOME/.local/share/codex2/env.sh"
install -D -m 644 scripts/codex2-backend.py "$HOME/.local/share/codex2/backend.py"
```

The launchers use `~/.codex2`, an independent control socket and an independent
Web state directory. See [docs/codex2-isolation.md](docs/codex2-isolation.md) for
the launcher contract, environment variables and recovery details.

## Run

Start the isolated backend, then the browser UI:

```sh
source "$HOME/.local/share/codex2/env.sh"
"$CODEX2_BACKEND_BIN" app-server daemon start
./run-web-ui.sh --port 4178
```

`codex-web` can serve the page without a backend, but session actions need the
Codex2 app-server socket. It does not install, start or update an official
daemon. Once both launchers are installed, use:

```sh
codex2
codex2 web --port 4178
```

Codex Design is a separate workbench and does not require the Web UI:

```sh
node codex-design/bin/codex-design.mjs
node codex-design/bin/codex-design.mjs list
codex-design run <template-id>
```

The default Design URL is <http://127.0.0.1:4180>. Templates and instances are
stored under `~/.codex2/design`; design teams and workers use the shared Codex2
backend. See [codex-design/README.md](codex-design/README.md) for the workflow,
canvas, team and instance model.

## Documentation

- [Codex2 home isolation](docs/codex2-isolation.md)
- [Codex Web UI](codex-rs/web-ui/README.md)
- [Codex Design](codex-design/README.md)
- [Upstream Codex documentation](https://developers.openai.com/codex)
- [Contributing](docs/contributing.md) and [installation notes](docs/install.md)

This repository is licensed under the [Apache-2.0 License](LICENSE).
