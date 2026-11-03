#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$root/codex-rs/target}"
cargo build --manifest-path "$root/codex-rs/Cargo.toml" -p codex-web-ui --bin codex-web -j "${CARGO_BUILD_JOBS:-2}"

runtime_dir="${XDG_CACHE_HOME:-$HOME/.cache}/codex-web-ui/bin"
mkdir -p "$runtime_dir"
runtime_temp="$(mktemp "$runtime_dir/codex-web.XXXXXX")"
trap 'rm -f -- "$runtime_temp"' EXIT
cp -- "$CARGO_TARGET_DIR/debug/codex-web" "$runtime_temp"
chmod 755 "$runtime_temp"
mv -f -- "$runtime_temp" "$runtime_dir/codex-web"
exec "$runtime_dir/codex-web" "$@"
