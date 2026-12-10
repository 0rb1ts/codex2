import json
from pathlib import Path
import tempfile
import unittest

from aiohttp import ClientSession, web
from aiohttp.test_utils import TestClient, TestServer

from benchmark_responses_bridge import responses, validate_completion


class BenchmarkBridgeTests(unittest.TestCase):
    def test_accepts_complete_answers_and_tool_calls(self):
        validate_completion(["stop"], True, "Answer", {})
        validate_completion(["tool_calls"], True, "", {0: {"name": "exec_command"}})
        validate_completion(["", "", "tool_calls"], True, "", {0: {"name": "exec_command"}})

    def test_rejects_truncated_reasoning_and_output_limits(self):
        for reasons, done, text, calls in [
            ([], False, "partial answer", {}),
            (["stop"], False, "partial answer", {}),
            ([], True, "partial answer", {}),
            (["length"], True, "partial answer", {}),
            (["stop"], True, "", {}),
        ]:
            with self.subTest(reasons=reasons, done=done, text=text):
                with self.assertRaises(ValueError):
                    validate_completion(reasons, done, text, calls)


class BenchmarkBridgeStreamTests(unittest.IsolatedAsyncioTestCase):
    async def test_truncated_stream_is_not_reported_as_success_and_usage_is_preserved(self):
        terminal = False

        async def upstream_response(request):
            body = "data: " + json.dumps({"model": "test-model", "choices": [{"delta": {"content": "Answer"}, "finish_reason": "stop" if terminal else None}], "usage": {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12}}) + "\n\n"
            if terminal:
                body += "data: [DONE]\n\n"
            return web.Response(text=body, content_type="text/event-stream")

        upstream_app = web.Application()
        upstream_app.router.add_post("/v1/chat/completions", upstream_response)
        with tempfile.TemporaryDirectory() as temporary:
            log_path = Path(temporary) / "requests.jsonl"
            async with TestServer(upstream_app) as upstream, ClientSession() as session:
                app = web.Application()
                app["provider"] = {"base_url": str(upstream.make_url("/v1")), "experimental_bearer_token": "test"}
                app["session"] = session
                app["log"] = log_path
                app.router.add_post("/v1/responses", responses)
                async with TestClient(TestServer(app)) as client:
                    incomplete = await client.post("/v1/responses", json={"model": "test-model", "input": "Question"})
                    body = await incomplete.text()
                    self.assertNotIn("event: response.completed", body)
                    self.assertIn("event: error", body)
                    terminal = True
                    complete = await client.post("/v1/responses", json={"model": "test-model", "input": "Question"})
                    self.assertIn("event: response.completed", await complete.text())
            logged = [json.loads(line) for line in log_path.read_text().splitlines()]
            self.assertEqual([record["usage"]["total_tokens"] for record in logged], [12, 12])
            self.assertIsNotNone(logged[0]["completion_error"])
            self.assertIsNone(logged[1]["completion_error"])


if __name__ == "__main__":
    unittest.main()
