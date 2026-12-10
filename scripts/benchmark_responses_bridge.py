import argparse
import asyncio
import gzip
import json
from pathlib import Path
import re
import subprocess
import time
import uuid

from aiohttp import ClientSession, ClientTimeout, web


def validate_completion(finish_reasons, saw_done, text, calls):
    finish_reasons = [reason for reason in finish_reasons if reason]
    if not saw_done or not finish_reasons:
        raise ValueError("Chat upstream ended without a complete terminal event")
    if any(reason not in ["stop", "tool_calls", "function_call"] for reason in finish_reasons):
        raise ValueError("Chat upstream did not finish normally: " + repr(finish_reasons))
    if not text.strip() and not calls:
        raise ValueError("Chat upstream returned no assistant answer or tool call")


def normalize(request):
    mapping = {}
    reverse = {}
    tools = []

    def register(tool, namespace=None):
        kind = tool["type"]
        if kind == "namespace":
            for child in tool["tools"]:
                register(child, tool["name"])
            return
        if kind not in ["function", "custom", "tool_search"]:
            raise ValueError(f"Unsupported benchmark bridge tool type: {kind}")
        if kind == "tool_search":
            tool = {**tool, "name": "tool_search"}
        name = re.sub(r"[^a-zA-Z0-9_-]", "_", (namespace + "__" if namespace else "") + tool["name"])
        if len(name) > 64 or name in reverse:
            raise ValueError(f"Tool name cannot be represented without ambiguity: {name}")
        mapping[(namespace, tool["name"])] = name
        reverse[name] = {"name": tool["name"], "namespace": namespace, "kind": kind, "execution": tool.get("execution")}
        parameters = tool.get("parameters", {}) if kind != "custom" else {"type": "object", "properties": {"input": {"type": "string", "description": "The exact raw tool input in its documented format."}}, "required": ["input"], "additionalProperties": False}
        tools.append({"type": "function", "function": {"name": name, "description": tool.get("description", ""), "parameters": parameters}})

    for tool in request.get("tools", []):
        register(tool)
    messages = []
    if request.get("instructions"):
        messages.append({"role": "system", "content": request["instructions"]})
    inputs = request.get("input", [])
    if isinstance(inputs, str):
        inputs = [{"role": "user", "content": inputs}]
    reasoning = ""
    for item in inputs:
        kind = item.get("type", "message")
        if kind == "reasoning":
            reasoning += "".join(part.get("text", "") for part in item.get("summary", []))
        elif kind == "message":
            content = item.get("content", "")
            if isinstance(content, list):
                if any(part.get("type") not in ["input_text", "output_text", "text"] for part in content):
                    raise ValueError("The benchmark bridge accepts text-only messages")
                content = "".join(part.get("text", "") for part in content)
            role = item["role"]
            messages.append({"role": "system" if role == "developer" else role, "content": content})
            if role == "assistant":
                messages[-1]["reasoning_content"] = reasoning
                reasoning = ""
        elif kind in ["function_call", "custom_tool_call", "tool_search_call"]:
            if kind == "tool_search_call":
                item = {**item, "name": "tool_search", "arguments": json.dumps(item["arguments"])}
            namespace = item.get("namespace")
            name = mapping.get((namespace, item["name"]))
            if name is None:
                matches = [encoded for (scope, original), encoded in mapping.items() if original == item["name"]]
                if len(matches) != 1:
                    raise ValueError(f"Cannot map saved tool call: {item['name']}")
                name = matches[0]
            arguments = item.get("arguments", "{}") if kind != "custom_tool_call" else json.dumps({"input": item["input"]})
            call = {"id": item["call_id"], "type": "function", "function": {"name": name, "arguments": arguments}}
            if messages and messages[-1]["role"] == "assistant":
                messages[-1].setdefault("tool_calls", []).append(call)
            else:
                messages.append({"role": "assistant", "content": None, "reasoning_content": reasoning, "tool_calls": [call]})
            reasoning = ""
        elif kind in ["function_call_output", "custom_tool_call_output", "tool_search_output"]:
            output = item.get("output", "")
            messages.append({"role": "tool", "tool_call_id": item["call_id"], "content": output if isinstance(output, str) else json.dumps(output)})
        else:
            raise ValueError(f"Unsupported benchmark bridge history item: {kind}")
    payload = {"model": request["model"], "messages": messages, "stream": True, "stream_options": {"include_usage": True}, "reasoning_effort": request.get("reasoning", {}).get("effort", "high")}
    if tools:
        payload["tools"] = tools
    return payload, reverse


async def responses(request):
    started = time.monotonic()
    raw = await request.read()
    if request.headers.get("Content-Encoding") == "gzip" and raw.startswith(b"\x1f\x8b"):
        raw = gzip.decompress(raw)
    incoming = json.loads(raw)
    try:
        payload, reverse = normalize(incoming)
    except ValueError as error:
        print(json.dumps({"error": str(error), "tool_types": [tool.get("type") for tool in incoming.get("tools", [])]}), flush=True)
        return web.json_response({"error": {"message": str(error)}}, status=400)
    identifier = "resp_bench_" + uuid.uuid4().hex
    response = web.StreamResponse(headers={"Content-Type": "text/event-stream", "Cache-Control": "no-store"})
    await response.prepare(request)
    sequence = 0

    async def emit(event):
        nonlocal sequence
        event["sequence_number"] = sequence
        sequence += 1
        await response.write(("event: " + event["type"] + "\ndata: " + json.dumps(event) + "\n\n").encode())

    await emit({"type": "response.created", "response": {"id": identifier, "object": "response", "model": incoming["model"], "status": "in_progress", "output": []}})
    text = ""
    reasoning = ""
    calls = {}
    usage = {}
    upstream_model = None
    finish_reasons = []
    saw_done = False
    try:
        async with request.app["session"].post(request.app["provider"]["base_url"].rstrip("/") + "/chat/completions", json=payload, headers={"Authorization": "Bearer " + request.app["provider"]["experimental_bearer_token"]}) as upstream:
            if upstream.status != 200:
                raise RuntimeError(f"Chat upstream HTTP {upstream.status}: {(await upstream.text())[:500]}")
            async for raw_line in upstream.content:
                if raw_line.strip() == b"data: [DONE]":
                    saw_done = True
                    continue
                if not raw_line.startswith(b"data: "):
                    continue
                chunk = json.loads(raw_line[6:])
                upstream_model = chunk.get("model") or upstream_model
                usage = chunk.get("usage") or usage
                for choice in chunk.get("choices", []):
                    if choice.get("finish_reason") is not None:
                        finish_reasons.append(choice["finish_reason"])
                    delta = choice.get("delta", {})
                    text += delta.get("content") or ""
                    reasoning += delta.get("reasoning_content") or ""
                    for call in delta.get("tool_calls", []):
                        target = calls.setdefault(call["index"], {"id": "", "name": "", "arguments": ""})
                        if call.get("id"):
                            target["id"] = call["id"]
                        target["name"] += call.get("function", {}).get("name") or ""
                        target["arguments"] += call.get("function", {}).get("arguments") or ""
        completion_error = None
        try:
            validate_completion(finish_reasons, saw_done, text, calls)
        except ValueError as error:
            completion_error = str(error)
        normalized_usage = {"input_tokens": usage.get("prompt_tokens", 0), "output_tokens": usage.get("completion_tokens", 0), "total_tokens": usage.get("total_tokens", 0), "input_tokens_details": {"cached_tokens": usage.get("prompt_tokens_details", {}).get("cached_tokens", usage.get("prompt_cache_hit_tokens", 0))}, "output_tokens_details": {"reasoning_tokens": usage.get("completion_tokens_details", {}).get("reasoning_tokens", 0)}}
        ended = time.monotonic()
        record = {"response_id": identifier, "seconds": round(ended - started, 3), "started_monotonic": started, "ended_monotonic": ended, "model": incoming["model"], "upstream_model": upstream_model, "usage": normalized_usage, "calls": [call["name"] for call in calls.values()], "input_tool_types": [tool["type"] for tool in incoming.get("tools", [])], "finish_reasons": finish_reasons, "saw_done": saw_done, "completion_error": completion_error}
        with request.app["log"].open("a") as log:
            log.write(json.dumps(record) + "\n")
        print(json.dumps(record), flush=True)
        if completion_error:
            raise RuntimeError(completion_error)
        output = []
        if reasoning:
            output.append({"type": "reasoning", "id": "rs_" + uuid.uuid4().hex, "summary": [{"type": "summary_text", "text": reasoning}]})
        if text:
            output.append({"type": "message", "role": "assistant", "status": "completed", "id": "msg_" + uuid.uuid4().hex, "content": [{"type": "output_text", "text": text, "annotations": []}]})
        for call in calls.values():
            original = reverse[call["name"]]
            item = {"type": "function_call" if original["kind"] == "function" else "custom_tool_call", "id": "fc_" + uuid.uuid4().hex, "call_id": call["id"], "name": original["name"], "status": "completed"}
            if original["namespace"]:
                item["namespace"] = original["namespace"]
            if original["kind"] == "tool_search":
                item = {"type": "tool_search_call", "id": "tsc_" + uuid.uuid4().hex, "call_id": call["id"], "execution": original["execution"], "status": "completed", "arguments": json.loads(call["arguments"])}
            elif original["kind"] == "function":
                item["arguments"] = call["arguments"]
            else:
                item["input"] = json.loads(call["arguments"])["input"]
            output.append(item)
        for index, item in enumerate(output):
            await emit({"type": "response.output_item.done", "output_index": index, "item": item})
        await emit({"type": "response.completed", "response": {"id": identifier, "object": "response", "status": "completed", "model": incoming["model"], "output": output, "usage": normalized_usage}})
    except Exception as error:
        print(json.dumps({"error": str(error), "seconds": round(time.monotonic() - started, 3)}), flush=True)
        if not isinstance(error, ConnectionError):
            await emit({"type": "error", "message": str(error), "code": "server_error"})
    await response.write_eof()
    return response


async def main(root):
    config = subprocess.check_output(["/usr/bin/python3.11", "-c", "import tomllib,json,pathlib; print(json.dumps(tomllib.loads((pathlib.Path.home()/'.codex2/config.toml').read_text())['model_providers']['KK']))"], text=True)
    app = web.Application(client_max_size=128 << 20)
    app["provider"] = json.loads(config)
    app["log"] = root / "bridge-requests.jsonl"
    async with ClientSession(timeout=ClientTimeout(total=600)) as session:
        app["session"] = session
        app.router.add_post("/v1/responses", responses)
        runner = web.AppRunner(app, auto_decompress=True)
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        port = site._server.sockets[0].getsockname()[1]
        (root / "bridge-url.txt").write_text(f"http://127.0.0.1:{port}/v1")
        print(json.dumps({"listening": port, "upstream_provider": "KK"}), flush=True)
        try:
            await asyncio.Event().wait()
        finally:
            await runner.cleanup()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("root", type=Path)
    args = parser.parse_args()
    args.root.mkdir(parents=True, exist_ok=True)
    asyncio.run(main(args.root.resolve()))
