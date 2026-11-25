#!/usr/bin/env python3
"""Recover missing-host activity from raw DIY rollouts while its backend is stopped."""

import argparse
from datetime import datetime
import fcntl
import json
import os
from pathlib import Path
import shutil
import socket


def recovery_events(records):
    completed = {
        row["payload"]["item"]["id"] for row in records
        if row.get("type") == "event_msg" and row["payload"].get("type") == "item_completed"
    }
    thread_id = records[0]["payload"]["id"]
    closed_turns = {
        row["payload"].get("turn_id") for row in records
        if row.get("type") == "event_msg" and row["payload"].get("type") in {"task_complete", "turn_complete", "turn_aborted"}
    }
    calls = {}
    events = []
    for row in records:
        if row.get("type") != "response_item":
            continue
        item = row["payload"]
        call_id = item.get("call_id")
        if item.get("type") == "custom_tool_call" and item.get("name") == "exec" and not item.get("namespace"):
            calls[call_id] = row
        if item.get("type") != "custom_tool_call_output" or call_id not in calls or call_id in completed:
            continue
        error = item.get("output")
        turn_id = item.get("internal_chat_message_metadata_passthrough", {}).get("turn_id")
        if not isinstance(error, str) or not error.startswith("failed to spawn code-mode host ") or turn_id not in closed_turns:
            continue
        started_at = int(datetime.fromisoformat(calls[call_id]["timestamp"].replace("Z", "+00:00")).timestamp() * 1000)
        completed_at = int(datetime.fromisoformat(row["timestamp"].replace("Z", "+00:00")).timestamp() * 1000)
        events.append({
            "timestamp": row["timestamp"], "type": "event_msg", "payload": {
                "type": "item_completed", "thread_id": thread_id, "turn_id": turn_id,
                "started_at_ms": started_at, "completed_at_ms": completed_at,
                "item": {"type": "DynamicToolCall", "id": call_id, "executed_internally": True, "namespace": "code_mode", "tool": "exec",
                         "arguments": {"code": calls[call_id]["payload"]["input"]},
                         "status": "failed", "success": False, "error": error,
                         "content_items": [{"type": "inputText", "text": error}]},
            },
        })
        completed.add(call_id)
    next_ordinal = max(row["ordinal"] for row in records) + 1
    for event in events:
        event["ordinal"] = next_ordinal
        next_ordinal += 1
    return events


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("rollout", type=Path)
    parser.add_argument("--home", type=Path, default=Path.home() / ".codex2")
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    home = args.home.resolve()
    rollout = args.rollout.resolve()
    if home == (Path.home() / ".codex").resolve() or not rollout.is_relative_to(home / "sessions"):
        raise RuntimeError("Recovery only supports isolated DIY session history")
    lock_path = home / "app-server-daemon/codex2-launch.lock"
    with lock_path.open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        socket_path = os.environ.get("CODEX2_SOCKET", str(home / "app-server-control/app-server-control.sock"))
        with socket.socket(socket.AF_UNIX) as connection:
            try:
                connection.connect(socket_path)
            except OSError:
                pass
            else:
                if args.apply:
                    raise RuntimeError("Stop the DIY backend before recovering its history")
        with rollout.open("r+b") as source:
            fcntl.flock(source, fcntl.LOCK_EX | fcntl.LOCK_NB)
            original = source.read()
            if not original.endswith(b"\n"):
                raise RuntimeError("Refusing recovery of a partial rollout")
            records = [json.loads(line) for line in original.splitlines() if line.strip()]
            events = recovery_events(records)
            print(f"{len(events)} missing Code Mode errors{' to recover' if args.apply else ' found (dry run)'}")
            if not args.apply or not events:
                return
            backup_dir = home / "backups/code-mode-activity"
            backup_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
            backup = backup_dir / rollout.name
            if backup.exists():
                raise RuntimeError(f"Backup already exists: {backup}")
            shutil.copy2(rollout, backup)
            source.write(b"".join((json.dumps(event, ensure_ascii=True) + "\n").encode() for event in events))
            source.flush()
            os.fsync(source.fileno())
            print(f"Backup: {backup}")


if __name__ == "__main__":
    main()
