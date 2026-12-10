import asyncio
from contextlib import asynccontextmanager
from pathlib import Path
import tempfile
import unittest
from unittest.mock import AsyncMock, Mock, patch

from benchmark_blueprint_humaneval import Client
from benchmark_complex_host import BudgetedClient
from benchmark_complex import EXTENDED_OPTIONS, comparison_prompts, main, run_case


class BudgetTests(unittest.IsolatedAsyncioTestCase):
    async def test_extended_designer_can_spend_shared_budget_without_legacy_subcap(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            client = BudgetedClient(root, root / "unused.sock", dict(EXTENDED_OPTIONS), root / "bin")
            client.designers.add("designer")
            client.usage["designer"] = {"total": {"totalTokens": 900000}}
            with patch.object(Client, "turn", AsyncMock(return_value=1)):
                self.assertEqual(await client.turn("designer", "Plan"), 1)
            self.assertIsNone(client.task["design_budget"])
            self.assertEqual(client.task["design_timeout"], client.task["wall_seconds"])
            self.assertEqual(client.task["supervisor_timeout"], client.task["wall_seconds"])

    async def test_shared_arm_budget_still_interrupts_designer_without_subcap(self):
        async def pending_turn(*args, **kwargs):
            await asyncio.Event().wait()

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            client = BudgetedClient(root, root / "unused.sock", dict(EXTENDED_OPTIONS), root / "bin")
            client.designers.add("designer")
            client.control_threads = {"designer", "supervisor"}
            client.usage = {"designer": {"total": {"totalTokens": 7900000}}, "supervisor": {"total": {"totalTokens": 100001}}}
            client.rpc = AsyncMock(side_effect=[{"thread": {"turns": [{"id": "turn", "status": "inProgress"}]}}, {}])
            with patch.object(Client, "turn", pending_turn):
                with self.assertRaisesRegex(RuntimeError, "budget"):
                    await asyncio.wait_for(client.turn("designer", "Plan"), 3)
            self.assertEqual(client.rpc.call_args_list[1].args, ("turn/interrupt", {"threadId": "designer", "turnId": "turn"}))

    async def test_baseline_only_executes_ordinary_arm_without_designing_or_running_blueprint(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            original = root / "original"
            original.mkdir()
            (original / "module.py").write_text("value = 1\n")
            calibration = root / "calibration"
            calibration.mkdir()
            (calibration / "calibration.json").write_text('{"eligible":true}')
            task = {"label": "pro", "original": original, "budget": 2000000, "row": {"instance_id": "case", "problem_statement": "Repair module", "requirements": "Preserve compatibility", "interface": "module.py"}}
            client = Mock()

            async def start_thread(workspace, name):
                self.assertEqual(client.phase, "baseline")
                return "root-thread"

            async def implement(*args, **kwargs):
                (root / "run/baseline/module.py").write_text("value = 2\n")

            client.thread = AsyncMock(side_effect=start_thread)
            client.turn = AsyncMock(side_effect=implement)
            client.freeze_baseline = AsyncMock(return_value={"thread_ids": ["root-thread"], "quiescent": True})

            @asynccontextmanager
            async def host(*args, **kwargs):
                yield client

            grade = {"resolved": True}
            with patch("benchmark_complex.case", return_value=task), patch("benchmark_complex.CALIBRATIONS", {"pro": calibration}), patch("benchmark_complex.native_host", host), patch("benchmark_complex.run_graph", AsyncMock()) as graph, patch("benchmark_complex.grade", return_value=grade):
                state = await run_case("pro", root / "run", extended=True, normal_codex=True, baseline_only=True)
            graph.assert_not_called()
            client.turn.assert_awaited_once()
            client.freeze_baseline.assert_awaited_once()
            self.assertTrue(state["baseline_only"])
            self.assertNotIn("grade", state)
            self.assertNotIn("designer", state)
            self.assertFalse((root / "run/hard/graph").exists())
            self.assertEqual(state["baseline_grade"], [grade])

    async def test_baseline_only_rejects_disabled_native_delegation_before_creating_outputs(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary) / "run"
            with self.assertRaisesRegex(ValueError, "requires --normal-codex"):
                await main(root, ["pro"], baseline_only=True)
            self.assertFalse(root.exists())

    async def test_matched_prompts_share_task_and_quality_guidance_without_task_specific_hints(self):
        prompts = comparison_prompts({"budget": 8000000, "wall_seconds": 7200}, extended=True, normal_codex=True)
        for role in ["designer", "baseline", "supervisor"]:
            self.assertTrue(prompts[role].startswith(prompts["common"]))
            self.assertIn("8000000 reported tokens and 7200 seconds", prompts[role])
            self.assertNotIn("parse.py", prompts[role])
            self.assertNotIn("openlibrary", prompts[role])
        self.assertIn("native subagents", prompts["baseline"])
        self.assertNotIn("no delegation", prompts["baseline"])
        self.assertIn("agent.outputs", prompts["designer"])

    async def test_worker_notifications_are_not_double_counted_with_runtime_totals(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            client = BudgetedClient(root, root / "unused.sock", {"budget": 1000}, root / "bin")
            client.control_threads = {"designer"}
            client.worker_tokens = 700
            client.usage = {"designer": {"total": {"totalTokens": 100}}, "worker": {"total": {"totalTokens": 700}}}
            self.assertEqual(client.used_tokens(), 800)

    async def test_baseline_progress_reminder_steers_the_active_turn_without_starting_another(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            client = BudgetedClient(root, root / "unused.sock", {"budget": 1000}, root / "bin")
            client.phase = "baseline"
            client.baseline_id = "baseline"
            client.progress = Mock()
            client.progress.observe.return_value = {"thread_id": "baseline", "action": "warn", "tokens_since_code_change": 1000000, "calls_since_code_change": 40, "total_tokens": 1000000}
            client.rpc = AsyncMock(side_effect=[{"thread": {"turns": [{"id": "active", "status": "inProgress"}]}}, {}])
            await client.check_progress()
            self.assertEqual(client.rpc.call_args_list[1].args[0], "turn/steer")
            self.assertEqual(client.rpc.call_args_list[1].args[1]["expectedTurnId"], "active")
            client.progress.acknowledge.assert_called_once_with("baseline", "warn")

    async def test_full_source_oracle_alone_cannot_authorize_feature_model_work(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "calibration.json").write_text('{"eligible":true}')
            with patch("benchmark_complex.case", return_value={}), patch("benchmark_complex.CALIBRATIONS", {"feature": root}), patch("benchmark_complex.native_host") as backend:
                with self.assertRaisesRegex(RuntimeError, "declared-interface"):
                    await run_case("feature", root / "run")
            backend.assert_not_called()
            self.assertFalse((root / "run").exists())

    async def test_node_detail_does_not_replace_aggregate_worker_usage(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            client = BudgetedClient(root, root / "unused.sock", {"budget": 1000}, root / "bin")
            client.worker_tokens = 900
            with patch.object(Client, "workflow", AsyncMock(return_value={"run": {"id": "run", "attempts": []}})):
                await client.workflow("run_read", id="run", node_id="node")
            self.assertEqual(client.used_tokens(), 900)

    async def test_worker_usage_without_thread_notifications_counts_toward_total(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            client = BudgetedClient(root, root / "unused.sock", {"budget": 1000}, root / "bin")
            client.usage = {"designer": {"total": {"totalTokens": 300}}}
            with patch.object(Client, "workflow", AsyncMock(side_effect=[{"run": {"id": "run", "status": "running", "total_tokens": 701}}, {}])) as workflow:
                await client.workflow("run_read", id="run")
            self.assertEqual(client.used_tokens(), 1001)
            self.assertTrue(client.budget_cancelled)
            self.assertEqual(workflow.call_args_list[1].args, ("run_control",))

    async def test_design_budget_interrupts_and_cancels_pending_model_wait(self):
        async def pending_turn(*args, **kwargs):
            await asyncio.Event().wait()

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            client = BudgetedClient(root, root / "unused.sock", {"budget": 3000000}, root / "bin")
            client.designers.add("designer")
            client.usage["designer"] = {"total": {"totalTokens": 300001}}
            client.rpc = AsyncMock(side_effect=[{"thread": {"turns": [{"id": "turn", "status": "inProgress"}]}}, {}])
            with patch.object(Client, "turn", pending_turn):
                with self.assertRaisesRegex(RuntimeError, "budget"):
                    await asyncio.wait_for(client.turn("designer", "Plan", timeout=60), 3)
            self.assertEqual(client.rpc.call_args_list[1].args, ("turn/interrupt", {"threadId": "designer", "turnId": "turn"}))

    async def test_baseline_budget_uses_its_own_thread(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            client = BudgetedClient(root, root / "unused.sock", {"budget": 1000}, root / "bin")
            client.usage = {"designer": {"total": {"totalTokens": 900}}, "baseline": {"total": {"totalTokens": 200}}}
            self.assertEqual(client.used_tokens(), 1100)
            client.phase = "baseline"
            client.baseline_id = "baseline"
            self.assertEqual(client.used_tokens(), 200)


if __name__ == "__main__":
    unittest.main()
