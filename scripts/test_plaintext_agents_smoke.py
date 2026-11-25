import asyncio
import gzip
import json
import os
import signal
import tempfile
import unittest


def invalid_reserved_message_tool(tools):
    for namespace in tools:
        if namespace.get("name") != "collaboration":
            continue
        for tool in namespace.get("tools", []):
            if tool.get("name") not in {"spawn_agent", "send_message", "followup_task"}:
                continue
            message = tool.get("parameters", {}).get("properties", {}).get("message", {})
            if message.get("encrypted") is not True:
                return f"collaboration.{tool['name']}"
    return None


class ReservedMessageSchemaTests(unittest.TestCase):
    def test_reserved_message_schema_requires_encryption_annotation(self):
        for name in ["spawn_agent", "send_message", "followup_task"]:
            for encrypted in [None, False, True]:
                with self.subTest(tool=name, encrypted=encrypted):
                    message = {"type": "string"}
                    if encrypted is not None:
                        message["encrypted"] = encrypted
                    tools = [{"name": "collaboration", "tools": [{
                        "name": name, "parameters": {"properties": {"message": message}},
                    }]}]
                    self.assertEqual(
                        invalid_reserved_message_tool(tools),
                        None if encrypted is True else f"collaboration.{name}",
                    )


@unittest.skipUnless(os.environ.get("CODEX_PLAINTEXT_AGENTS_SMOKE_BIN"), "set CODEX_PLAINTEXT_AGENTS_SMOKE_BIN to the freshly built DIY CLI")
class PlaintextAgentsSmokeTests(unittest.IsolatedAsyncioTestCase):
    async def test_reserved_schemas_and_explicit_plaintext_compatibility(self):
        current = {}
        root_marker = "Local plaintext agent smoke root"
        child_received = asyncio.Event()

        async def respond(reader, writer):
            try:
                header = await reader.readuntil(b"\r\n\r\n")
                lines = header.decode().split("\r\n")
                headers = dict(line.lower().split(": ", 1) for line in lines[1:] if ": " in line)
                body = await reader.readexactly(int(headers.get("content-length", "0")))
                if headers.get("content-encoding") == "gzip":
                    body = gzip.decompress(body)
                if lines[0].startswith("POST ") and "responses" in lines[0]:
                    request = json.loads(body)
                    invalid_tool = invalid_reserved_message_tool(request.get("tools", []))
                    if invalid_tool:
                        response = json.dumps({"error": {
                            "message": f"Function '{invalid_tool}' is reserved for use by this model and must match the configured schema.",
                            "param": "tools", "type": "invalid_request_error",
                        }}).encode()
                        writer.write(f"HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nContent-Length: {len(response)}\r\nConnection: close\r\n\r\n".encode() + response)
                        await writer.drain()
                        return
                    root = any(item.get("role") == "user" and root_marker in json.dumps(item) for item in request["input"])
                    if root:
                        current.setdefault("requests", []).append(request)
                    else:
                        current["child_request"] = request
                        child_received.set()
                    if root and not current.get("sent"):
                        current["sent"] = True
                        item = {"type": "function_call", "name": "spawn_agent", "namespace": "collaboration", "call_id": current["call_id"], "arguments": json.dumps({"task_name": "worker", "message": current["message"], "fork_turns": "none"})}
                        if current["fields"] is not None:
                            item["encrypted_function_args"] = current["fields"]
                    else:
                        item = {"type": "message", "role": "assistant", "id": "local-done", "content": [{"type": "output_text", "text": "Local smoke complete"}]}
                    events = [
                        {"type": "response.created", "response": {"id": "local-response"}},
                        {"type": "response.output_item.done", "item": item},
                        {"type": "response.completed", "response": {"id": "local-response", "usage": {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0}}},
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
        with tempfile.TemporaryDirectory(prefix="codex2-plaintext-agents-") as home:
            process = await asyncio.create_subprocess_exec(
                os.environ["CODEX_PLAINTEXT_AGENTS_SMOKE_BIN"], "app-server", "--stdio", "--enable", "multi_agent_v2",
                "-c", 'model="gpt-5.4"', "-c", 'model_provider="local_smoke"',
                "-c", 'model_providers.local_smoke.name="Local smoke"',
                "-c", 'model_providers.local_smoke.wire_api="responses"',
                "-c", f'model_providers.local_smoke.base_url="http://127.0.0.1:{port}/v1"',
                "-c", "model_providers.local_smoke.requires_openai_auth=false",
                "-c", "model_providers.local_smoke.supports_websockets=false",
                env={**os.environ, "CODEX_HOME": home}, stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, start_new_session=True,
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

            try:
                await rpc("initialize", {"clientInfo": {"name": "plaintext-agent-smoke", "version": "0"}, "capabilities": {"experimentalApi": True}})
                process.stdin.write(b'{"method":"initialized"}\n')
                await process.stdin.drain()
                for index, fields in enumerate([None, [], ["other"], ["message"]]):
                    with self.subTest(encrypted_function_args=fields):
                        current.clear()
                        current.update(fields=fields, call_id=f"local-spawn-{index}", message=f"public-task-{index}: inspect local task metadata")
                        child_received.clear()
                        notices.clear()
                        thread_id = (await rpc("thread/start", {"cwd": home}))["thread"]["id"]
                        turn = (await rpc("turn/start", {"threadId": thread_id, "input": [{"type": "text", "text": root_marker}]}))["turn"]
                        while not any(message.get("method") == "turn/completed" and message["params"].get("threadId") == thread_id for message in notices):
                            notices.append(await receive())
                        completed = next(message["params"]["turn"] for message in notices if message.get("method") == "turn/completed" and message["params"].get("threadId") == thread_id)
                        self.assertEqual(completed["status"], "completed", completed.get("error"))
                        await asyncio.wait_for(child_received.wait(), 30)
                        namespace = next(tool for tool in current["requests"][0]["tools"] if tool.get("name") == "collaboration")
                        for name in ["spawn_agent", "send_message", "followup_task"]:
                            tool = next(tool for tool in namespace["tools"] if tool["name"] == name)
                            self.assertIs(tool["parameters"]["properties"]["message"]["encrypted"], True)
                        history = await rpc("thread/items/list", {"threadId": thread_id, "turnId": turn["id"], "limit": 100})
                        started = next(entry["item"] for entry in history["data"] if entry["item"]["type"] == "subAgentActivity" and entry["item"]["kind"] == "started")
                        content = [part for item in current["child_request"]["input"] if item.get("type") == "agent_message" for part in item.get("content", [])]
                        if fields != []:
                            self.assertFalse(started.get("prompt"))
                            self.assertTrue(any(part.get("encrypted_content") == current["message"] for part in content))
                        else:
                            self.assertEqual(started["prompt"], current["message"])
                            self.assertTrue(any(current["message"] in part.get("text", "") for part in content))
                            self.assertFalse(any(part.get("type") == "encrypted_content" for part in content))
                        await rpc("thread/unsubscribe", {"threadId": thread_id})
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
