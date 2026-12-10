import asyncio
import gzip
import json
import os
from pathlib import Path
import signal
import tempfile
import unittest


@unittest.skipUnless(os.environ.get("CODEX_BLUEPRINT_SMOKE_BIN"), "set CODEX_BLUEPRINT_SMOKE_BIN to a freshly built CLI")
class BlueprintSmokeTests(unittest.IsolatedAsyncioTestCase):
    async def test_shared_design_tools_conflicts_and_resume(self):
        captured = []
        step = 0
        designer_marker = "Blueprint designer smoke request"

        async def respond(reader, writer):
            nonlocal step
            try:
                header = await reader.readuntil(b"\r\n\r\n")
                lines = header.decode().split("\r\n")
                headers = dict(line.lower().split(": ", 1) for line in lines[1:] if ": " in line)
                body = await reader.readexactly(int(headers.get("content-length", "0")))
                if headers.get("content-encoding") == "gzip":
                    body = gzip.decompress(body)
                if lines[0].startswith("POST ") and "responses" in lines[0]:
                    request = json.loads(body)
                    captured.append(request)
                    designing = designer_marker in json.dumps(request.get("input", []))
                    if designing and step < 2:
                        name = "blueprint_read" if step == 0 else "blueprint_apply"
                        arguments = {} if step == 0 else {"operations": [
                            {"op": "add_node", "node": {"id": "research", "kind": "task", "title": "Research sources"}},
                            {"op": "add_node", "node": {"id": "review", "kind": "gate", "title": "Review findings"}},
                            {"op": "add_edge", "from": "research", "to": "review"},
                        ]}
                        item = {"type": "function_call", "name": name, "call_id": f"blueprint-call-{step}", "arguments": json.dumps(arguments)}
                        step += 1
                    else:
                        item = {"type": "message", "role": "assistant", "id": f"blueprint-message-{len(captured)}", "content": [{"type": "output_text", "text": "Design saved."}]}
                    identity = f"blueprint-response-{len(captured)}"
                    events = [
                        {"type": "response.created", "response": {"id": identity}},
                        {"type": "response.output_item.done", "item": item},
                        {"type": "response.completed", "response": {"id": identity, "usage": {"input_tokens": 10, "output_tokens": 10, "total_tokens": 20}}},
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
        process = None
        identifier = 0
        notices = []

        async def receive():
            line = await asyncio.wait_for(process.stdout.readline(), 40)
            self.assertTrue(line, "app-server exited unexpectedly")
            return json.loads(line)

        async def rpc(method, params, expected_error=False):
            nonlocal identifier
            identifier += 1
            request_id = identifier
            process.stdin.write((json.dumps({"id": request_id, "method": method, "params": params}) + "\n").encode())
            await process.stdin.drain()
            while True:
                message = await receive()
                if message.get("id") == request_id:
                    if expected_error:
                        self.assertIn("error", message)
                        return message["error"]
                    self.assertNotIn("error", message, message.get("error"))
                    return message["result"]
                notices.append(message)

        async def workflow(action, **fields):
            return (await rpc("workflow", {"request": {"action": action, **fields}}))["result"]

        async def start(home):
            nonlocal process
            process = await asyncio.create_subprocess_exec(
                os.environ["CODEX_BLUEPRINT_SMOKE_BIN"], "app-server", "--stdio",
                env={**os.environ, "CODEX_HOME": home}, start_new_session=True,
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )
            await rpc("initialize", {"clientInfo": {"name": "blueprint-smoke", "version": "0"}, "capabilities": {"experimentalApi": True}})
            process.stdin.write(b'{"method":"initialized"}\n')
            await process.stdin.drain()

        async def stop():
            nonlocal process
            if process is None:
                return
            if process.returncode is None:
                process.stdin.close()
                try:
                    await asyncio.wait_for(process.wait(), 10)
                except asyncio.TimeoutError:
                    os.killpg(process.pid, signal.SIGKILL)
                    await process.wait()
            process = None

        async def turn(thread_id, text):
            notices.clear()
            response = await rpc("turn/start", {"threadId": thread_id, "input": [{"type": "text", "text": text}]})
            turn_id = response["turn"]["id"]
            while True:
                completed = next((message for message in notices if message.get("method") == "turn/completed" and message.get("params", {}).get("turn", {}).get("id") == turn_id), None)
                if completed:
                    self.assertEqual(completed["params"]["turn"]["status"], "completed", completed)
                    return
                notices.append(await receive())

        try:
            with tempfile.TemporaryDirectory(prefix="codex2-blueprint-smoke-") as home:
                Path(home, "config.toml").write_text(
                    'model="gpt-5.4"\nmodel_provider="blueprint_smoke"\n'
                    '[model_providers.blueprint_smoke]\nname="Blueprint smoke"\n'
                    f'base_url="http://127.0.0.1:{port}/v1"\nwire_api="responses"\n'
                    'requires_openai_auth=false\nsupports_websockets=false\n'
                )
                await start(home)
                plain = (await rpc("thread/start", {"cwd": home}))["thread"]["id"]
                await turn(plain, "Ordinary conversation smoke request")
                self.assertNotIn("blueprint_read", json.dumps(captured[-1].get("tools", [])))
                await workflow("subscribe", project=home)
                blueprint = (await workflow("create", project=home, title="Shared design"))["blueprint"]
                identity = blueprint["id"]
                while not any(message.get("method") == "workflow/updated" and message.get("params", {}).get("id") == identity for message in notices):
                    notices.append(await receive())
                notification = next(message["params"] for message in notices if message.get("method") == "workflow/updated" and message["params"].get("id") == identity)
                self.assertEqual(notification["project"], home)
                self.assertEqual(notification["revision"], 1)
                self.assertNotIn("nodes", notification)
                designer = (await rpc("thread/start", {"cwd": home}))["thread"]["id"]
                await workflow("bind", id=identity, thread_id=designer)
                await turn(designer, designer_marker)
                self.assertEqual(step, 2)
                saved = (await workflow("read", id=identity))["blueprint"]
                self.assertEqual(saved["nodes"][0]["id"], "research")
                self.assertEqual([node["id"] for node in saved["nodes"]], ["research", "review"])
                self.assertEqual(saved["edges"], [{"from": "research", "to": "review"}])
                self.assertEqual(saved["revision"], 2)
                design_request = next(request for request in captured if "blueprint_read" in json.dumps(request.get("tools", [])))
                self.assertIn("blueprint_apply", json.dumps(design_request["tools"]))
                self.assertIn("You are the Blueprint agent", json.dumps(design_request))
                self.assertIn("A prose plan alone does not update the canvas", json.dumps(design_request))
                self.assertIn("<workflow_blueprint>", json.dumps(design_request))
                tool = next(tool for tool in design_request["tools"] if tool.get("name") == "blueprint_apply")
                self.assertNotIn("base_revision", json.dumps(tool["parameters"]))
                await workflow("apply", id=identity, base_revision=2, operations=[{"op": "update_node", "id": "research", "fields": {"title": "User title"}}])
                conflict = await rpc("workflow", {"request": {"action": "apply", "id": identity, "base_revision": 2, "operations": [{"op": "update_node", "id": "research", "fields": {"title": "Stale title"}}, {"op": "add_node", "node": {"id": "should_not_exist", "kind": "task", "title": "Invalid batch"}}]}}, expected_error=True)
                self.assertEqual(conflict["data"]["kind"], "conflict")
                saved = (await workflow("read", id=identity))["blueprint"]
                self.assertEqual(len(saved["nodes"]), 2)
                self.assertEqual(saved["nodes"][0]["title"], "User title")
                merged = (await workflow("apply", id=identity, base_revision=2, operations=[{"op": "update_node", "id": "research", "fields": {"goal": "Independent field"}}]))["blueprint"]
                self.assertEqual(merged["nodes"][0]["title"], "User title")
                published = (await workflow("publish", id=identity, base_revision=merged["revision"]))["blueprint"]
                undone = (await workflow("undo", id=identity, base_revision=published["revision"]))["blueprint"]
                self.assertEqual(undone["nodes"][0]["goal"], "")
                supervisor = (await rpc("thread/start", {"cwd": home}))["thread"]["id"]
                await workflow("bind", id=identity, thread_id=supervisor, role="supervisor")
                self.assertEqual((await workflow("designers", id=identity, role="supervisor"))["threads"], [supervisor])
                sessions = (await workflow("sessions"))["sessions"]
                self.assertEqual([row["thread_id"] for row in sessions], [designer])
                await turn(supervisor, "Inspect the shared blueprint as supervisor")
                self.assertIn("You are the Supervisor agent", json.dumps(captured[-1]))
                self.assertIn("blueprint_read", json.dumps(captured[-1].get("tools", [])))
                invalid_role = await rpc("workflow", {"request": {"action": "bind", "id": identity, "thread_id": supervisor, "role": "designer"}}, expected_error=True)
                self.assertIn("already bound", invalid_role["message"])
                await stop()
                await start(home)
                self.assertEqual((await workflow("designers", id=identity))["threads"], [designer])
                self.assertEqual((await workflow("designers", id=identity, role="supervisor"))["threads"], [supervisor])
                await rpc("thread/resume", {"threadId": supervisor, "excludeTurns": True})
                await turn(supervisor, "Resume supervision after backend restart")
                self.assertIn("You are the Supervisor agent", json.dumps(captured[-1]))
                await rpc("thread/resume", {"threadId": designer, "excludeTurns": True})
                before = len(captured)
                await turn(designer, "Resume the saved design conversation")
                self.assertGreater(len(captured), before)
                self.assertIn("blueprint_read", json.dumps(captured[-1].get("tools", [])))
                self.assertTrue(Path(home, "workflows", "workflow.sqlite").is_file())
        finally:
            await stop()
            server.close()
            await server.wait_closed()


if __name__ == "__main__":
    unittest.main()
