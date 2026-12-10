from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from benchmark_blueprint_adaptive import run_graph


class ExecutionReached(Exception):
    pass


class PlanningClient:
    def __init__(self, save_on_turn, outputs_on_turn=None):
        self.save_on_turn = save_on_turn
        self.outputs_on_turn = outputs_on_turn
        self.prompts = []
        self.execution_attempted = False

    async def workflow(self, action, **fields):
        nodes = []
        if self.save_on_turn and len(self.prompts) >= self.save_on_turn:
            nodes = [{"id": "repair", "kind": "task"}, {"id": "review", "kind": "gate"}]
            if self.outputs_on_turn and len(self.prompts) >= self.outputs_on_turn:
                nodes[0]["agent"] = {"outputs": ["source.py"]}
        return {"blueprint": {"id": "graph", "nodes": nodes}}

    async def thread(self, workspace, title):
        return "designer" if title.endswith("Designer") else "supervisor"

    async def turn(self, thread_id, prompt, timeout):
        if thread_id == "supervisor":
            self.execution_attempted = True
            raise ExecutionReached()
        self.prompts.append(prompt)
        return 0


class BenchmarkPlanningTests(unittest.IsolatedAsyncioTestCase):
    async def test_correction_and_supervisor_share_remaining_end_to_end_time(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            client = PlanningClient(save_on_turn=2)
            clock = [1000]
            timeouts = []
            original_turn = client.turn

            async def timed_turn(thread_id, prompt, timeout):
                timeouts.append((thread_id, timeout))
                clock[0] += 40
                return await original_turn(thread_id, prompt, timeout)

            client.turn = timed_turn
            with patch("benchmark_blueprint_adaptive.time.monotonic", side_effect=lambda: clock[0]):
                with self.assertRaises(ExecutionReached):
                    await run_graph(client, root, "Repair", "Original requirements", root / "graph", design_timeout=100, supervisor_timeout=100, end_to_end_timeout=100)
            self.assertEqual(timeouts, [("designer", 100), ("designer", 60), ("supervisor", 20)])

    async def test_expired_arm_never_starts_correction_or_supervisor(self):
        for save_on_turn in [1, 2]:
            with self.subTest(save_on_turn=save_on_turn), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                client = PlanningClient(save_on_turn=save_on_turn)
                clock = [1000]
                original_turn = client.turn

                async def timed_turn(thread_id, prompt, timeout):
                    clock[0] += timeout
                    return await original_turn(thread_id, prompt, timeout)

                client.turn = timed_turn
                with patch("benchmark_blueprint_adaptive.time.monotonic", side_effect=lambda: clock[0]):
                    with self.assertRaisesRegex(TimeoutError, "end-to-end deadline"):
                        await run_graph(client, root, "Repair", "Original requirements", root / "graph", end_to_end_timeout=100)
                self.assertEqual(len(client.prompts), 1)
                self.assertFalse(client.execution_attempted)

    async def test_missing_scheduler_fields_are_corrected_before_execution(self):
        from benchmark_complex import validate_output_declarations
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            client = PlanningClient(save_on_turn=1, outputs_on_turn=2)
            with self.assertRaises(ExecutionReached):
                await run_graph(client, root, "Repair", "Original requirements", root / "graph", plan_validator=validate_output_declarations)
            self.assertEqual(len(client.prompts), 2)
            self.assertIn("node.agent.outputs", client.prompts[1])
            self.assertTrue(client.execution_attempted)

    async def test_missing_saved_plan_gets_one_completion_reminder(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            client = PlanningClient(save_on_turn=2)
            with self.assertRaises(ExecutionReached):
                await run_graph(client, root, "Repair", "Original requirements", root / "graph")
            self.assertEqual(len(client.prompts), 2)
            self.assertIn("SAVE", client.prompts[1])
            self.assertTrue(client.execution_attempted)

    async def test_unsaved_plan_never_starts_execution_or_retries_indefinitely(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            client = PlanningClient(save_on_turn=None)
            with self.assertRaisesRegex(RuntimeError, "saved plan"):
                await run_graph(client, root, "Repair", "Original requirements", root / "graph")
            self.assertEqual(len(client.prompts), 2)
            self.assertFalse(client.execution_attempted)


if __name__ == "__main__":
    unittest.main()
