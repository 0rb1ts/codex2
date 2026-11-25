import asyncio
import gzip
import json
import os
from pathlib import Path
import signal
import tempfile
import unittest


@unittest.skipUnless(os.environ.get("CODEX_ACTIVITY_SMOKE_BIN"), "set CODEX_ACTIVITY_SMOKE_BIN to the freshly built DIY CLI")
class CodeModeActivitySmokeTests(unittest.IsolatedAsyncioTestCase):
    async def test_live_and_persisted_activity(self):
        await self.run_activity_cases(missing_host=False)

    async def test_missing_host_failure_is_visible(self):
        await self.run_activity_cases(missing_host=True)

    async def run_activity_cases(self, missing_host):
        current = {}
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
                    if not current.get("sent"):
                        current["sent"] = True
                        item = current["item"]
                    else:
                        item = {"type": "message", "role": "assistant", "id": "local-answer", "content": [{"type": "output_text", "text": "Done"}]}
                    events = [
                        {"type": "response.created", "response": {"id": f"local-{len(captured)}"}},
                        {"type": "response.output_item.done", "item": item},
                        {"type": "response.completed", "response": {"id": f"local-{len(captured)}", "usage": {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0}}},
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
        with tempfile.TemporaryDirectory(prefix="codex2-activity-smoke-") as home:
            binary = Path(os.environ["CODEX_ACTIVITY_SMOKE_BIN"]).resolve()
            if missing_host:
                isolated = Path(home) / "bin/codex"
                isolated.parent.mkdir()
                os.link(binary, isolated)
                binary = isolated
            process = await asyncio.create_subprocess_exec(
                str(binary), "app-server", "--stdio", "--enable", "code_mode_only", "--enable", "task_graph",
                "-c", 'model="gpt-5.4"', "-c", 'model_provider="local_smoke"',
                "-c", 'model_providers.local_smoke.name="Local smoke"',
                "-c", 'model_providers.local_smoke.wire_api="responses"',
                "-c", f'model_providers.local_smoke.base_url="http://127.0.0.1:{port}/v1"',
                "-c", "model_providers.local_smoke.requires_openai_auth=false",
                "-c", "model_providers.local_smoke.supports_websockets=false",
                env={**os.environ, "CODEX_HOME": home},
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
                start_new_session=True,
            )
            notices = []
            identifier = 0

            async def receive():
                line = await asyncio.wait_for(process.stdout.readline(), 60)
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
                    self.assertNotIn("id", message, "activity must not request client-side dynamic tool execution")
                    notices.append(message)

            try:
                await rpc("initialize", {"clientInfo": {"name": "activity-smoke", "version": "0"}, "capabilities": {"experimentalApi": True}})
                process.stdin.write(b'{"method":"initialized"}\n')
                await process.stdin.drain()
                thread_id = (await rpc("thread/start", {"cwd": home, "approvalPolicy": "never", "sandbox": "danger-full-access"}))["thread"]["id"]
                cases = [("exec", "text('activity-marker')", not missing_host, "activity-marker" if not missing_host else "failed to spawn code-mode host")]
                if not missing_host:
                    cases.extend([
                        ("exec", "throw new Error('activity-failure')", False, "activity-failure"),
                        ("exec", "text(await tools.exec_command({cmd: 'printf nested-marker'}))", True, "nested-marker"),
                        ("exec", """
text(await tools.task_graph_apply({operations:[{op:"add",id:"graph_test",title:"Graph test"}]}));
text(await tools.task_graph_apply({operations:[
  {op:"add",id:"graph_probe",parent:"graph_test",title:"Probe"},
  {op:"update",id:"graph_probe",fields:{status:"in_progress",summary:"Testing"}},
  {op:"update",id:"graph_probe",fields:{status:"done",summary:"Verified"}},
  {op:"add",id:"graph_temp",parent:"graph_test",title:"Temporary node"},
  {op:"move",id:"graph_temp",parent:null},
  {op:"delete",id:"graph_temp"},
  {op:"restore",id:"graph_temp"},
  {op:"move",id:"graph_temp",parent:"graph_test"},
  {op:"update",id:"graph_temp",fields:{status:"done",summary:"Verified"}}
]}));
text(await tools.task_graph_read({id:"graph_temp"}));
text("graph-probe-passed");
""", True, "graph-probe-passed"),
                        ("wait", "{not valid JSON", False, "failed to parse function arguments"),
                    ])
                for index, (name, source, success, marker) in enumerate(cases):
                    call_id = f"local-call-{index}"
                    current.clear()
                    current["item"] = {"type": "custom_tool_call" if name == "exec" else "function_call", "call_id": call_id, "name": name, "input" if name == "exec" else "arguments": source}
                    notices.clear()
                    turn = (await rpc("turn/start", {"threadId": thread_id, "input": [{"type": "text", "text": "Local activity test"}]}))["turn"]
                    while not any(message.get("method") == "turn/completed" and message["params"]["turn"]["id"] == turn["id"] for message in notices):
                        notices.append(await receive())
                    self.assertFalse(any("id" in message for message in notices), "internal tools must not request client execution")
                    starts = [message["params"]["item"] for message in notices if message.get("method") == "item/started" and message["params"]["item"]["id"] == call_id]
                    ends = [message["params"]["item"] for message in notices if message.get("method") == "item/completed" and message["params"]["item"]["id"] == call_id]
                    self.assertEqual(len(starts), 1)
                    self.assertEqual(len(ends), 1)
                    self.assertEqual(starts[0]["status"], "inProgress")
                    self.assertEqual(ends[0]["success"], success)
                    self.assertIn(marker, json.dumps(ends[0]))
                    history = await rpc("thread/items/list", {"threadId": thread_id, "turnId": turn["id"], "limit": 100})
                    saved = [entry["item"] for entry in history["data"] if entry["item"]["id"] == call_id]
                    self.assertEqual(len(saved), 1)
                    self.assertEqual(saved[0]["success"], success)
                    self.assertIn(marker, json.dumps(saved[0]))
                    if marker == "graph-probe-passed":
                        output = json.dumps(saved[0]["contentItems"])
                        self.assertNotIn(thread_id, output)
                        self.assertNotIn("transaction_id", output)
                        self.assertNotIn("assignment_id", output)
                        self.assertIn("write", output)
                        node = (await rpc("thread/taskGraph", {"threadId": thread_id, "request": {"op": "read", "id": "graph_temp"}}))["result"]
                        self.assertEqual((node["parent"], node["status"], node["deleted"]), ("graph_test", "done", False))
                        self.assertEqual(node["owner"], thread_id)
                expected_turns = len(cases)
                if not missing_host:
                    current.clear()
                    current["item"] = {"type": "custom_tool_call", "call_id": "cancel-call", "name": "exec", "input": "await new Promise(() => {});"}
                    notices.clear()
                    turn = (await rpc("turn/start", {"threadId": thread_id, "input": [{"type": "text", "text": "Local interruption test"}]}))["turn"]
                    while not any(message.get("method") == "item/started" and message["params"]["item"]["id"] == "cancel-call" for message in notices):
                        notices.append(await receive())
                    await rpc("turn/interrupt", {"threadId": thread_id, "turnId": turn["id"]})
                    while not any(message.get("method") == "turn/completed" and message["params"]["turn"]["id"] == turn["id"] for message in notices):
                        notices.append(await receive())
                    completed = next(message["params"]["turn"] for message in notices if message.get("method") == "turn/completed" and message["params"]["turn"]["id"] == turn["id"])
                    self.assertEqual(completed["status"], "interrupted")
                    history = await rpc("thread/items/list", {"threadId": thread_id, "turnId": turn["id"], "limit": 100})
                    saved = next(entry["item"] for entry in history["data"] if entry["item"]["id"] == "cancel-call")
                    self.assertFalse(saved["success"])
                    self.assertIn("interrupted", json.dumps(saved["contentItems"]))
                    expected_turns += 1
                await rpc("thread/unsubscribe", {"threadId": thread_id})
                resumed = await rpc("thread/resume", {"threadId": thread_id, "initialTurnsPage": {"limit": 40, "itemsView": "full"}})
                self.assertEqual(len(resumed["initialTurnsPage"]["data"]), expected_turns)
                for turn in resumed["initialTurnsPage"]["data"]:
                    self.assertEqual(sum(item["type"] == "dynamicToolCall" and item.get("namespace") == "code_mode" for item in turn["items"]), 1)
            finally:
                process.stdin.close()
                try:
                    await asyncio.wait_for(process.wait(), 10)
                except asyncio.TimeoutError:
                    os.killpg(process.pid, signal.SIGTERM)
                    try:
                        await asyncio.wait_for(process.wait(), 10)
                    except asyncio.TimeoutError:
                        os.killpg(process.pid, signal.SIGKILL)
                        await process.wait()
                server.close()
                await server.wait_closed()


if __name__ == "__main__":
    unittest.main()
