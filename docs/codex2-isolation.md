# Codex2 Home Isolation

`codex2` and `codex2-web` share `~/.codex2`, not the official CLI's `~/.codex`.
Cargo and its package/cache directories remain unchanged.

One-time initialization (Python 3 and the `toml` package are required):

```sh
python3 scripts/init-codex2.py
install -D -m 644 scripts/codex2-env.sh "$HOME/.local/share/codex2/env.sh"
install -D -m 644 scripts/codex2-backend.py "$HOME/.local/share/codex2/backend.py"
```

Both launchers must source the environment before invoking their binaries:

```sh
source "$HOME/.local/share/codex2/env.sh"
```

Before attaching to the default socket, they call `codex2_ensure_backend`.
It reuses a listening backend or launches the local DIY binary with the isolated
home. A launch lock prevents simultaneous TUI/Web starts from creating duplicate
servers. Help/version commands do not start a backend. Startup failure terminates
only the process created by that launch. This does not install or auto-update an
official daemon package; `CODEX2_BIN` selects the DIY backend executable.
The log is `~/.codex2/app-server-daemon/codex2.log`.

The initializer copies configuration, file-based credentials, model catalog,
skills, rules, prompts and agent definitions. It refuses to overwrite an existing
destination. It remaps configuration values referencing the original home and
sets private database, log and file-credential storage. It does not copy sessions,
history, memories, databases, writer locks, queues, sockets or daemon state.
Copied settings and credentials are independent files, not symlinks.

The launcher deliberately ignores inherited `CODEX_HOME`,
`CODEX_APP_SERVER_SOCKET` and `CODEX_WEB_UI_STATE_DIR`. Its defaults are:

```text
CODEX_HOME=~/.codex2
CODEX_APP_SERVER_SOCKET=~/.codex2/app-server-control/app-server-control.sock
CODEX_WEB_UI_STATE_DIR=~/.codex2/web-ui
```

Explicit alternative Codex2 paths use `CODEX2_HOME`, `CODEX2_SOCKET` and
`CODEX2_WEB_STATE_DIR`. Do not point these, or explicit `--remote`, `--socket`
and `--state-dir` arguments, back at official Codex state.
The home directory must already exist and must not alias `~/.codex`.

Already-running processes keep their original environment and connections.
Initialization does not restart or stop them. Quit an old Codex2 TUI/Web instance
and start a new one to use the independent home. Do not kill an official Codex
daemon just to activate this change. Old Codex2 sessions are intentionally not
visible in the new home.

## DIY Build And Tool Activity

### TUI Task Graph

Use `/graph` to open the current session's read-only task tree, including while
an agent is running. Search by title, node ID or status; select a node with the
arrow keys and press Enter to open its complete details in a scrollable pager.
Press `q` (the default pager close key) to return to the list, or Esc in the list
to close it. Select `Refresh` to fetch the latest graph.
The viewer loads all node pages and does not make model requests or inject text
into the conversation. The same graph is available from the Web UI.

For new sessions, enable the graph with `features.task_graph = true` in
`~/.codex2/config.toml`. Viewing an existing session does not enable or modify it.

### Tool Activity

The native V2 `collaboration.spawn_agent`, `send_message`, and `followup_task`
schemas retain the required encrypted-message annotation and model-catalog
parameter definitions. Changing these reserved tool schemas to advertise
`message.encrypted = false` was rejected by the model service, so that change
has been reverted. Code Mode messages and native responses explicitly declaring
`encrypted_function_args = []` remain supported as plaintext. Previously
persisted ciphertext is not decrypted or rewritten. Local mock tests validate
client transport and persistence, not a remote service's schema acceptance.

Use Python 3.11+ to build the CLI, Web UI and Code Mode host together:

```sh
LIBCLANG_PATH=/usr/lib/llvm-14/lib python3.11 scripts/build-codex2.py
```

The default target is `~/.cache/codex-target`, with one Cargo job unless
`CARGO_BUILD_JOBS` is set. The script reuses the package builder's pinned,
SHA-256-verified V8 artifacts, cached in `~/.cache/codex2-build`. It does not
install an official CLI or change either Codex home. `run-web-ui.sh` uses the
same build helper, retaining its existing `CARGO_TARGET_DIR` override.
The local backend launcher checks for the executable `codex-code-mode-host`
beside `codex` before starting a new backend.

Code Mode `exec` and `wait` publish standard tool activity with source/arguments,
output, duration and failure status. Their activity is persisted even if the
host fails to spawn or arguments cannot be parsed. They do not issue dynamic
tool execution requests to the Web client. Worked stays folded by default,
shows a failed-tool count, and retains nested tool details during updates.
Activity-load failures show their cause and an explicit retry control; background
prefetch does not repeatedly retry a failed load. Provider errors also remain in
the current transcript instead of appearing only in a temporary toast.

Older missing-host errors were stored only as model-facing raw tool outputs.
For those specific errors, an offline recovery helper appends missing canonical
activity records, without rewriting model messages or existing history. Inspect
first, stop the isolated backend and all DIY clients, then apply:

```sh
python3 scripts/recover-code-mode-errors.py ~/.codex2/sessions/.../rollout-....jsonl
python3 scripts/recover-code-mode-errors.py ~/.codex2/sessions/.../rollout-....jsonl --apply
```

Recovery refuses the official home, incomplete rollout records, and writes while
the DIY socket is listening. It only recovers closed turns with an exact known
missing-host error, skips existing canonical tool IDs, and backs up the rollout
under `~/.codex2/backups/code-mode-activity`. Restart the backend and reopen the
recovered session to materialize the appended activity into its derived history
index.

Local integration checks (fake HTTP/SSE provider, no paid model requests):

```sh
CODEX_ACTIVITY_SMOKE_BIN=~/.cache/codex-target/debug/codex \
  python3 -m unittest scripts/test_code_mode_activity_smoke.py -v
```
