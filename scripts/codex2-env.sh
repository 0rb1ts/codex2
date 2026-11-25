#!/usr/bin/env bash

export CODEX_HOME="${CODEX2_HOME:-$HOME/.codex2}"
if [ ! -d "$CODEX_HOME" ] || [ -L "$CODEX_HOME" ] || [ "$(realpath "$CODEX_HOME")" = "$(realpath -m "$HOME/.codex")" ]; then
  echo 'codex2 requires an independent home; initialize ~/.codex2 with scripts/init-codex2.py' >&2
  exit 1
fi
export CODEX_APP_SERVER_SOCKET="${CODEX2_SOCKET:-$CODEX_HOME/app-server-control/app-server-control.sock}"
export CODEX_WEB_UI_STATE_DIR="${CODEX2_WEB_STATE_DIR:-$CODEX_HOME/web-ui}"
export CODEX2_BACKEND_BIN="${CODEX2_BIN:-$HOME/.cache/codex-target/debug/codex}"

codex2_ensure_backend() {
  python3 "$HOME/.local/share/codex2/backend.py" "$CODEX2_BACKEND_BIN" "$CODEX_APP_SERVER_SOCKET"
}
