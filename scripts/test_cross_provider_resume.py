import asyncio
import gzip
import json
import os
from pathlib import Path
import signal
import tempfile
import unittest


@unittest.skipUnless(os.environ.get("CODEX_CROSS_PROVIDER_BIN"), "set CODEX_CROSS_PROVIDER_BIN to a freshly built CLI")
class CrossProviderResumeTests(unittest.IsolatedAsyncioTestCase):
    async def test_resume_uses_current_provider_after_original_definition_is_removed(self):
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
                    payload = json.loads(body)
                    captured.append((lines[0].split()[1], payload))
                    identity = f"provider-test-{len(captured)}"
                    events = [
                        {"type": "response.created", "response": {"id": identity}},
                        {"type": "response.output_item.done", "item": {
                            "type": "message", "role": "assistant", "id": f"message-{identity}",
                            "content": [{"type": "output_text", "text": "Provider test complete."}],
                        }},
                        {"type": "response.completed", "response": {"id": identity, "usage": {
                            "input_tokens": 10, "output_tokens": 10, "total_tokens": 20,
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
        process = None
        request_id = 0
        notices = []

        async def receive():
            line = await asyncio.wait_for(process.stdout.readline(), 30)
            self.assertTrue(line, "app-server exited unexpectedly")
            return json.loads(line)

        async def rpc(method, params):
            nonlocal request_id
            request_id += 1
            identifier = request_id
            process.stdin.write((json.dumps({"id": identifier, "method": method, "params": params}) + "\n").encode())
            await process.stdin.drain()
            while True:
                message = await receive()
                if message.get("id") == identifier:
                    self.assertNotIn("error", message, message.get("error"))
                    return message["result"]
                notices.append(message)

        async def start(home):
            nonlocal process
            process = await asyncio.create_subprocess_exec(
                os.environ["CODEX_CROSS_PROVIDER_BIN"], "app-server", "--stdio",
                env={**os.environ, "CODEX_HOME": home}, start_new_session=True,
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )
            await rpc("initialize", {"clientInfo": {"name": "cross-provider-smoke", "version": "0"}, "capabilities": {"experimentalApi": True}})
            process.stdin.write(b'{"method":"initialized"}\n')
            await process.stdin.drain()

        async def stop():
            nonlocal process
            if process is None or process.returncode is not None:
                return
            process.stdin.close()
            try:
                await asyncio.wait_for(process.wait(), 15)
            except asyncio.TimeoutError:
                os.killpg(process.pid, signal.SIGKILL)
                await process.wait()
            process = None

        async def turn(thread_id, text):
            notices.clear()
            started = await rpc("turn/start", {"threadId": thread_id, "input": [{"type": "text", "text": text}]})
            identifier = started["turn"]["id"]
            while True:
                for message in notices:
                    if message.get("method") == "turn/completed" and message.get("params", {}).get("turn", {}).get("id") == identifier:
                        self.assertEqual(message["params"]["turn"]["status"], "completed", message)
                        return
                notices.append(await receive())

        def config(selected, providers):
            model = "gpt-5.4" if selected == "provider_a" else "gpt-5.1-codex"
            effort = "high" if selected == "provider_a" else "low"
            text = f'model_provider="{selected}"\nmodel="{model}"\nmodel_reasoning_effort="{effort}"\n'
            for provider in providers:
                text += f'\n[model_providers.{provider}]\nname="{provider}"\nbase_url="http://127.0.0.1:{port}/{provider}/v1"\nwire_api="responses"\nrequires_openai_auth=false\nsupports_websockets=false\n'
            return text

        try:
            with tempfile.TemporaryDirectory(prefix="codex2-provider-test-") as home:
                path = Path(home) / "config.toml"
                path.write_text(config("provider_a", ["provider_a", "provider_b"]))
                await start(home)
                thread = (await rpc("thread/start", {"cwd": home}))["thread"]["id"]
                original = "Keep this original user message across providers."
                await turn(thread, original)
                self.assertEqual(captured[-1][0], "/provider_a/v1/responses")
                path.write_text(config("provider_b", ["provider_b"]))
                await turn(thread, "A loaded thread may safely finish on its existing connection.")
                self.assertEqual(captured[-1][0], "/provider_a/v1/responses")
                await stop()
                await start(home)
                listed = await rpc("thread/list", {"modelProviders": [], "limit": 100})
                self.assertIn(thread, [entry["id"] for entry in listed["data"]])
                resumed = await rpc("thread/resume", {"threadId": thread, "excludeTurns": True})
                self.assertEqual(resumed["thread"]["id"], thread)
                self.assertEqual(resumed["modelProvider"], "provider_b")
                self.assertEqual(resumed["model"], "gpt-5.1-codex")
                self.assertEqual(resumed["reasoningEffort"], "low")
                await turn(thread, "Continue this same thread using provider B.")
                self.assertEqual(captured[-1][0], "/provider_b/v1/responses")
                self.assertIn(original, json.dumps(captured[-1][1]))
                self.assertNotIn("[model_providers.provider_a]", path.read_text())
        finally:
            await stop()
            server.close()
            await server.wait_closed()


if __name__ == "__main__":
    unittest.main()
