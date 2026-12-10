import asyncio
import gzip
import json
import os
from pathlib import Path
import signal
import tempfile
import unittest


@unittest.skipUnless(os.environ.get("CODEX_BLUEPRINT_SMOKE_BIN"), "set CODEX_BLUEPRINT_SMOKE_BIN to a freshly built CLI")
class WorkflowRuntimeTests(unittest.IsolatedAsyncioTestCase):
    async def test_host_dispatch_reports_human_gate_and_persisted_worker_history(self):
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
                    request = json.loads(body)
                    captured.append(request)
                    tools = json.dumps(request.get("tools", []))
                    inputs = json.dumps(request.get("input", []))
                    if "node-chat-stop: wait" in inputs and "node-chat-after-stop" not in inputs:
                        await asyncio.sleep(3)
                    if "Supervisor ask node-chat-supervisor" in inputs and "supervisor-chat-call" not in inputs:
                        item = {"type": "function_call", "name": "workflow_runtime", "call_id": "supervisor-chat-call", "arguments": json.dumps({"action": "message", "node_id": "produce", "mode": "question", "text": "node-chat-supervisor-question: explain your saved work"})}
                    elif "workflow_report" in tools and "node-chat-continuation" in inputs and "worker-continuation-report" not in inputs:
                        item = {"type": "function_call", "name": "workflow_report", "call_id": "worker-continuation-report", "arguments": json.dumps({"status": "done", "summary": "Additional work completed", "validation": "Original history and workspace retained", "artifacts": []})}
                    elif "workflow_report" in tools and "worker-smoke-report" not in inputs:
                        await asyncio.sleep(2)
                        item = {"type": "function_call", "name": "workflow_report", "call_id": "worker-smoke-report", "arguments": json.dumps({"status": "done", "summary": "Runtime smoke result", "validation": "Task-scoped report recorded", "artifacts": []})}
                    else:
                        answer = "Read-only answer from the saved task context." if "workflow_report" not in tools and "node-chat-" in inputs else "Runtime worker finished."
                        item = {"type": "message", "role": "assistant", "id": f"msg-{len(captured)}", "content": [{"type": "output_text", "text": answer}]}
                    events = [
                        {"type": "response.created", "response": {"id": f"response-{len(captured)}"}},
                        {"type": "response.output_item.done", "item": item},
                        {"type": "response.completed", "response": {"id": f"response-{len(captured)}", "usage": {"input_tokens": 10, "output_tokens": 10, "total_tokens": 20}}},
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
        secondary = None
        identifier = 0
        notices = []
        diagnostics = []

        async def read_diagnostics(stream):
            async for line in stream:
                diagnostics.append(line.decode(errors="replace"))

        async def rpc(method, params):
            nonlocal identifier
            identifier += 1
            request_id = identifier
            process.stdin.write((json.dumps({"id": request_id, "method": method, "params": params}) + "\n").encode())
            await process.stdin.drain()
            while True:
                line = await asyncio.wait_for(process.stdout.readline(), 45)
                self.assertTrue(line, "app-server exited")
                message = json.loads(line)
                if message.get("id") == request_id:
                    self.assertNotIn("error", message, message.get("error"))
                    return message["result"]
                notices.append(message)

        async def workflow(action, **fields):
            return (await rpc("workflow", {"request": {"action": action, **fields}}))["result"]

        async def start_backend(home):
            nonlocal process
            process = await asyncio.create_subprocess_exec(
                os.environ["CODEX_BLUEPRINT_SMOKE_BIN"], "app-server", "--stdio",
                env={**os.environ, "CODEX_HOME": home, "RUST_LOG": "codex_app_server=warn"}, start_new_session=True,
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            asyncio.create_task(read_diagnostics(process.stderr))
            await rpc("initialize", {"clientInfo": {"name": "runtime-smoke", "version": "0"}, "capabilities": {"experimentalApi": True}})
            process.stdin.write(b'{"method":"initialized"}\n')
            await process.stdin.drain()

        async def wait_node(run_id, node_id, status):
            for _ in range(80):
                run = (await workflow("run_read", id=run_id))["run"]
                node = next(node for node in run["nodes"] if node["id"] == node_id)
                if node["status"] == status:
                    return run, node
                if run["status"] == "paused":
                    detail = await workflow("run_read", id=run_id, node_id="produce")
                    self.fail(f"Unexpected pause: {detail}")
                await asyncio.sleep(0.1)
            self.fail(f"Timed out waiting for {node_id}: {run}\n{''.join(diagnostics[-12:])}")

        async def wait_attempt(run_id, attempt_id, status):
            for _ in range(100):
                detail = (await workflow("run_read", id=run_id, node_id="produce"))["run"]
                attempt = next(attempt for attempt in detail["attempts"] if attempt["id"] == attempt_id)
                if attempt["status"] == status:
                    return detail, attempt
                if attempt["status"] in ["failed", "needs_review", "recovery_required"]:
                    self.fail(f"Worker followup failed: {attempt}")
                await asyncio.sleep(0.1)
            self.fail(f"Timed out waiting for followup: {detail}")

        with tempfile.TemporaryDirectory(prefix="codex2-workflow-runtime-") as home:
            try:
                Path(home, "config.toml").write_text(
                    'model="gpt-5.4"\nmodel_provider="runtime_smoke"\nthread_unload_delay_secs=1\n'
                    '[model_providers.runtime_smoke]\nname="Workflow runtime smoke"\n'
                    f'base_url="http://127.0.0.1:{port}/v1"\nwire_api="responses"\n'
                    'requires_openai_auth=false\nsupports_websockets=false\n'
                )
                await start_backend(home)
                blueprint = (await workflow("create", project=home, title="Runtime smoke"))["blueprint"]
                supervisor = (await rpc("thread/start", {"cwd": home, "permissions": ":workspace", "approvalPolicy": "never"}))["thread"]["id"]
                await workflow("bind", id=blueprint["id"], thread_id=supervisor, role="supervisor")
                await workflow("apply", id=blueprint["id"], base_revision=1, operations=[
                    {"op": "put_workspace", "workspace": {"id": "relative", "kind": "existing", "title": "Project directory", "path": "."}},
                    {"op": "add_node", "node": {"id": "produce", "kind": "task", "title": "Produce result", "goal": "Produce runtime smoke result", "workspace": "relative"}},
                    {"op": "add_node", "node": {"id": "verify", "kind": "task", "title": "Verify result", "goal": "Verify the recorded producer result"}},
                    {"op": "add_node", "node": {"id": "accept", "kind": "gate", "title": "Human acceptance", "acceptance": "Review the producer report"}},
                    {"op": "add_edge", "from": "produce", "to": "verify"},
                    {"op": "add_edge", "from": "verify", "to": "accept"},
                ])
                run = (await workflow("run_start", id=blueprint["id"], supervisor_thread_id=supervisor))["run"]
                run_id = run["id"]
                await rpc("thread/unsubscribe", {"threadId": supervisor})
                secondary = await asyncio.create_subprocess_exec(
                    os.environ["CODEX_BLUEPRINT_SMOKE_BIN"], "app-server", "--stdio",
                    env={**os.environ, "CODEX_HOME": home}, start_new_session=True,
                    stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.DEVNULL,
                )
                secondary.stdin.write((json.dumps({"id": 1, "method": "initialize", "params": {"clientInfo": {"name": "second-runtime-smoke", "version": "0"}, "capabilities": {"experimentalApi": True}}}) + "\n").encode())
                await secondary.stdin.drain()
                while json.loads(await asyncio.wait_for(secondary.stdout.readline(), 20)).get("id") != 1:
                    pass
                secondary.stdin.write((json.dumps({"method": "initialized"}) + "\n" + json.dumps({"id": 2, "method": "workflow", "params": {"request": {"action": "run_read", "id": run_id}}}) + "\n").encode())
                await secondary.stdin.drain()
                while True:
                    reply = json.loads(await asyncio.wait_for(secondary.stdout.readline(), 20))
                    if reply.get("id") == 2:
                        self.assertIn("Another backend owns", reply["error"]["message"])
                        break
                secondary.stdin.close()
                await asyncio.wait_for(secondary.wait(), 10)
                run, gate = await wait_node(run_id, "accept", "waiting_approval")
                worker = next(node for node in run["nodes"] if node["id"] == "produce")["thread_id"]
                binding = (await workflow("worker_binding", thread_id=worker))["binding"]
                self.assertEqual(binding["run_id"], run_id)
                self.assertEqual(binding["node_id"], "produce")
                self.assertEqual(binding["status"], "done")
                self.assertTrue(binding["current"])
                self.assertIsNone((await workflow("worker_binding", thread_id=supervisor))["binding"])
                detail = (await workflow("run_read", id=run_id, node_id="produce"))["run"]
                self.assertEqual(detail["attempts"][0]["report"]["summary"], "Runtime smoke result")
                self.assertEqual(detail["attempts"][0]["workspace_path"], home)
                self.assertEqual(detail["attempts"][0]["status"], "done")
                self.assertGreater(run["total_tokens"], 0)
                self.assertEqual(len(detail["attempts"]), 1)
                history = await rpc("thread/read", {"threadId": worker, "includeTurns": True})
                self.assertIn("Runtime worker finished.", json.dumps(history))
                self.assertIn("Produce runtime smoke result", json.dumps(history))
                initial_settings = await rpc("thread/resume", {"threadId": worker, "excludeTurns": True})
                self.assertEqual(initial_settings["sandbox"]["type"], "workspaceWrite")
                worker_requests = [request for request in captured if "workflow_report" in json.dumps(request.get("tools", []))]
                self.assertGreaterEqual(len(worker_requests), 2)
                self.assertNotIn("blueprint_apply", json.dumps(worker_requests[0]["tools"]))
                self.assertNotIn("spawn_agent", json.dumps(worker_requests[0]["tools"]))
                side = await rpc("thread/fork", {"threadId": worker, "excludeTurns": True, "deferGoalContinuation": True, "sandbox": "read-only", "approvalPolicy": "on-request", "developerInstructions": "Answer only the side question. The source worker is unchanged."})
                self.assertNotEqual(side["thread"]["id"], worker)
                self.assertEqual(side["sandbox"]["type"], "readOnly")
                temporary = await rpc("thread/fork", {"threadId": worker, "ephemeral": True, "excludeTurns": True, "threadSource": "web_btw", "sandbox": "read-only", "approvalPolicy": "never", "config": {"thread_unload_delay_secs": 1, "features.multi_agent": False, "features.multi_agent_v2": False}, "developerInstructions": "Answer only the temporary question from the inherited snapshot. Do not continue the source task or record task outcomes."})
                temporary_id = temporary["thread"]["id"]
                self.assertTrue(temporary["thread"]["ephemeral"])
                await rpc("turn/start", {"threadId": temporary_id, "input": [{"type": "text", "text": "node-chat-btw: explain the original producer result"}]})
                for _ in range(80):
                    await rpc("thread/loaded/list", {})
                    if any(notice.get("method") == "turn/completed" and notice.get("params", {}).get("threadId") == temporary_id for notice in notices):
                        break
                    await asyncio.sleep(0.1)
                self.assertTrue(any(notice.get("method") == "turn/completed" and notice.get("params", {}).get("threadId") == temporary_id for notice in notices))
                self.assertNotIn(temporary_id, [thread["id"] for thread in (await rpc("thread/list", {}))["data"]])
                self.assertFalse(list(Path(home).rglob(f"*{temporary_id}*.jsonl")))
                original_history = await rpc("thread/read", {"threadId": worker, "includeTurns": True})
                self.assertNotIn("node-chat-btw", json.dumps(original_history))
                await rpc("thread/unsubscribe", {"threadId": temporary_id})
                await workflow("run_gate_decide", id=run_id, node_id="accept", review_key=gate["review_key"], decision="approved", note="Verified")
                self.assertEqual((await workflow("run_read", id=run_id))["run"]["status"], "completed")
                accepted = (await workflow("run_read", id=run_id))["run"]["nodes"]
                process.stdin.close()
                await asyncio.wait_for(process.wait(), 10)
                await start_backend(home)
                self.assertNotIn(worker, (await rpc("thread/loaded/list", {}))["data"])
                cold_settings = await rpc("thread/resume", {"threadId": worker, "excludeTurns": True})
                self.assertEqual(cold_settings["sandbox"]["type"], "workspaceWrite", "Cold resume must retain the worker's permissions")
                process.stdin.close()
                await asyncio.wait_for(process.wait(), 10)
                await start_backend(home)
                self.assertNotIn(worker, (await rpc("thread/loaded/list", {}))["data"])
                question = await workflow("run_message", id=run_id, node_id="produce", thread_id=worker, mode="question", client_id="node-chat-question", input=[{"type": "text", "text": "node-chat-question: explain your result"}])
                detail, answered = await wait_attempt(run_id, question["attempt_id"], "answered")
                self.assertEqual(answered["thread_id"], worker)
                self.assertEqual(answered["workspace_path"], home)
                self.assertEqual((await workflow("run_read", id=run_id))["run"]["nodes"], accepted)
                self.assertEqual(detail["run_status"], "completed")
                question_request = next(request for request in captured if "node-chat-question: explain" in json.dumps(request.get("input", [])))
                self.assertIn("read-only question", json.dumps(question_request))
                self.assertNotIn("workflow_report", json.dumps(question_request.get("tools", [])))
                self.assertIn("Produce runtime smoke result", json.dumps(question_request))
                restored = await rpc("thread/resume", {"threadId": worker, "excludeTurns": True})
                self.assertEqual(restored["sandbox"]["type"], "workspaceWrite")
                history = await rpc("thread/read", {"threadId": worker, "includeTurns": True})
                self.assertIn("Read-only answer from the saved task context", json.dumps(history))
                followup = await workflow("run_message", id=run_id, node_id="produce", thread_id=worker, mode="continue", client_id="node-chat-continuation", input=[{"type": "text", "text": "node-chat-continuation: add the missing validation"}])
                detail, continued = await wait_attempt(run_id, followup["attempt_id"], "done")
                self.assertEqual(continued["thread_id"], worker)
                self.assertEqual(continued["workspace_path"], home)
                self.assertEqual(continued["report"]["summary"], "Additional work completed")
                continuation_request = next(request for request in captured if "node-chat-continuation: add" in json.dumps(request.get("input", [])))
                self.assertIn("node-chat-question: explain", json.dumps(continuation_request))
                self.assertIn("workflow_report", json.dumps(continuation_request.get("tools", [])))
                run, new_gate = await wait_node(run_id, "accept", "waiting_approval")
                self.assertIsNone(new_gate["decision"])
                self.assertNotEqual(new_gate["review_key"], gate["review_key"])
                await rpc("thread/resume", {"threadId": supervisor, "excludeTurns": True})
                await rpc("turn/start", {"threadId": supervisor, "input": [{"type": "text", "text": "Supervisor ask node-chat-supervisor"}]})
                supervisor_question = None
                for _ in range(80):
                    detail = (await workflow("run_read", id=run_id, node_id="produce"))["run"]
                    supervisor_question = next((attempt for attempt in detail["attempts"] if (attempt.get("conversation") or {}).get("actor") == "supervisor"), None)
                    if supervisor_question:
                        break
                    await asyncio.sleep(0.1)
                self.assertIsNotNone(supervisor_question, detail)
                await wait_attempt(run_id, supervisor_question["id"], "answered")
                after_question = (await workflow("run_read", id=run_id))["run"]
                self.assertEqual(next(node for node in after_question["nodes"] if node["id"] == "accept")["review_key"], new_gate["review_key"])
                history = await rpc("thread/read", {"threadId": worker, "includeTurns": True})
                self.assertIn("node-chat-supervisor-question", json.dumps(history))
                self.assertIn("supervisor-", json.dumps(history))
                for _ in range(80):
                    supervisor_history = await rpc("thread/read", {"threadId": supervisor, "includeTurns": True})
                    if "Workflow worker reply" in json.dumps(supervisor_history):
                        break
                    await asyncio.sleep(0.1)
                self.assertIn("Read-only answer from the saved task context", json.dumps(supervisor_history))
                self.assertIn("Workflow worker reply", json.dumps(supervisor_history))
                events = (await workflow("run_events", id=run_id))["events"]
                self.assertIn("gate_decision", [event["event"] for event in events])
                stopped_question = await workflow("run_message", id=run_id, node_id="produce", thread_id=worker, mode="question", client_id="node-chat-stop", input=[{"type": "text", "text": "node-chat-stop: wait for cancellation"}])
                await wait_attempt(run_id, stopped_question["attempt_id"], "running")
                await workflow("run_message_stop", id=run_id, attempt_id=stopped_question["attempt_id"])
                await wait_attempt(run_id, stopped_question["attempt_id"], "stopped")
                next_question = await workflow("run_message", id=run_id, node_id="produce", thread_id=worker, mode="question", client_id="node-chat-after-stop", input=[{"type": "text", "text": "node-chat-after-stop: explain the original validation"}])
                await wait_attempt(run_id, next_question["attempt_id"], "answered")
                final_settings = await rpc("thread/resume", {"threadId": worker, "excludeTurns": True})
                self.assertEqual(final_settings["sandbox"]["type"], "workspaceWrite")
                self.assertEqual((await workflow("run_read", id=run_id))["run"]["nodes"], after_question["nodes"])
            finally:
                if secondary and secondary.returncode is None:
                    secondary.stdin.close()
                    try:
                        await asyncio.wait_for(secondary.wait(), 10)
                    except asyncio.TimeoutError:
                        os.killpg(secondary.pid, signal.SIGKILL)
                        await secondary.wait()
                if process and process.returncode is None:
                    process.stdin.close()
                    try:
                        await asyncio.wait_for(process.wait(), 10)
                    except asyncio.TimeoutError:
                        os.killpg(process.pid, signal.SIGKILL)
                        await process.wait()
                server.close()
                await server.wait_closed()


if __name__ == "__main__":
    unittest.main()
