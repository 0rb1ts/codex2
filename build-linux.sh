#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

export PATH="$HOME/.cargo/bin:$PATH"
export CARGO_NET_GIT_FETCH_WITH_CLI=true
export LIBCLANG_PATH="${LIBCLANG_PATH:-/usr/lib/llvm-14/lib}"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cache/codex-target}"

cd "$root/codex-rs"

has_release=0
has_jobs=0
for arg in "$@"; do
  case "$arg" in
    --release) has_release=1 ;;
    -j|--jobs|-j*) has_jobs=1 ;;
  esac
done

jobs=()
if [ "$has_release" = 1 ] && [ "$has_jobs" = 0 ]; then
  jobs=(-j 2)
fi

exec cargo build -p codex-cli --bin codex "${jobs[@]}" "$@"
