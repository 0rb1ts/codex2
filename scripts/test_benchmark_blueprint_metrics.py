import json
from pathlib import Path
import tempfile
import unittest

from benchmark_blueprint_metrics import collect, interval_union


class BenchmarkBlueprintMetricsTests(unittest.TestCase):
    def test_standalone_ordinary_arm_accounts_for_children_without_fabricating_a_blueprint(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "home/sessions").mkdir(parents=True)
            state = {"baseline_only": True, "baseline_mode": "ordinary_codex", "baselines": [{"thread_id": "root", "instance_id": "case"}], "baseline_seconds": 10, "baseline_grade": [{"resolved": True}]}
            (root / "state.json").write_text(json.dumps(state))
            rows = [
                {"type": "session_meta", "payload": {"id": "child", "session_id": "root", "parent_thread_id": "root"}},
                {"type": "token_usage_record", "payload": {"response_id": "root-response", "thread_id": "root", "usage": {"input_tokens": 80, "output_tokens": 20, "total_tokens": 100}}},
                {"type": "token_usage_record", "payload": {"response_id": "child-response", "thread_id": "child", "usage": {"input_tokens": 40, "output_tokens": 10, "total_tokens": 50}}},
            ]
            (root / "home/sessions/child.jsonl").write_text("\n".join(json.dumps(row) for row in rows) + "\n")
            result = collect(root)
            json.dumps(result)
            self.assertEqual(result["groups"]["hard/baseline"]["total_tokens"], 150)
            self.assertEqual(result["groups"]["hard/baseline/native_child/child"]["total_tokens"], 50)
            self.assertNotIn("hard/blueprint", result["groups"])
            self.assertEqual(result["scores"], {})
            self.assertTrue(result["phases"]["hard"]["baseline_only"])

    def test_interrupted_arm_without_responses_is_serializable_and_not_comparable(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "hard/graph").mkdir(parents=True)
            (root / "home/sessions").mkdir(parents=True)
            state = {"designer": "designer", "supervisor": "supervisor", "baseline_mode": "ordinary_codex", "baselines": [{"thread_id": "root", "instance_id": "case"}], "runtime_status": "waiting_approval", "seconds_to_review": 10, "baseline_seconds": 5, "grade": [{"resolved": True}], "baseline_grade": [{"resolved": False}]}
            (root / "hard/graph/state.json").write_text(json.dumps(state))
            (root / "hard/run-final.json").write_text(json.dumps({"status": "completed", "attempts": []}))
            usage = {"type": "token_usage_record", "payload": {"response_id": "response", "thread_id": "designer", "usage": {"input_tokens": 80, "output_tokens": 20, "total_tokens": 100}}}
            (root / "home/sessions/designer.jsonl").write_text(json.dumps(usage) + "\n")
            result = collect(root)
            json.dumps(result)
            self.assertEqual(result["groups"]["hard/baseline"]["total_tokens"], 0)
            self.assertEqual(result["groups"]["hard/baseline"]["requests"], 0)
            self.assertFalse(result["scores"]["hard"]["eligible_for_controlled_efficiency_comparison"])
            self.assertIsNone(result["scores"]["hard"]["wall_speedup"])

    def test_ordinary_codex_includes_native_children_without_charging_inherited_usage_twice(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "hard/graph").mkdir(parents=True)
            (root / "home/sessions").mkdir(parents=True)
            state = {"designer": "designer", "supervisor": "supervisor", "baseline_mode": "ordinary_codex", "baselines": [{"thread_id": "root", "instance_id": "case"}]}
            (root / "hard/graph/state.json").write_text(json.dumps(state))
            (root / "hard/run-final.json").write_text(json.dumps({"status": "completed", "attempts": []}))
            parent_usage = {"type": "token_usage_record", "payload": {"response_id": "root-response", "thread_id": "root", "usage": {"input_tokens": 80, "output_tokens": 20, "total_tokens": 100}}}
            child_usage = {"type": "token_usage_record", "payload": {"response_id": "child-response", "thread_id": "child", "usage": {"input_tokens": 40, "output_tokens": 10, "total_tokens": 50}}}
            metadata = {"type": "session_meta", "payload": {"id": "child", "session_id": "root", "parent_thread_id": "root"}}
            (root / "home/sessions/root.jsonl").write_text(json.dumps(parent_usage) + "\n")
            (root / "home/sessions/child.jsonl").write_text("\n".join(json.dumps(row) for row in [metadata, parent_usage, child_usage]) + "\n")
            result = collect(root)
            self.assertEqual(result["groups"]["hard/baseline"]["total_tokens"], 150)
            self.assertEqual(result["groups"]["hard/baseline/native_child/child"]["total_tokens"], 50)
            self.assertFalse(any(key.startswith("unknown/") for key in result["groups"]))

    def test_native_partial_results_remain_comparable_after_external_gate_rejection(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "hard/graph").mkdir(parents=True)
            (root / "home/sessions").mkdir(parents=True)
            state = {"designer": "designer", "supervisor": "supervisor", "seconds_to_review": 10, "baseline_seconds": 20, "runtime_status": "waiting_approval", "grade": [{"resolved": True}, {"resolved": False}], "baseline_grade": [{"resolved": True}, {"resolved": False}], "baselines": [{"thread_id": "baseline", "instance_id": "case"}]}
            (root / "hard/graph/state.json").write_text(json.dumps(state))
            (root / "hard/run-final.json").write_text(json.dumps({"status": "cancelled", "attempts": [{"thread_id": "worker", "node_id": "implement"}]}))
            rows = [
                {"type": "token_usage_record", "payload": {"response_id": "graph-response", "thread_id": "worker", "usage": {"input_tokens": 80, "output_tokens": 20, "total_tokens": 100}}},
                {"type": "token_usage_record", "payload": {"response_id": "baseline-response", "thread_id": "baseline", "usage": {"input_tokens": 40, "output_tokens": 10, "total_tokens": 50}}},
            ]
            usage_path = root / "home/sessions/usage.jsonl"
            usage_path.write_text("\n".join(json.dumps(row) for row in rows) + "\n")
            scores = collect(root)["scores"]["hard"]
            self.assertTrue(scores["eligible_for_controlled_efficiency_comparison"])
            self.assertEqual(scores["blueprint_quality"], 50)
            self.assertEqual(scores["time_efficiency_baseline_100"], 200)
            self.assertEqual(scores["token_efficiency_baseline_100"], 50)
            rows[0]["payload"]["usage"] = {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0}
            usage_path.write_text("\n".join(json.dumps(row) for row in rows) + "\n")
            scores = collect(root)["scores"]["hard"]
            self.assertFalse(scores["eligible_for_controlled_efficiency_comparison"])
            self.assertIsNone(scores["token_efficiency_baseline_100"])

    def test_parallel_request_union(self):
        self.assertEqual(interval_union([(3, 8), (0, 5), (4, 6), (10, 12)]), 10)
        self.assertEqual(interval_union([]), 0)

    def test_usage_deduplication_subsets_and_unmatched_requests(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / "hard/graph").mkdir(parents=True)
            (root / "home/sessions").mkdir(parents=True)
            (root / "hard/graph/state.json").write_text(json.dumps({"designer": "designer", "supervisor": "supervisor"}))
            (root / "hard/run-final.json").write_text(json.dumps({"status": "completed", "attempts": [{"thread_id": "worker", "node_id": "implement"}]}))
            native = {"type": "token_usage_record", "payload": {"response_id": "response", "thread_id": "worker", "usage": {"input_tokens": 100, "cached_input_tokens": 60, "output_tokens": 20, "reasoning_output_tokens": 8, "total_tokens": 120}}}
            for name in ["original", "duplicate"]:
                (root / ("home/sessions/" + name + ".jsonl")).write_text(json.dumps(native) + "\n")
            adapter = {"response_id": "response", "seconds": 5, "started_monotonic": 1, "ended_monotonic": 6, "upstream_model": "test-model", "usage": {"input_tokens": 100, "output_tokens": 20, "total_tokens": 120}}
            (root / "bridge-requests.jsonl").write_text("\n".join(json.dumps(record) for record in [adapter, {**adapter, "response_id": "disconnected"}]) + "\n")
            result = collect(root)
            group = result["groups"]["hard/blueprint"]
            self.assertEqual(group["requests"], 1)
            self.assertEqual(group["total_tokens"], 120)
            self.assertEqual(group["uncached_input_tokens"], 40)
            self.assertEqual(group["reasoning_output_tokens"], 8)
            self.assertEqual(group["request_active_seconds"], 5)
            self.assertEqual(result["accounting"]["usage_mismatches"], [])
            self.assertEqual(result["accounting"]["adapter_without_native"], ["disconnected"])
            self.assertEqual(result["accounting"]["unmatched_adapter_usage"]["total_tokens"], 120)
            (root / "bridge-requests.jsonl").unlink()
            native_only = collect(root)
            self.assertFalse(native_only["accounting"]["adapter_expected"])
            self.assertEqual(native_only["groups"]["hard/blueprint"]["total_tokens"], 120)
            self.assertIsNone(native_only["groups"]["hard/blueprint"]["request_seconds"])


if __name__ == "__main__":
    unittest.main()
