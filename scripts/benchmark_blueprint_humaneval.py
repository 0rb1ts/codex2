import argparse
import asyncio
import ast
import gzip
import hashlib
import json
import os
from pathlib import Path
import random
import subprocess
import sys
import time

import websockets


MODEL = "deepseek-v4.1-flash"
SEED = 20261201
BENCHMARK = Path.home() / ".cache/codex2-benchmarks/human-eval"
SOCKET = Path.home() / ".codex2/app-server-control/app-server-control.sock"


def save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n")


def prepare(root):
    problems = sorted(
        [json.loads(line) for line in gzip.open(BENCHMARK / "data/HumanEval.jsonl.gz", "rt")],
        key=lambda problem: int(problem["task_id"].split("/")[-1]),
    )
    generator = random.Random(SEED)
    selected = sorted(
        [problem for offset in range(0, 164, 41) for problem in generator.sample(problems[offset:offset + 41], 3)],
        key=lambda problem: int(problem["task_id"].split("/")[-1]),
    )
    manifest = {
        "benchmark": "openai/human-eval",
        "revision": subprocess.check_output(["git", "-C", str(BENCHMARK), "rev-parse", "HEAD"], text=True).strip(),
        "dataset_sha256": hashlib.sha256((BENCHMARK / "data/HumanEval.jsonl.gz").read_bytes()).hexdigest(),
        "seed": SEED,
        "sampling": "3 uniformly sampled tasks from each consecutive 41-task quartile, sorted by numeric task ID",
        "model": MODEL,
        "tasks": [{"task_id": problem["task_id"], "entry_point": problem["entry_point"], "shard": index // 3 + 1} for index, problem in enumerate(selected)],
    }
    for mode in ["blueprint", "baseline"]:
        workspace = root / mode
        for index, problem in enumerate(selected):
            folder = workspace / "shards" / str(index // 3 + 1) / problem["task_id"].replace("/", "_")
            folder.mkdir(parents=True, exist_ok=True)
            (folder / "prompt.py").write_text(problem["prompt"])
        save(workspace / "manifest.json", manifest)
        (workspace / "README.md").write_text(
            "# HumanEval agentic benchmark\n\n"
            "Implement the 12 tasks listed in manifest.json. Each task folder contains prompt.py with the original specification and public examples. "
            "Write a complete importable solution.py in that folder, preserving required signatures and helper definitions. "
            "Add and run your own tests based on the specification; do not access benchmark caches, canonical solutions, hidden tests, other sessions, or the other contender's directory. "
            "Use Python standard library only. Keep each shard's edits within its shard directory. "
            "Review nodes may read solutions and write separate review reports but must not silently repair implementations. "
            "Report actual commands and outcomes, including any unresolved failure. No extra worker spawning or external model calls.\n"
        )
    save(root / "manifest.json", manifest)
    return manifest


class Client:
    def __init__(self, root, socket_path=SOCKET, permissions=":workspace", mcp_servers=None):
        self.root = root
        self.socket_path = socket_path
        self.permissions = permissions
        self.mcp_servers = mcp_servers
        self.identifier = 0
        self.pending = {}
        self.events = []
        self.usage = {}
        self.completions = {}
        self.requests = []
        self.started = time.monotonic()

    async def connect(self):
        self.socket = await websockets.unix_connect(str(self.socket_path), uri="ws://localhost/rpc", max_size=128 << 20, ping_timeout=90)
        self.reader = asyncio.create_task(self.receive())
        await self.rpc("initialize", {"clientInfo": {"name": "blueprint-humaneval-benchmark", "version": "1"}, "capabilities": {"experimentalApi": True}})
        await self.socket.send(json.dumps({"method": "initialized"}))

    async def receive(self):
        try:
            async for raw in self.socket:
                message = json.loads(raw)
                identifier = message.get("id")
                if identifier in self.pending and "method" not in message:
                    self.pending.pop(identifier).set_result(message)
                    continue
                if "method" in message and identifier is not None:
                    self.requests.append(message)
                    await self.socket.send(json.dumps({"id": identifier, "error": {"code": -32600, "message": "Interactive approval is unavailable in the benchmark; use the configured workspace permissions."}}))
                    continue
                params = message.get("params", {})
                if message.get("method") == "thread/tokenUsage/updated":
                    self.usage[params["threadId"]] = params["tokenUsage"]
                if message.get("method") == "turn/completed":
                    self.completions[(params["threadId"], params["turn"]["id"])] = params["turn"]
                if message.get("method") == "error":
                    log("backend_error", detail=params)
                self.events.append({"elapsed": round(time.monotonic() - self.started, 3), **message})
        except Exception as error:
            for future in self.pending.values():
                if not future.done():
                    future.set_exception(error)

    async def rpc(self, method, params):
        self.identifier += 1
        identifier = self.identifier
        future = asyncio.get_running_loop().create_future()
        self.pending[identifier] = future
        await self.socket.send(json.dumps({"id": identifier, "method": method, "params": params}))
        result = await asyncio.wait_for(future, 90)
        if "error" in result:
            raise RuntimeError(f"{method}: {result['error']}")
        return result["result"]

    async def workflow(self, action, **fields):
        return (await self.rpc("workflow", {"request": {"action": action, **fields}}))["result"]

    def thread_overrides(self, workspace):
        return {}

    async def thread(self, workspace, name):
        config = {"features.multi_agent": False, "features.multi_agent_v2": False, "features.goals": False, "features.task_graph": False, "model_reasoning_effort": "high", "web_search": "disabled", "thread_unload_delay_secs": 3600}
        server_names = self.mcp_servers
        if server_names is None:
            server_names = json.loads(subprocess.check_output(["/usr/bin/python3.11", "-c", "import json,tomllib,pathlib;print(json.dumps(list(tomllib.loads((pathlib.Path.home()/'.codex2/config.toml').read_text()).get('mcp_servers',{}))))"], text=True))
        for server in server_names:
            config[f"mcp_servers.{server}.enabled"] = False
        bridge = self.root / "bridge-url.txt"
        if bridge.is_file():
            config["model_providers.SELF.base_url"] = bridge.read_text().strip()
        config.update(self.thread_overrides(workspace))
        result = await self.rpc("thread/start", {
            "cwd": str(workspace), "model": MODEL, "modelProvider": "SELF",
            "permissions": self.permissions, "approvalPolicy": "never",
            "config": config,
        })
        if result["model"] != MODEL or result["modelProvider"] != "SELF":
            raise RuntimeError(f"Unexpected model selection: {result['model']}, {result['modelProvider']}")
        thread_id = result["thread"]["id"]
        await self.rpc("thread/name/set", {"threadId": thread_id, "name": name})
        return thread_id

    async def turn(self, thread_id, prompt, timeout=900):
        started = time.monotonic()
        result = await self.rpc("turn/start", {"threadId": thread_id, "input": [{"type": "text", "text": prompt}], "model": MODEL, "effort": "high"})
        turn_id = result["turn"]["id"]
        last_probe = started
        while (thread_id, turn_id) not in self.completions:
            if time.monotonic() - started > timeout:
                try:
                    await self.rpc("turn/interrupt", {"threadId": thread_id, "turnId": turn_id})
                except RuntimeError:
                    pass
                raise TimeoutError(f"Turn exceeded {timeout}s: {thread_id}")
            if time.monotonic() - last_probe > 10:
                history = await self.rpc("thread/read", {"threadId": thread_id, "includeTurns": True})
                completed = next((turn for turn in history["thread"].get("turns", []) if turn["id"] == turn_id and turn["status"] != "inProgress"), None)
                if completed:
                    self.completions[(thread_id, turn_id)] = completed
                last_probe = time.monotonic()
            await asyncio.sleep(0.5)
        completion = self.completions[(thread_id, turn_id)]
        if completion["status"] != "completed":
            raise RuntimeError(f"Turn failed: {completion}")
        return round(time.monotonic() - started, 3)

    def checkpoint(self):
        save(self.root / "usage.json", self.usage)
        save(self.root / "client_requests.json", self.requests)
        with (self.root / "notifications.jsonl").open("w") as output:
            for event in self.events:
                output.write(json.dumps(event, ensure_ascii=False) + "\n")

    async def close(self):
        self.checkpoint()
        await self.socket.close()
        await self.reader


def log(event, **fields):
    print(json.dumps({"event": event, "time": time.strftime("%Y-%m-%dT%H:%M:%S%z"), **fields}, ensure_ascii=False), flush=True)


async def execute(root):
    if (root / "state.json").exists():
        raise FileExistsError("Use a new benchmark output directory; existing run evidence must not be overwritten")
    manifest = prepare(root)
    client = Client(root)
    state = {"root": str(root), "manifest": manifest}
    await client.connect()
    try:
        workspace = root / "blueprint"
        blueprint = (await client.workflow("create", project=str(workspace), title="HumanEval-12 · deepseek-v4.1-flash", goal="End-to-end agent-designed, host-executed, independently graded HumanEval sample"))["blueprint"]
        state["blueprint_id"] = blueprint["id"]
        designer = await client.thread(workspace, "HumanEval-12 · Blueprint designer")
        supervisor = await client.thread(workspace, "HumanEval-12 · Supervisor")
        state.update(designer=designer, supervisor=supervisor)
        save(root / "state.json", state)
        await client.workflow("bind", id=blueprint["id"], thread_id=designer, role="designer")
        await client.workflow("bind", id=blueprint["id"], thread_id=supervisor, role="supervisor")
        log("design_started", blueprint=blueprint["id"], model=MODEL)
        began = time.monotonic()
        state["design_seconds"] = await client.turn(designer,
            "Design and SAVE an executable blueprint for the HumanEval benchmark in this directory. Read README.md and manifest.json. "
            "Create exactly four independent implementation task nodes, one per shard (3 problems each). "
            "Each implementation must write solution.py and self-tests only under its assigned shards/N directory and run its tests. "
            "Create two independent review task nodes: one depends on implementations 1+2, the other on 3+4; reviewers read their assigned solutions, "
            "run specifications/examples and additional edge-case tests, and save detailed per-problem review evidence under reviews/left or reviews/right. "
            "Reviewers must not edit solutions; if a real defect is found, workflow_report retry must name only the prerequisite needing repair. "
            "Create a final audit task depending on both reviews, checking all 12 solution files and review reports and writing audit/final.md. "
            "Then add a HUMAN gate depending on final audit; the external benchmark evaluator decides it, never an agent. "
            "Use one existing workspace pointing to the absolute current directory for all nodes. Declare precise disjoint agent.outputs arrays "
            "(shards/1/, shards/2/, shards/3/, shards/4/, reviews/left/, reviews/right/, audit/) so the host can safely run independent nodes in parallel. "
            f"Use model {MODEL} and effort high for every task. Keep task contracts explicit about input/output paths and actual validation. "
            "No setup/research/polling tasks, no implementation by you, no worker spawning, no hidden tests/reference solutions/cache reads. "
            "Use blueprint_read/blueprint_apply now; a prose plan is insufficient. Do not start execution.")
        blueprint = (await client.workflow("read", id=blueprint["id"]))["blueprint"]
        save(root / "blueprint-designed.json", blueprint)
        task_nodes = [node for node in blueprint["nodes"] if node["kind"] == "task"]
        gates = [node for node in blueprint["nodes"] if node["kind"] == "gate"]
        if len(task_nodes) != 7 or len(gates) != 1:
            raise RuntimeError(f"Designer produced unexpected topology: tasks={len(task_nodes)}, gates={len(gates)}")
        for node in task_nodes:
            if node["agent"].get("model") != MODEL:
                raise RuntimeError(f"Designer omitted required model for {node['id']}")
        state["gate_id"] = gates[0]["id"]
        log("design_completed", seconds=state["design_seconds"], tasks=len(task_nodes), edges=len(blueprint["edges"]))
        execution_started = time.monotonic()
        await client.turn(supervisor,
            "You are authorized to execute the saved HumanEval benchmark blueprint now using workflow_runtime start. "
            "Read the plan, then start it with policy max_parallel=2, max_attempts=4, max_cycles=6, token_budget=5000000. "
            "Use the host scheduler; do not implement node work yourself or spawn other workers. All tasks must use deepseek-v4.1-flash/high. "
            "Wait for host exception/completion notices instead of polling in a loop. Independently inspect actionable failures, "
            "reuse valid results, and perform at most targeted bounded repairs through retry. Never approve the final human gate. "
            "The external evaluator will check hidden tests after all workers complete. Do not read benchmark cache or other contender directories.")
        run_id = None
        previous = None
        last_save = 0
        deadline = time.monotonic() + 1800
        while time.monotonic() < deadline:
            run = (await client.workflow("run_read", blueprint_id=blueprint["id"]))["run"]
            if run:
                run_id = run["id"]
                state["run_id"] = run_id
                status = (run["status"], tuple((node["id"], node["status"]) for node in run["nodes"]))
                if status != previous:
                    log("run_progress", status=run["status"], nodes={node["id"]: node["status"] for node in run["nodes"]})
                    previous = status
                save(root / "run-latest.json", run)
                if all(node["status"] in ["done", "waiting_approval", "skipped"] for node in run["nodes"]):
                    break
                if run["status"] in ["cancelled", "completed", "recovery_required"]:
                    break
            if time.monotonic() - last_save >= 15:
                save(root / "state.json", state)
                client.checkpoint()
                last_save = time.monotonic()
            await asyncio.sleep(2)
        else:
            if run_id:
                await client.workflow("run_control", id=run_id, control="cancel", note="Benchmark execution deadline exceeded")
            raise TimeoutError("Blueprint execution deadline exceeded")
        if not run_id:
            raise RuntimeError("Supervisor did not start the workflow")
        state["execution_seconds"] = round(time.monotonic() - execution_started, 3)
        state["blueprint_seconds_to_review"] = round(time.monotonic() - began, 3)
        for node in run["nodes"]:
            detail = await client.workflow("run_read", id=run_id, node_id=node["id"])
            save(root / "nodes" / (node["id"] + ".json"), detail)
            for attempt in detail["run"].get("attempts", []):
                thread_id = attempt["thread_id"]
                if thread_id:
                    history = await client.rpc("thread/read", {"threadId": thread_id, "includeTurns": True})
                    save(root / "histories" / (thread_id + ".json"), history)
        log("blueprint_ready_for_external_review", seconds=state["blueprint_seconds_to_review"])
        state["blueprint_grade"] = evaluate(root, "blueprint")
        run = (await client.workflow("run_read", id=run_id))["run"]
        gate = next(node for node in run["nodes"] if node["id"] == state["gate_id"])
        if gate["status"] == "waiting_approval":
            passed = all(result["passed"] for result in state["blueprint_grade"])
            await client.workflow("run_gate_decide", id=run_id, node_id=gate["id"], review_key=gate["review_key"], decision="approved" if passed else "rejected", note=f"Independent official HumanEval tests: {sum(result['passed'] for result in state['blueprint_grade'])}/12; canonical baseline verified separately. Benchmark harness decision.")
        save(root / "run-final.json", (await client.workflow("run_read", id=run_id))["run"])
        save(root / "state.json", state)
        log("baseline_started")
        baseline = await client.thread(root / "baseline", "HumanEval-12 · Single-agent baseline")
        state["baseline"] = baseline
        state["baseline_seconds"] = await client.turn(baseline,
            "Complete the HumanEval benchmark in this directory autonomously. Read README.md and manifest.json. "
            "Implement ALL 12 tasks in shards/1 through shards/4 by writing complete importable solution.py modules beside each prompt.py. "
            "Use standard library only. Preserve required function signatures and prompt helpers. Write and run your own tests covering "
            "examples and edge cases; review all solutions and fix defects before finishing. Do not read hidden tests, canonical solutions, "
            "benchmark caches, other sessions, or any other contender's directory. Do not delegate, spawn workers or call external models. "
            "Save a concise audit/final.md with actual validation evidence and unresolved problems. Complete the work, not just a plan.", timeout=1200)
        state["baseline_grade"] = evaluate(root, "baseline")
        for thread_id in [designer, supervisor, baseline]:
            save(root / "histories" / (thread_id + ".json"), await client.rpc("thread/read", {"threadId": thread_id, "includeTurns": True}))
        state["completed_at"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
        save(root / "state.json", state)
        log("benchmark_completed", blueprint_passed=sum(result["passed"] for result in state["blueprint_grade"]), baseline_passed=sum(result["passed"] for result in state["baseline_grade"]), baseline_seconds=state["baseline_seconds"])
    except BaseException as error:
        state["error"] = str(error)
        save(root / "state.json", state)
        log("benchmark_error", error=str(error))
        raise
    finally:
        await client.close()


async def finish_existing(root):
    state = json.loads((root / "state.json").read_text())
    if state.get("error"):
        state["initial_harness_error"] = state.pop("error")
    client = Client(root / "completion")
    client.root.mkdir(exist_ok=True)
    if (root / "bridge-url.txt").is_file():
        (client.root / "bridge-url.txt").write_text((root / "bridge-url.txt").read_text())
    await client.connect()
    try:
        previous = None
        deadline = time.monotonic() + 1800
        while time.monotonic() < deadline:
            run = (await client.workflow("run_read", blueprint_id=state["blueprint_id"]))["run"]
            status = (run["id"], run["status"], tuple((node["id"], node["status"]) for node in run["nodes"]))
            if status != previous:
                log("recovered_run_progress", run=run["id"], status=run["status"], nodes={node["id"]: node["status"] for node in run["nodes"]}, tokens=run["total_tokens"])
                save(root / "run-latest.json", run)
                previous = status
                client.checkpoint()
            if run["id"] != json.loads((root / "run-budget-capped-private.json").read_text())["id"]:
                if all(node["status"] in ["done", "waiting_approval", "skipped"] for node in run["nodes"]):
                    break
                if run["status"] in ["cancelled", "recovery_required"]:
                    raise RuntimeError(f"Recovery run ended early: {run['status']} {run['reason']}")
            await asyncio.sleep(2)
        else:
            raise TimeoutError("Recovered benchmark run exceeded deadline")
        state["run_id"] = run["id"]
        for node in run["nodes"]:
            detail = await client.workflow("run_read", id=run["id"], node_id=node["id"])
            save(root / "nodes" / (node["id"] + ".json"), detail)
            for attempt in detail["run"].get("attempts", []):
                thread_id = attempt["thread_id"]
                if thread_id:
                    try:
                        history = await client.rpc("thread/read", {"threadId": thread_id, "includeTurns": True})
                    except RuntimeError as error:
                        history = {"read_error": str(error)}
                    save(root / "histories" / (thread_id + ".json"), history)
        designer_history = await client.rpc("thread/read", {"threadId": state["designer"], "includeTurns": True})
        state["blueprint_seconds_to_review"] = round(time.time() - designer_history["thread"]["turns"][0]["startedAt"], 3)
        state["execution_seconds"] = round(state["blueprint_seconds_to_review"] - state["design_seconds"], 3)
        state["blueprint_grade"] = evaluate(root, "blueprint")
        state["blueprint_property_grade"] = property_checks(root, "blueprint")
        save(root / "state.json", state)
        save(root / "external-review-ready.json", {"run_id": run["id"], "official": state["blueprint_grade"], "properties": state["blueprint_property_grade"]})
        log("external_review_ready", seconds=state["blueprint_seconds_to_review"])
        while not (root / "external-review-approved").is_file():
            await asyncio.sleep(2)
        passed = all(result["passed"] for result in state["blueprint_grade"] + state["blueprint_property_grade"])
        run = (await client.workflow("run_read", id=run["id"]))["run"]
        gate = next(node for node in run["nodes"] if node["id"] == state["gate_id"])
        if gate["status"] == "waiting_approval":
            await client.workflow("run_gate_decide", id=run["id"], node_id=gate["id"], review_key=gate["review_key"], decision="approved" if passed else "rejected", note="External benchmark review: official hidden tests and 100 deterministic property cases per task; saved node evidence inspected separately.")
        save(root / "run-final.json", (await client.workflow("run_read", id=run["id"]))["run"])
        baseline = await client.thread(root / "baseline", "HumanEval-12 · Single-agent baseline")
        state["baseline"] = baseline
        save(root / "state.json", state)
        log("baseline_started", thread=baseline)
        state["baseline_seconds"] = await client.turn(baseline,
            "Complete the HumanEval benchmark in this directory autonomously. Read README.md and manifest.json. "
            "Implement ALL 12 tasks in shards/1 through shards/4 by writing complete importable solution.py modules beside each prompt.py. "
            "Use standard library only. Preserve required function signatures and prompt helpers. Write and run your own tests covering "
            "examples and edge cases; review all solutions and fix defects before finishing. Do not read hidden tests, canonical solutions, "
            "benchmark caches, other sessions, or any other contender's directory. Do not delegate, spawn workers or call external models. "
            "Save a concise audit/final.md with actual validation evidence and unresolved problems. Complete the work, not just a plan.", timeout=1200)
        state["baseline_grade"] = evaluate(root, "baseline")
        state["baseline_property_grade"] = property_checks(root, "baseline")
        for thread_id in [state["designer"], state["supervisor"], baseline]:
            try:
                history = await client.rpc("thread/read", {"threadId": thread_id, "includeTurns": True})
            except RuntimeError as error:
                history = {"read_error": str(error)}
            save(root / "histories" / (thread_id + ".json"), history)
        state["completed_at"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
        save(root / "state.json", state)
        log("benchmark_completed", blueprint_passed=sum(result["passed"] for result in state["blueprint_grade"]), baseline_passed=sum(result["passed"] for result in state["baseline_grade"]), baseline_seconds=state["baseline_seconds"])
    finally:
        await client.close()


def evaluate(root, mode):
    sys.path.insert(0, str(BENCHMARK))
    from human_eval.execution import check_correctness

    problems = {problem["task_id"]: problem for problem in [json.loads(line) for line in gzip.open(BENCHMARK / "data/HumanEval.jsonl.gz", "rt")]}
    manifest = json.loads((root / "manifest.json").read_text())
    results = []
    for task in manifest["tasks"]:
        problem = problems[task["task_id"]]
        canonical = check_correctness(problem, problem["canonical_solution"], 5)
        if not canonical["passed"]:
            raise RuntimeError(f"Official canonical solution failed evaluator sanity check: {canonical}")
        candidate = root / mode / "shards" / str(task["shard"]) / task["task_id"].replace("/", "_") / "solution.py"
        result = {"task_id": task["task_id"], "passed": False, "result": "missing solution.py"}
        if candidate.is_file():
            source = candidate.read_text()
            try:
                tree = ast.parse(source)
                imports = [ast.unparse(node) for node in ast.walk(tree) if isinstance(node, (ast.Import, ast.ImportFrom))]
                result = check_correctness({**problem, "prompt": ""}, source, 5)
                result["imports"] = imports
                result["sha256"] = hashlib.sha256(source.encode()).hexdigest()
            except SyntaxError as error:
                result["result"] = f"SyntaxError: {error}"
        results.append(result)
        log("graded", mode=mode, task=task["task_id"], passed=result["passed"], result=result["result"])
    save(root / (mode + "-grade.json"), results)
    return results


def property_checks(root, mode):
    sys.path.insert(0, str(BENCHMARK))
    from human_eval.execution import check_correctness

    tests = {
        9: "values = [random.randint(-100, 100) for index in range(random.randrange(30))]; assert candidate(values) == [max(values[:index + 1]) for index in range(len(values))]",
        14: "value = ''.join(random.choices('aAbB012', k=random.randrange(30))); assert candidate(value) == [value[:length] for length in range(1, len(value) + 1)]",
        15: "value = random.randrange(100); assert candidate(value) == ' '.join(map(str, range(value + 1)))",
        45: "base, height = random.random() * 1000, random.random() * 1000; assert math.isclose(candidate(base, height), base * height / 2, rel_tol=1e-12)",
        51: "value = ''.join(random.choices('aeiouAEIOUxyzXYZ 123\\n', k=random.randrange(100))); assert candidate(value) == ''.join(char for char in value if char not in 'aeiouAEIOU')",
        53: "left, right = random.randint(-10**12, 10**12), random.randint(-10**12, 10**12); assert candidate(left, right) == left + right",
        87: "rows = [[random.randrange(5) for column in range(random.randrange(8))] for row in range(random.randrange(8))]; target = random.randrange(5); expected = sorted([(row_index, column_index) for row_index, row in enumerate(rows) for column_index, value in enumerate(row) if value == target], key=lambda coordinate: (coordinate[0], -coordinate[1])); assert candidate(rows, target) == expected",
        90: "values = [random.randrange(-5, 6) for index in range(random.randrange(20))]; unique = sorted(set(values)); assert candidate(values) == (unique[1] if len(unique) > 1 else None)",
        96: "limit = random.randrange(200); expected = [number for number in range(2, limit) if all(number % divisor for divisor in range(2, number))]; assert candidate(limit) == expected",
        125: "separator = random.choice([' ', ',', '']); value = separator.join(''.join(random.choices('abcdeABCDE', k=5)) for word in range(3)); expected = value.split() if ' ' in value else value.split(',') if ',' in value else sum(char in 'bdfhjlnprtvxz' for char in value); assert candidate(value) == expected",
        143: "words = [''.join(random.choices('abcde', k=random.randrange(1, 15))) for word in range(random.randrange(1, 8))]; expected = ' '.join(word for word in words if len(word) > 1 and all(len(word) % divisor for divisor in range(2, len(word)))); assert candidate(' '.join(words)) == expected",
        152: "size = random.randrange(30); actual = [random.randint(-100, 100) for index in range(size)]; guesses = [random.randint(-100, 100) for index in range(size)]; assert candidate(actual, guesses) == [abs(actual[index] - guesses[index]) for index in range(size)]",
    }
    results = []
    manifest = json.loads((root / "manifest.json").read_text())
    for task in manifest["tasks"]:
        identifier = int(task["task_id"].split("/")[-1])
        path = root / mode / "shards" / str(task["shard"]) / task["task_id"].replace("/", "_") / "solution.py"
        problem = {"task_id": task["task_id"], "prompt": "", "entry_point": task["entry_point"], "test": "def check(candidate):\n    import random, math\n    random.seed(20261201)\n    for iteration in range(100):\n        " + tests[identifier] + "\n"}
        result = check_correctness(problem, path.read_text(), 5) if path.is_file() else {"task_id": task["task_id"], "passed": False, "result": "missing solution.py"}
        results.append(result)
    save(root / (mode + "-property-grade.json"), results)
    return results


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("root", type=Path)
    parser.add_argument("--evaluate", choices=["blueprint", "baseline"])
    parser.add_argument("--properties", choices=["blueprint", "baseline"])
    parser.add_argument("--finish-existing", action="store_true")
    arguments = parser.parse_args()
    if arguments.finish_existing:
        asyncio.run(finish_existing(arguments.root.resolve()))
    elif arguments.properties:
        property_checks(arguments.root.resolve(), arguments.properties)
    elif arguments.evaluate:
        evaluate(arguments.root.resolve(), arguments.evaluate)
    else:
        asyncio.run(execute(arguments.root.resolve()))
