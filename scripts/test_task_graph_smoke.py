import asyncio
import gzip
import json
import os
from pathlib import Path
import tempfile
import unittest


@unittest.skipUnless(os.environ.get("CODEX_TASK_GRAPH_SMOKE_BIN"), "set CODEX_TASK_GRAPH_SMOKE_BIN to a freshly built CLI")
class TaskGraphSmokeTests(unittest.IsolatedAsyncioTestCase):
    async def test_global_default_and_reserved_spawn_schema(self):
        captured = []

        async def respond(reader, writer):
            try:
                header = await reader.readuntil(b"\r\n\r\n")
                lines = header.decode().split("\r\n")
                headers = dict(line.lower().split(": ", 1) for line in lines[1:] if ": " in line)
                body = await reader.readexactly(int(headers.get("content-length", "0")))
                if headers.get("content-encoding") == "gzip":
                    body = gzip.decompress(body)
                if lines[0].startswith("POST ") and "responses" in lines[0]:
                    captured.append(json.loads(body))
                    events = [
                        {"type": "response.created", "response": {"id": "local-smoke"}},
                        {"type": "response.output_item.done", "item": {
                            "type": "message", "role": "assistant", "id": "local-message",
                            "content": [{"type": "output_text", "text": "Local smoke complete."}],
                        }},
                        {"type": "response.completed", "response": {"id": "local-smoke", "usage": {
                            "input_tokens": 0, "output_tokens": 0, "total_tokens": 0,
                        }}},
                    ]
                    response = "".join(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in events).encode()
                    content_type = "text/event-stream"
                else:
                    response = b'{"data":[],"models":[]}'
                    content_type = "application/json"
                writer.write(f"HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {len(response)}\r\nConnection: close\r\n\r\n".encode() + response)
                await writer.drain()
            finally:
                writer.close()
                await writer.wait_closed()

        server = await asyncio.start_server(respond, "127.0.0.1", 0)
        port = server.sockets[0].getsockname()[1]
        with tempfile.TemporaryDirectory(prefix="codex2-graph-smoke-") as home:
            process = await asyncio.create_subprocess_exec(
                os.environ["CODEX_TASK_GRAPH_SMOKE_BIN"], "app-server", "--stdio",
                "--enable", "multi_agent_v2",
                "-c", 'model="gpt-5.4"', "-c", 'model_provider="local_smoke"',
                "-c", 'model_providers.local_smoke.name="Local smoke"',
                "-c", 'model_providers.local_smoke.wire_api="responses"',
                "-c", f'model_providers.local_smoke.base_url="http://127.0.0.1:{port}/v1"',
                "-c", "model_providers.local_smoke.requires_openai_auth=false",
                "-c", "model_providers.local_smoke.supports_websockets=false",
                env={**os.environ, "CODEX_HOME": home},
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            )
            notices = []
            identifier = 0

            async def receive():
                line = await asyncio.wait_for(process.stdout.readline(), 30)
                self.assertTrue(line, "app-server closed unexpectedly")
                return json.loads(line)

            async def rpc(method, params):
                nonlocal identifier
                identifier += 1
                request_id = identifier
                process.stdin.write((json.dumps({"id": request_id, "method": method, "params": params}) + "\n").encode())
                await process.stdin.drain()
                while True:
                    message = await receive()
                    if message.get("id") == request_id:
                        self.assertNotIn("error", message, message.get("error"))
                        return message["result"]
                    notices.append(message)

            async def graph(thread_id):
                return (await rpc("thread/taskGraph", {"threadId": thread_id, "request": {"op": "read", "view": "ui"}}))["result"]

            try:
                await rpc("initialize", {"clientInfo": {"name": "task-graph-smoke", "version": "0"}, "capabilities": {"experimentalApi": True}})
                process.stdin.write(b'{"method":"initialized"}\n')
                await process.stdin.drain()
                old = (await rpc("thread/start", {"cwd": home}))["thread"]["id"]
                self.assertFalse((await graph(old))["enabled"])
                await rpc("config/batchWrite", {"edits": [{"keyPath": "features.task_graph", "value": True, "mergeStrategy": "replace"}], "reloadUserConfig": False})
                self.assertFalse((await graph(old))["enabled"])
                self.assertTrue((await rpc("config/read", {"includeLayers": False}))["config"]["features"]["task_graph"])
                fresh = (await rpc("thread/start", {"cwd": home}))["thread"]["id"]
                self.assertTrue((await graph(fresh))["enabled"])
                self.assertIn("task_graph = true", (Path(home) / "config.toml").read_text())
                for thread_id in [old, fresh]:
                    notices.clear()
                    await rpc("turn/start", {"threadId": thread_id, "input": [{"type": "text", "text": "Local schema test"}]})
                    while not any(message.get("method") == "turn/completed" and message["params"].get("threadId") == thread_id for message in notices):
                        notices.append(await receive())
                self.assertEqual(len(captured), 2)

                def spawn(request):
                    namespace = next(tool for tool in request["tools"] if tool.get("name") == "collaboration")
                    return next(tool for tool in namespace["tools"] if tool.get("name") == "spawn_agent")

                self.assertEqual(spawn(captured[0]), spawn(captured[1]))
                for request in captured:
                    namespace = next(tool for tool in request["tools"] if tool.get("name") == "collaboration")
                    for name in ["spawn_agent", "send_message", "followup_task"]:
                        tool = next(tool for tool in namespace["tools"] if tool["name"] == name)
                        self.assertIs(tool["parameters"]["properties"]["message"]["encrypted"], True)
                self.assertNotIn("task_graph_node", spawn(captured[1])["parameters"]["properties"])
                self.assertNotIn("task_graph_read", json.dumps(captured[0]["tools"]))
                self.assertIn("task_graph_read", json.dumps(captured[1]["tools"]))
                apply_tool = next(tool for tool in captured[1]["tools"] if tool.get("name") == "task_graph_apply")
                self.assertNotIn("expected_version", json.dumps(apply_tool["parameters"]))
                self.assertNotIn("expected_revision", json.dumps(apply_tool["parameters"]))
                await rpc("thread/taskGraph", {"threadId": fresh, "request": {
                    "op": "apply", "operations": [{"op": "add", "id": "phase", "title": "Phase"}],
                }})
                edit = {"op": "apply", "operation_id": "optional-version-edit", "operations": [
                    {"op": "update", "id": "phase", "expected_version": 1, "fields": {"status": "in_progress"}},
                    {"op": "move", "id": "phase", "parent": None, "position": 2},
                ]}
                receipt = (await rpc("thread/taskGraph", {"threadId": fresh, "request": edit}))["result"]
                retry = (await rpc("thread/taskGraph", {"threadId": fresh, "request": edit}))["result"]
                self.assertEqual(receipt["transaction_id"], retry["transaction_id"])
                node = (await rpc("thread/taskGraph", {"threadId": fresh, "request": {"op": "read", "id": "phase"}}))["result"]
                self.assertEqual((node["version"], node["position"], node["status"]), (3, 2, "in_progress"))
                await rpc("thread/taskGraph", {"threadId": fresh, "request": {"op": "apply", "operations": [
                    {"op": "add", "id": "graph_probe", "parent": "phase", "title": "Probe"},
                    {"op": "update", "id": "graph_probe", "fields": {"status": "in_progress"}},
                    {"op": "update", "id": "graph_probe", "fields": {"status": "done"}},
                    {"op": "add", "id": "graph_temp", "parent": "phase", "title": "Temporary node"},
                    {"op": "move", "id": "graph_temp", "parent": None},
                    {"op": "delete", "id": "graph_temp"},
                    {"op": "restore", "id": "graph_temp"},
                    {"op": "move", "id": "graph_temp", "parent": "phase"},
                    {"op": "update", "id": "graph_temp", "fields": {"status": "done"}},
                ]}})
                node = (await rpc("thread/taskGraph", {"threadId": fresh, "request": {"op": "read", "id": "graph_temp"}}))["result"]
                self.assertEqual((node["parent"], node["status"], node["deleted"]), ("phase", "done", False))
                await rpc("thread/taskGraph", {"threadId": fresh, "request": {"op": "apply", "operations": [
                    {"op": "result", "action": {"op": "create", "id": "summary", "node_id": "phase", "title": "Summary",
                        "key": {"task_scope": "phase", "canonical_source_id": "article:1", "source_revision": "1", "processing_spec_revision": "1"}}},
                    {"op": "result", "action": {"op": "section_put", "id": "summary", "section_id": "body", "text": "Saved summary"}},
                    {"op": "result", "action": {"op": "update", "id": "summary", "fields": {"status": "done"}}},
                    {"op": "result", "action": {"op": "publish", "id": "summary"}},
                ]}})
                result = (await rpc("thread/taskGraph", {"threadId": fresh, "request": {"op": "result", "result_id": "summary"}}))["result"]
                self.assertEqual((result["version"], result["published_version"]), (4, 4))
            finally:
                process.terminate()
                try:
                    await asyncio.wait_for(process.wait(), 10)
                except asyncio.TimeoutError:
                    process.kill()
                    await process.wait()
                server.close()
                await server.wait_closed()


if __name__ == "__main__":
    unittest.main()
