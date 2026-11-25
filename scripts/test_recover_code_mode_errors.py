import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("recovery", Path(__file__).with_name("recover-code-mode-errors.py"))
recovery = importlib.util.module_from_spec(spec)
spec.loader.exec_module(recovery)


class RecoveryTests(unittest.TestCase):
    def records(self, closed=True, namespace=None, error="failed to spawn code-mode host /tmp/host: No such file or directory"):
        rows = [
            {"type": "session_meta", "payload": {"id": "thread-1"}},
            {"type": "response_item", "payload": {"type": "custom_tool_call", "call_id": "call-1", "name": "exec", "namespace": namespace, "input": "text('hello')"}},
            {"type": "response_item", "payload": {"type": "custom_tool_call_output", "call_id": "call-1", "output": error, "internal_chat_message_metadata_passthrough": {"turn_id": "turn-1"}}},
        ]
        if closed:
            rows.append({"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "turn-1"}})
        return [{**row, "ordinal": index, "timestamp": f"2026-11-05T00:00:0{index}.000Z"} for index, row in enumerate(rows)]

    def test_recovers_only_activity_and_is_idempotent(self):
        rows = self.records()
        events = recovery.recovery_events(rows)
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["ordinal"], 4)
        item = events[0]["payload"]["item"]
        self.assertEqual(item["arguments"], {"code": "text('hello')"})
        self.assertEqual(item["status"], "failed")
        self.assertFalse(item["success"])
        self.assertEqual(item["content_items"], [{"type": "inputText", "text": item["error"]}])
        self.assertEqual(recovery.recovery_events(rows + events), [])

    def test_never_recovers_active_turns_or_unrelated_custom_tools(self):
        self.assertEqual(recovery.recovery_events(self.records(closed=False)), [])
        self.assertEqual(recovery.recovery_events(self.records(namespace="unrelated")), [])
        self.assertEqual(recovery.recovery_events(self.records(error="Normal successful output")), [])


if __name__ == "__main__":
    unittest.main()
