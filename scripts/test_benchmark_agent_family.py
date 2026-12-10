import asyncio
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

from benchmark_agent_family import AgentFamily, freeze_family
from benchmark_complex_host import BudgetedClient, context_catalog
from benchmark_progress import ProgressGuard


def append(path, *records):
    with path.open("a") as stream:
        for record in records:
            stream.write(json.dumps(record) + "\n")


def usage(identity, owner, tokens):
    return {"type": "token_usage_record", "payload": {"response_id": identity, "thread_id": owner, "usage": {"input_tokens": tokens, "output_tokens": 0, "total_tokens": tokens}}}


class FamilyTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.sessions = self.root / "home/sessions"
        self.sessions.mkdir(parents=True)

    def metadata(self, identity, **fields):
        append(self.sessions / (identity + ".jsonl"), {"type": "session_meta", "payload": {"id": identity, "session_id": identity, **fields}})

    def test_recursive_discovery_and_fork_usage_dedup(self):
        self.metadata("root")
        self.metadata("child", source={"subagent": {"thread_spawn": {"parent_thread_id": "root"}}})
        self.metadata("grandchild", parent_thread_id="child")
        self.metadata("shared-session", session_id="root")
        self.metadata("unrelated")
        append(self.sessions / "root.jsonl", usage("parent-response", "root", 100))
        append(self.sessions / "child.jsonl", usage("parent-response", "root", 100), usage("child-response", "child", 70))
        append(self.sessions / "grandchild.jsonl", usage("grandchild-response", "grandchild", 30))
        append(self.sessions / "unrelated.jsonl", usage("unrelated-response", "unrelated", 900))
        family = AgentFamily(self.root / "home").refresh()
        self.assertEqual(family.members("root"), {"root", "child", "grandchild", "shared-session"})
        self.assertEqual(family.total_tokens("root"), 200)
        self.assertEqual(family.refresh().total_tokens("root"), 200)
        append(self.sessions / "child.jsonl", usage("next", "child", 20))
        self.assertEqual(family.refresh().total_tokens("root"), 220)

    def test_partial_json_lines_are_retried(self):
        path = self.sessions / "root.jsonl"
        row = json.dumps(usage("response", "root", 5))
        path.write_text(row[:20])
        family = AgentFamily(self.root / "home").refresh()
        self.assertEqual(family.total_tokens("root"), 0)
        with path.open("a") as stream:
            stream.write(row[20:] + "\n")
        self.assertEqual(family.refresh().total_tokens("root"), 5)

    def test_whole_family_budget_excludes_other_arm(self):
        self.metadata("child", parent_thread_id="root")
        append(self.sessions / "child.jsonl", usage("child-response", "child", 1100))
        append(self.sessions / "designer.jsonl", usage("designer-response", "designer", 8000))
        client = BudgetedClient(self.root, self.root / "unused", {"budget": 1000, "normal_codex": True}, self.root / "bin")
        client.phase = "baseline"
        client.baseline_id = "root"
        self.assertEqual(client.used_tokens(), 1100)

    async def test_child_tokens_interrupt_parent_at_shared_budget(self):
        self.metadata("child", parent_thread_id="root")
        append(self.sessions / "child.jsonl", usage("child-response", "child", 1100))
        client = BudgetedClient(self.root, self.root / "unused", {"budget": 1000, "normal_codex": True}, self.root / "bin")
        client.phase = "baseline"
        client.baseline_id = "root"
        client.rpc = AsyncMock(side_effect=[{"thread": {"turns": [{"id": "active", "status": "inProgress"}]}}, {}])

        async def pending_turn(*args, **kwargs):
            await asyncio.Event().wait()

        with patch("benchmark_complex_host.Client.turn", pending_turn):
            with self.assertRaisesRegex(RuntimeError, "budget exceeded"):
                await client.turn("root", "Implement")
        self.assertEqual(client.rpc.call_args_list[1].args, ("turn/interrupt", {"threadId": "root", "turnId": "active"}))

    def test_explicit_catalog_removes_unknown_model_context_clamp_only_in_private_home(self):
        catalog = context_catalog(self.root / "home", {"context_window": 500000})
        model = json.loads(catalog.read_text())["models"][0]
        self.assertEqual(model["max_context_window"], 500000)
        self.assertEqual(model["truncation_policy"], {"mode": "bytes", "limit": 10000})
        self.assertNotIn("multi_agent_version", model)
        self.assertNotIn("tool_mode", model)
        self.assertIn("coding agent", model["model_messages"]["instructions_template"])

    def test_changed_child_model_is_rejected(self):
        self.metadata("child", parent_thread_id="root")
        append(self.sessions / "child.jsonl", {"type": "turn_context", "payload": {"turn_id": "turn", "model": "another-model", "effort": "high"}})
        client = BudgetedClient(self.root, self.root / "unused", {"normal_codex": True}, self.root / "bin")
        client.baseline_id = "root"
        with self.assertRaisesRegex(RuntimeError, "changed the benchmark model"):
            client.baseline_members()

    def test_delegation_enabled_only_for_ordinary_root(self):
        task = {"normal_codex": True}
        client = BudgetedClient(self.root, self.root / "unused", task, self.root / "bin")
        with patch("benchmark_complex_host.environment", return_value={name: "value" for name in ["PYTHONPATH", "PYTHONDONTWRITEBYTECODE", "PYTEST_DISABLE_PLUGIN_AUTOLOAD", "PYTHONHASHSEED", "TMPDIR", "NO_PROXY"]}):
            self.assertFalse(client.thread_overrides(self.root)["agents.enabled"])
            client.phase = "baseline"
            self.assertTrue(client.thread_overrides(self.root)["features.multi_agent"])
            self.assertTrue(client.thread_overrides(self.root)["agents.enabled"])

    def test_family_progress_counts_child_work_and_shared_source_changes(self):
        workspace = self.root / "workspace"
        workspace.mkdir()
        source = workspace / "source.py"
        source.write_text("value = 0\n")
        guard = ProgressGuard(self.root / "home", soft_tokens=20, soft_calls=2)
        guard.observe("root", workspace, thread_ids={"root", "child"})
        for index in range(2):
            append(self.sessions / "child.jsonl", usage(str(index), "child", 10), {"type": "response_item", "payload": {"type": "function_call", "call_id": str(index)}})
        self.assertEqual(guard.observe("root", workspace, thread_ids={"root", "child"})["action"], "warn")
        source.write_text("value = 1\n")
        self.assertIsNone(guard.observe("root", workspace, thread_ids={"root", "child"})["action"])

    async def test_freeze_interrupts_child_even_after_parent_completed(self):
        self.metadata("root")
        self.metadata("child", parent_thread_id="root")
        active = {"child"}

        async def rpc(method, params):
            if method == "turn/interrupt":
                active.discard(params["threadId"])
                return {}
            return {"thread": {"turns": [{"id": "turn", "status": "inProgress"}] if params["threadId"] in active else []}}

        client = AsyncMock()
        client.rpc.side_effect = rpc
        evidence = await freeze_family(client, AgentFamily(self.root / "home"), "root")
        self.assertTrue(evidence["quiescent"])
        self.assertEqual(evidence["interrupted"], [{"thread_id": "child", "turn_id": "turn"}])
        self.assertEqual(set(evidence["thread_ids"]), {"root", "child"})

    async def test_freeze_discovers_child_created_during_interrupt(self):
        self.metadata("root")
        active = {"root"}

        async def rpc(method, params):
            if method == "turn/interrupt":
                active.discard(params["threadId"])
                if params["threadId"] == "root":
                    self.metadata("child", parent_thread_id="root")
                    active.add("child")
                return {}
            return {"thread": {"turns": [{"id": "turn", "status": "inProgress"}] if params["threadId"] in active else []}}

        client = AsyncMock()
        client.rpc.side_effect = rpc
        evidence = await freeze_family(client, AgentFamily(self.root / "home"), "root")
        self.assertEqual({row["thread_id"] for row in evidence["interrupted"]}, {"root", "child"})

    async def test_freeze_refuses_ambiguous_loaded_worker(self):
        self.metadata("root")
        client = AsyncMock()
        client.rpc.side_effect = [RuntimeError("thread not loaded: root"), {"data": ["root"], "nextCursor": None}]
        with self.assertRaisesRegex(RuntimeError, "Cannot prove"):
            await freeze_family(client, AgentFamily(self.root / "home"), "root")


if __name__ == "__main__":
    unittest.main()
