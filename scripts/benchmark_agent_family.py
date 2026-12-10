import asyncio
import json
from pathlib import Path
import time


class AgentFamily:
    def __init__(self, home):
        self.home = Path(home)
        self.offsets = {}
        self.sessions = {}
        self.responses = {}
        self.contexts = {}

    def refresh(self):
        for path in (self.home / "sessions").rglob("*.jsonl"):
            with path.open("rb") as stream:
                stream.seek(self.offsets.get(path, 0))
                while True:
                    position = stream.tell()
                    line = stream.readline()
                    if not line.endswith(b"\n"):
                        self.offsets[path] = position
                        break
                    record = json.loads(line)
                    payload = record.get("payload", {})
                    if record["type"] == "session_meta":
                        self.sessions[payload["id"]] = payload
                    elif record["type"] == "token_usage_record":
                        identity = payload["response_id"]
                        previous = self.responses.setdefault(identity, payload)
                        if previous != payload:
                            raise ValueError("Conflicting native usage for response " + identity)
                    elif record["type"] == "turn_context":
                        self.contexts.setdefault(path, {})[payload.get("turn_id")] = {
                            key: payload.get(key) for key in ["model", "effort", "multi_agent_version"]
                        }
        return self

    def members(self, root):
        family = {root}
        while True:
            added = set()
            for identity, metadata in self.sessions.items():
                source = metadata.get("source", {})
                spawn = source.get("subagent", {}).get("thread_spawn", {}) if isinstance(source, dict) else {}
                if metadata.get("parent_thread_id") in family or spawn.get("parent_thread_id") in family or metadata.get("session_id") == root:
                    added.add(identity)
            if added <= family:
                return family
            family.update(added)

    def total_tokens(self, root):
        members = self.members(root)
        return sum(payload["usage"]["total_tokens"] for payload in self.responses.values() if payload["thread_id"] in members)

    def evidence(self, root):
        family = self.members(root)
        return {
            "root_thread_id": root,
            "thread_ids": sorted(family),
            "total_reported_tokens": self.total_tokens(root),
            "threads": [{"thread_id": identity, "parent_thread_id": self.sessions.get(identity, {}).get("parent_thread_id"), "agent_path": self.sessions.get(identity, {}).get("agent_path"), "tokens": sum(payload["usage"]["total_tokens"] for payload in self.responses.values() if payload["thread_id"] == identity)} for identity in sorted(family)],
            "turn_settings": {str(path.relative_to(self.home)): contexts for path, contexts in self.contexts.items() if any(str(path).endswith(identity + ".jsonl") for identity in family)},
        }


async def freeze_family(client, ledger, root, timeout=60):
    deadline = time.monotonic() + timeout
    stable = 0
    previous = set()
    interrupted = []
    maximum_active = 0
    while time.monotonic() < deadline:
        members = ledger.refresh().members(root)
        active = []
        for identity in sorted(members):
            try:
                result = await client.rpc("thread/read", {"threadId": identity, "includeTurns": True})
            except RuntimeError as error:
                if "thread not loaded" not in str(error).lower():
                    raise
                loaded = await client.rpc("thread/loaded/list", {})
                if loaded.get("nextCursor") or identity in loaded["data"]:
                    raise RuntimeError("Cannot prove native worker is idle: " + identity) from error
                continue
            active.extend((identity, turn["id"]) for turn in result["thread"].get("turns", []) if turn["status"] == "inProgress")
        maximum_active = max(maximum_active, len(active))
        for identity, turn in active:
            try:
                await client.rpc("turn/interrupt", {"threadId": identity, "turnId": turn})
                interrupted.append({"thread_id": identity, "turn_id": turn})
            except RuntimeError as error:
                if not any(marker in str(error).lower() for marker in ["no active turn", "not running", "already completed"]):
                    raise
        stable = stable + 1 if not active and members == previous else 0
        previous = members
        if stable >= 2:
            return {**ledger.refresh().evidence(root), "quiescent": True, "interrupted": interrupted, "active_at_freeze": maximum_active}
        await asyncio.sleep(0.5)
    raise RuntimeError("Cannot grade while native agent descendants might still write")
