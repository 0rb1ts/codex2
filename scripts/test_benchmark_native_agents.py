import asyncio
import gzip
import json
import os
from pathlib import Path
import tempfile
import unittest

from benchmark_blueprint_adaptive import wait_socket
from benchmark_complex_host import BudgetedClient, context_catalog
from benchmark_native_relay import NativeResponsesRelay
from benchmark_blueprint_metrics import native_wire_ledger


@unittest.skipUnless(os.environ.get("CODEX_BENCHMARK_SMOKE_BIN"), "set CODEX_BENCHMARK_SMOKE_BIN for the local native-agent integration test")
class NativeAgentSmokeTests(unittest.IsolatedAsyncioTestCase):
    async def test_ordinary_codex_spawns_real_child_and_accounts_for_both(self):
        captured = []
        failures = []
        spawned = False
        child_answered = asyncio.Event()

        async def respond(reader, writer):
            nonlocal spawned
            try:
                header = (await reader.readuntil(b"\r\n\r\n")).decode()
                headers = dict(line.lower().split(": ", 1) for line in header.split("\r\n")[1:] if ": " in line)
                body = await reader.readexactly(int(headers.get("content-length", "0")))
                if headers.get("content-encoding") == "gzip":
                    body = gzip.decompress(body)
                if header.startswith("POST ") and "responses" in header.split("\r\n")[0]:
                    request = json.loads(body)
                    captured.append(request)
                    request_number = len(captured)
                    root_request = "NATIVE_ROOT_SMOKE" in json.dumps(request.get("input", []))
                    if root_request and not spawned:
                        self.assertIn("multi_agent_v1", json.dumps(request.get("tools", [])))
                        self.assertNotIn("workflow_runtime", json.dumps(request.get("tools", [])))
                        item = {"type": "function_call", "name": "spawn_agent", "namespace": "multi_agent_v1", "call_id": "native-spawn", "arguments": json.dumps({"message": "NATIVE_CHILD_SMOKE: reply done", "model": "deepseek-v4.1-flash", "reasoning_effort": "high"})}
                        spawned = True
                    else:
                        if root_request:
                            await asyncio.wait_for(child_answered.wait(), 10)
                        else:
                            child_answered.set()
                        item = {"type": "message", "role": "assistant", "id": "message-" + str(request_number), "content": [{"type": "output_text", "text": "Done."}]}
                    identity = "native-response-" + str(request_number)
                    events = [
                        {"type": "response.created", "response": {"id": identity}},
                        {"type": "response.output_item.done", "item": item},
                        {"type": "response.completed", "response": {"id": identity, "usage": {"input_tokens": 10, "output_tokens": 10, "total_tokens": 20}}},
                    ]
                    response = "".join("event: " + event["type"] + "\ndata: " + json.dumps(event) + "\n\n" for event in events).encode()
                    content_type = "text/event-stream"
                else:
                    response = b'{"data":[],"models":[]}'
                    content_type = "application/json"
                writer.write((f"HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {len(response)}\r\nConnection: close\r\n\r\n").encode() + response)
                await writer.drain()
            except Exception as error:
                failures.append(error)
            finally:
                writer.close()
                await writer.wait_closed()

        server = await asyncio.start_server(respond, "127.0.0.1", 0)
        port = server.sockets[0].getsockname()[1]
        process = None
        client = None
        relay = None
        temporary_context = tempfile.TemporaryDirectory(prefix="c2-native-bench-")
        try:
            with temporary_context as temporary:
                root = Path(temporary)
                home = root / "home"
                home.mkdir()
                workspace = root / "baseline"
                workspace.mkdir()
                relay = await NativeResponsesRelay(f"http://127.0.0.1:{port}/v1", root / "native-requests.jsonl").start()
                catalog = context_catalog(home, {"context_window": 500000})
                (home / "config.toml").write_text(
                    'model="deepseek-v4.1-flash"\nmodel_provider="SELF"\nmodel_reasoning_effort="high"\n'
                    f'model_catalog_json={json.dumps(str(catalog))}\nmodel_context_window=500000\nmodel_auto_compact_token_limit=400000\n'
                    '[features]\nmulti_agent=false\nmulti_agent_v2=false\n'
                    '[agents]\nenabled=false\nmax_concurrent_threads_per_session=2\nmax_depth=1\n'
                    'default_subagent_model="deepseek-v4.1-flash"\ndefault_subagent_reasoning_effort="high"\n'
                    '[model_providers.SELF]\nname="Local fake provider"\nwire_api="responses"\nrequires_openai_auth=false\n'
                    f'base_url={json.dumps(relay.base_url)}\n'
                )
                socket = root / "rpc.sock"
                process = await asyncio.create_subprocess_exec(os.environ["CODEX_BENCHMARK_SMOKE_BIN"], "app-server", "--listen", "unix://" + str(socket), env={**os.environ, "CODEX_HOME": str(home)}, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
                await wait_socket(process, socket)
                task = {"normal_codex": True, "budget": 1000, "dependencies": root}
                client = BudgetedClient(root, socket, task, root / "bin")
                client.permissions = ":workspace"
                client.phase = "baseline"
                await client.connect()
                identity = await client.thread(workspace, "Ordinary smoke")
                client.baseline_id = identity
                await asyncio.wait_for(client.turn(identity, "NATIVE_ROOT_SMOKE: delegate a short task", timeout=30), 35)
                evidence = await client.freeze_baseline()
                self.assertFalse(failures, failures)
                self.assertEqual(len(evidence["thread_ids"]), 2, evidence)
                self.assertEqual(evidence["total_reported_tokens"], 60, evidence)
                _, wire_audit = native_wire_ledger(root / "native-requests.jsonl", client.family.responses)
                self.assertTrue(wire_audit["complete_and_consistent"], wire_audit)
                self.assertEqual(wire_audit["unique_reported_tokens"], 60)
                self.assertTrue(all(request["model"] == "deepseek-v4.1-flash" for request in captured))
                self.assertTrue(all(request["reasoning"]["effort"] == "high" for request in captured))
                records = [json.loads(line) for path in (home / "sessions").rglob("*.jsonl") for line in path.read_text().splitlines()]
                starts = [record["payload"] for record in records if record["type"] == "event_msg" and record["payload"].get("type") == "task_started"]
                self.assertTrue(starts)
                self.assertTrue(all(start["model_context_window"] == 475000 for start in starts), starts)
        finally:
            if os.environ.get("CODEX_BENCHMARK_SMOKE_TRACE"):
                Path(os.environ["CODEX_BENCHMARK_SMOKE_TRACE"]).write_text(json.dumps({"requests": captured, "failures": [str(error) for error in failures], "events": client.events if client else []}, ensure_ascii=False, indent=2))
            if client:
                await client.close()
            if process and process.returncode is None:
                process.terminate()
                await asyncio.wait_for(process.wait(), 10)
            if relay:
                await relay.close()
            server.close()
            await server.wait_closed()
            temporary_context.cleanup()


if __name__ == "__main__":
    unittest.main()
