import asyncio
from contextlib import asynccontextmanager
import gzip
import json
from pathlib import Path
import tempfile
import unittest

from aiohttp import ClientSession, web

from benchmark_native_relay import NativeResponsesRelay, ResponseObservation
from benchmark_blueprint_metrics import native_wire_ledger


def completed_stream(identity="native-response"):
    events = [{"type": "response.created", "response": {"id": identity}}, {"type": "response.completed", "response": {"id": identity, "usage": {"input_tokens": 80, "output_tokens": 20, "total_tokens": 100, "input_tokens_details": {"cached_tokens": 60}}}}]
    return "".join("data: " + json.dumps(event) + "\n\n" for event in events).encode()


@asynccontextmanager
async def relay_server(handler, path):
    app = web.Application()
    app.router.add_route("*", "/api/v1/{tail:.*}", handler)
    runner = web.AppRunner(app, auto_decompress=False)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    upstream = "http://127.0.0.1:" + str(site._server.sockets[0].getsockname()[1]) + "/api/v1"
    relay = await NativeResponsesRelay(upstream, path, phase=lambda: "baseline").start()
    try:
        async with ClientSession(auto_decompress=False) as client:
            yield relay, client
    finally:
        await relay.close()
        await runner.cleanup()


class NativeRelayTests(unittest.IsolatedAsyncioTestCase):
    async def test_gzip_body_authorization_and_stream_bytes_are_forwarded_unchanged(self):
        request_body = gzip.compress(json.dumps({"model": "test-native", "reasoning": {"effort": "high"}, "input": "private input not for logging"}).encode())
        response_body = gzip.compress(completed_stream())

        async def handler(request):
            self.assertEqual(request.path, "/api/v1/responses")
            self.assertEqual(request.query_string, "test=1")
            self.assertEqual(await request.read(), request_body)
            self.assertEqual(request.headers["Authorization"], "Bearer test-secret")
            self.assertEqual(request.headers["Content-Encoding"], "gzip")
            response = web.StreamResponse(headers={"Content-Type": "text/event-stream", "Content-Encoding": "gzip"})
            await response.prepare(request)
            await asyncio.sleep(0.02)
            await response.write(response_body[:17])
            await response.write(response_body[17:])
            await response.write_eof()
            return response

        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "native.jsonl"
            async with relay_server(handler, path) as (relay, client):
                async with client.post(relay.base_url + "/responses?test=1", data=request_body, headers={"Content-Encoding": "gzip", "Content-Type": "application/json", "Authorization": "Bearer test-secret"}) as response:
                    self.assertEqual(response.status, 200)
                    self.assertEqual(await response.read(), response_body)
            rows = [json.loads(line) for line in path.read_text().splitlines()]
            self.assertEqual([row["event"] for row in rows], ["start", "finish"])
            finish = rows[-1]
            self.assertEqual(finish["usage"]["total_tokens"], 100)
            self.assertEqual(finish["response_id"], "native-response")
            self.assertTrue(finish["completed"])
            self.assertGreater(finish["first_byte_seconds"], finish["headers_seconds"])
            self.assertNotIn("test-secret", path.read_text())
            self.assertNotIn("private input", path.read_text())

    async def test_upstream_failure_is_recorded_without_inventing_zero_usage(self):
        async def handler(request):
            return web.Response(status=504, text="upstream timed out")

        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "native.jsonl"
            async with relay_server(handler, path) as (relay, client):
                async with client.post(relay.base_url + "/responses", json={"model": "test-native"}) as response:
                    self.assertEqual(response.status, 504)
                    self.assertEqual(await response.text(), "upstream timed out")
            finish = json.loads(path.read_text().splitlines()[-1])
            self.assertIsNone(finish["usage"])
            self.assertFalse(finish["completed"])
            _, audit = native_wire_ledger(path, {})
            self.assertEqual(audit["requests_without_usage"], [1])
            self.assertFalse(audit["complete_and_consistent"])

    def test_partial_streams_and_partial_gzip_chunks_do_not_fabricate_completion(self):
        observation = ResponseObservation("gzip")
        body = gzip.compress(completed_stream())
        for offset in range(0, len(body), 7):
            observation.feed(body[offset:offset + 7])
        self.assertTrue(observation.completed)
        self.assertEqual(observation.usage["input_tokens"], 80)
        incomplete = ResponseObservation("")
        incomplete.feed(b'data: {"type":"response.created","response":{"id":"unfinished"}}\n\n')
        self.assertFalse(incomplete.completed)
        self.assertIsNone(incomplete.usage)

    def test_wire_ledger_detects_missing_responses_mismatched_tokens_and_unfinished_calls(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "native.jsonl"
            rows = [{"event": "start", "request_id": 1}, {"event": "start", "request_id": 2}, {"event": "finish", "request_id": 1, "response_id": "response", "usage": {"input_tokens": 80, "output_tokens": 20, "total_tokens": 100, "input_tokens_details": {"cached_tokens": 60}}, "http_status": 200, "completed": True}]
            path.write_text("\n".join(json.dumps(row) for row in rows) + "\n")
            native = {"response": {"usage": {"input_tokens": 80, "output_tokens": 21, "total_tokens": 101, "cached_input_tokens": 60}}, "missing": {"usage": {"input_tokens": 10}}}
            _, audit = native_wire_ledger(path, native)
            self.assertEqual(audit["unfinished_requests"], [2])
            self.assertEqual(audit["native_without_wire"], ["missing"])
            self.assertEqual({row["field"] for row in audit["usage_mismatches"]}, {"output_tokens", "total_tokens"})
            self.assertFalse(audit["complete_and_consistent"])
