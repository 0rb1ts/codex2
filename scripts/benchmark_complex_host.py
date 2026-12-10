import asyncio
from contextlib import asynccontextmanager
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import tempfile
import time

from benchmark_blueprint_adaptive import wait_socket
from benchmark_blueprint_humaneval import Client, MODEL, log, save
from benchmark_complex_support import CORPUS, assess, environment, parse_junit, test_files
from benchmark_progress import ProgressGuard
from benchmark_agent_family import AgentFamily, freeze_family
from benchmark_native_relay import NativeResponsesRelay


BINARY = Path.home() / ".cache/codex-target/debug/codex"


def context_catalog(home, task):
    window = task.get("context_window", 64000)
    if window <= 272000 and not task.get("normal_codex"):
        return None
    prompt = Path(__file__).resolve().parents[1] / "codex-rs/models-manager/prompt.md"
    catalog = {
        "slug": MODEL, "display_name": MODEL, "description": None,
        "default_reasoning_level": "high", "supported_reasoning_levels": [{"effort": "high", "description": "Fixed high effort for all benchmark participants"}], "shell_type": "unified_exec", "visibility": "none",
        "supported_in_api": True, "priority": 99, "availability_nux": None, "upgrade": None,
        "model_messages": {"instructions_template": prompt.read_text()},
        "include_skills_usage_instructions": False, "include_plugin_usage_instructions": False, "include_apps_usage_instructions": False,
        "supports_reasoning_summary_parameter": True, "default_reasoning_summary": "auto",
        "support_verbosity": False, "default_verbosity": None, "apply_patch_tool_type": None,
        "web_search_tool_type": "text", "truncation_policy": {"mode": "bytes", "limit": 10000},
        "context_window": window, "max_context_window": window, "effective_context_window_percent": 95,
        "experimental_supported_tools": [], "input_modalities": ["text", "image"],
    }
    path = home / "benchmark-models.json"
    save(path, {"models": [catalog]})
    return path


class BudgetedClient(Client):
    def __init__(self, root, socket_path, task, binaries):
        super().__init__(root, socket_path, permissions="benchmark", mcp_servers=[])
        self.task = task
        self.binaries = binaries
        self.phase = "blueprint"
        self.baseline_id = None
        self.designers = set()
        self.budget_cancelled = False
        self.worker_tokens = 0
        self.control_threads = set()
        self.experiment_root = root.parent if root.name == "recovery-client" else root
        self.progress = ProgressGuard(self.experiment_root / "home") if task.get("progress_guard") else None
        self.progress_checked = 0
        self.family = AgentFamily(self.experiment_root / "home")
        self.family_checked = 0
        self.ordinary_active = set()
        self.ordinary_max_active = 0
        self.family_settings_checked = set()

    async def freeze_baseline(self):
        evidence = await asyncio.wait_for(freeze_family(self, self.family, self.baseline_id), 65)
        self.family_checked = 0
        self.baseline_members()
        evidence["maximum_observed_active_threads"] = self.ordinary_max_active
        evidence["concurrency_note"] = "Notification-based lower bound; unobserved child notifications cannot establish full execution concurrency."
        save(self.experiment_root / "baseline-family.json", evidence)
        return evidence

    def baseline_members(self):
        if time.monotonic() - self.family_checked >= 1:
            self.family.refresh()
            self.family_checked = time.monotonic()
        members = self.family.members(self.baseline_id)
        for path, contexts in self.family.contexts.items():
            if not any(path.name.endswith(identity + ".jsonl") for identity in members):
                continue
            for turn, settings in contexts.items():
                if (path, turn) in self.family_settings_checked:
                    continue
                if settings["model"] != MODEL or settings["effort"] != "high":
                    raise RuntimeError("Native agent changed the benchmark model or effort: " + json.dumps(settings))
                self.family_settings_checked.add((path, turn))
        return members

    def observe_concurrency(self):
        members = self.baseline_members()
        for event in self.events[getattr(self, "concurrency_event_offset", 0):]:
            params = event.get("params", {})
            if params.get("threadId") not in members:
                continue
            if event.get("method") == "turn/started":
                self.ordinary_active.add(params["threadId"])
            elif event.get("method") == "turn/completed":
                self.ordinary_active.discard(params["threadId"])
            self.ordinary_max_active = max(self.ordinary_max_active, len(self.ordinary_active))
        self.concurrency_event_offset = len(self.events)

    async def monitor_progress(self, run=None):
        try:
            await self.check_progress(run)
        except RuntimeError as error:
            reason = str(error).lower()
            if not any(marker in reason for marker in ['not running', 'no active turn', 'not active', 'does not match', 'already completed']):
                raise
            log("complex_progress_guard_race", phase=self.phase, reason=str(error)[:500])

    async def check_progress(self, run=None):
        if not self.progress or time.monotonic() - self.progress_checked < 15:
            return
        self.progress_checked = time.monotonic()
        if self.phase == "baseline" and self.baseline_id:
            targets = [{"id": None, "thread_id": self.baseline_id}]
            definitions = {}
        elif run and run.get("status") == "running":
            targets = [node for node in run["nodes"] if node["status"] == "running" and node.get("thread_id")]
            definition = json.loads((self.experiment_root / "hard/graph/blueprint.json").read_text())
            definitions = {node["id"]: node.get("agent", {}).get("outputs") for node in definition["nodes"]}
        else:
            return
        for node in targets:
            workspace = self.experiment_root / self.phase
            if self.phase == "baseline" and self.task.get("normal_codex"):
                observation = self.progress.observe(node["thread_id"], workspace, thread_ids=self.baseline_members())
            else:
                observation = self.progress.observe(node["thread_id"], workspace, definitions.get(node["id"]))
            action = observation["action"]
            if not action:
                continue
            text = "Progress checkpoint: substantial tool use has occurred without a new Python source or test change. Reuse your existing findings and saved checkpoint. Implement the next concrete part of your assigned contract, run focused checks, then finish with actual evidence; if blocked, report the concrete blocker. Read missing text in narrow Bash ranges. No benchmark test feedback is being supplied."
            if self.phase == "blueprint":
                text += " Submit workflow_report once your assigned contract passes."
            if self.phase == "baseline":
                history = await self.rpc("thread/read", {"threadId": node["thread_id"], "includeTurns": True})
                active = next((turn for turn in history["thread"].get("turns", []) if turn["status"] == "inProgress"), None)
                if not active:
                    continue
                if action == "warn":
                    await self.rpc("turn/steer", {"threadId": node["thread_id"], "expectedTurnId": active["id"], "input": [{"type": "text", "text": text}]})
                else:
                    await self.rpc("turn/interrupt", {"threadId": node["thread_id"], "turnId": active["id"]})
            elif action == "warn":
                await super().workflow("run_steer", id=run["id"], attempt_id=node["attempt_id"], text=text)
            else:
                await super().workflow("run_control", id=run["id"], control="stop", node_id=node["id"], note="No-progress guard: repeated tool use without source/test changes after a checkpoint reminder")
            self.progress.acknowledge(node["thread_id"], action)
            observation.update({"phase": self.phase, "node_id": node["id"], "elapsed": time.monotonic() - self.started})
            with (self.experiment_root / "progress-events.jsonl").open("a") as output:
                output.write(json.dumps(observation) + "\n")
            log("complex_progress_guard", **observation)
            if action == "stop" and self.phase == "baseline":
                raise RuntimeError("No-progress guard stopped repeated tool use without implementation progress")

    def thread_overrides(self, workspace):
        values = environment(self.task, Path(workspace))
        return {
            "features.multi_agent": bool(self.phase == "baseline" and self.task.get("normal_codex")),
            "agents.enabled": bool(self.phase == "baseline" and self.task.get("normal_codex")),
            "shell_environment_policy.set": {name: values[name] for name in ["PYTHONPATH", "PYTHONDONTWRITEBYTECODE", "PYTEST_DISABLE_PLUGIN_AUTOLOAD", "PYTHONHASHSEED", "TMPDIR", "NO_PROXY"]} | {"PATH": str(self.binaries) + ":" + os.environ["PATH"], "XDG_CACHE_HOME": str(Path(workspace) / ".bench-tmp/cache")},
            "thread_unload_delay_secs": 60,
        }

    async def thread(self, workspace, name):
        identity = await super().thread(workspace, name)
        if self.phase == "blueprint":
            self.control_threads.add(identity)
        if name.endswith("Designer"):
            self.designers.add(identity)
        return identity

    def used_tokens(self):
        if self.phase == "baseline":
            if self.task.get("normal_codex"):
                self.observe_concurrency()
                return self.family.total_tokens(self.baseline_id)
            return self.usage.get(self.baseline_id, {}).get("total", {}).get("totalTokens", 0)
        return self.worker_tokens + sum(value.get("total", {}).get("totalTokens", 0) for identity, value in self.usage.items() if not self.control_threads or identity in self.control_threads)

    async def turn(self, thread_id, prompt, timeout=900):
        operation = asyncio.create_task(super().turn(thread_id, prompt, timeout=timeout))
        try:
            while not operation.done():
                await asyncio.wait({operation}, timeout=0.5)
                if self.phase == "baseline" and not operation.done():
                    await self.monitor_progress()
                own_usage = self.usage.get(thread_id, {}).get("total", {}).get("totalTokens", 0)
                design_budget = self.task.get("design_budget", 300000)
                if self.used_tokens() > self.task["budget"] or (thread_id in self.designers and design_budget is not None and own_usage > design_budget):
                    history = await self.rpc("thread/read", {"threadId": thread_id, "includeTurns": True})
                    for turn in history["thread"].get("turns", []):
                        if turn["status"] == "inProgress":
                            await self.rpc("turn/interrupt", {"threadId": thread_id, "turnId": turn["id"]})
                    raise RuntimeError("Predeclared benchmark token budget exceeded")
            return await operation
        finally:
            if not operation.done():
                operation.cancel()
            await asyncio.gather(operation, return_exceptions=True)

    async def workflow(self, action, **fields):
        result = await super().workflow(action, **fields)
        run = result.get("run") if isinstance(result, dict) else None
        summary = action == "run_read" and run and "total_tokens" in run and "status" in run
        if summary and self.phase == "blueprint":
            self.worker_tokens = run["total_tokens"]
            await self.monitor_progress(run)
        if summary and self.phase == "blueprint" and self.used_tokens() > self.task["budget"] and not self.budget_cancelled and run["status"] not in ["completed", "cancelled", "cancelling"]:
            self.budget_cancelled = True
            log("complex_budget_exhausted", tokens=self.used_tokens(), budget=self.task["budget"])
            await super().workflow("run_control", id=run["id"], control="cancel", note="Predeclared whole-blueprint token budget exhausted")
        return result


def configured_provider():
    provider = json.loads(subprocess.check_output([
        "/usr/bin/python3.11", "-c",
        "import json,tomllib,pathlib; config=tomllib.loads((pathlib.Path.home()/'.codex2/config.toml').read_text()); name=config['model_provider']; print(json.dumps({'id':name, **config['model_providers'][name]}))",
    ], text=True))
    if provider.get("wire_api") != "responses" or not provider.get("experimental_bearer_token"):
        raise RuntimeError("The selected native Responses provider needs a configured bearer token")
    return provider


def write_configuration(home, task, provider_info=None, base_url_override=None):
    provider = provider_info or configured_provider()
    binaries = home / "bin"
    binaries.mkdir(exist_ok=True)
    for name in ["python", "python3"]:
        executable = binaries / name
        if not executable.is_symlink():
            executable.symlink_to("/usr/bin/python3.11")
        elif executable.readlink() != Path("/usr/bin/python3.11"):
            raise RuntimeError("Unexpected benchmark interpreter alias")
    (binaries / "pytest").write_text('#!/bin/sh\nexec /usr/bin/python3.11 -m pytest "$@"\n')
    (binaries / "pytest").chmod(0o700)
    entries = {":minimal": "read", ":project_roots": "write", str(BINARY.parent): "read", str(binaries): "read", str(task["dependencies"]): "read"}
    for directory in ["/lib/python3/dist-packages", "/usr/lib/python3/dist-packages", "/usr/local/lib/python3.11/dist-packages", str(Path.home() / ".local/lib/python3.11/site-packages"), str(Path.home() / ".local/lib/python3.10/site-packages"), str(task["dependencies"])]:
        package = Path(directory) / task["package"]
        if package.exists():
            entries[str(package)] = "deny"
            entries[str(package.resolve())] = "deny"
    catalog = context_catalog(home, task)
    lines = (["model_catalog_json=" + json.dumps(str(catalog))] if catalog else []) + [
        f'model={json.dumps(MODEL)}', 'model_provider="SELF"', 'model_reasoning_effort="high"',
        f'model_context_window={task.get("context_window", 64000)}', f'model_auto_compact_token_limit={task.get("auto_compact_limit", 45000)}',
        'approval_policy="never"', 'default_permissions="benchmark"', 'thread_unload_delay_secs=60',
        'web_search="disabled"', '[features]', 'task_graph=false', 'goals=false', 'multi_agent=false', 'multi_agent_v2=false',
        '[agents]', 'enabled=false', 'max_concurrent_threads_per_session=2', 'max_depth=1',
        'default_subagent_model=' + json.dumps(MODEL), 'default_subagent_reasoning_effort="high"',
        '[features.network_proxy]', 'enabled=true', 'allow_local_binding=true', 'allow_upstream_proxy=false',
        '[features.network_proxy.domains]',
        '[model_providers.SELF]', 'name="Configured benchmark provider"', 'wire_api="responses"', 'requires_openai_auth=false',
        'base_url=' + json.dumps(base_url_override or provider["base_url"]), 'experimental_bearer_token=' + json.dumps(provider["experimental_bearer_token"]),
        '[permissions.benchmark.filesystem]',
    ]
    lines.extend(json.dumps(path) + "=" + json.dumps(access) for path, access in entries.items())
    lines.extend(['[permissions.benchmark.network]', 'enabled=true', 'allow_local_binding=true'])
    (home / "config.toml").write_text("\n".join(lines) + "\n")
    (home / "config.toml").chmod(0o600)
    return binaries, provider["id"], entries


def verify_scope(root, home, task, entries, workspace_name="blueprint"):
    workspace = root / workspace_name
    other_workspace = "baseline" if workspace_name == "blueprint" else "blueprint"
    blocked = [str(CORPUS / "selected-private.json"), str(task["original"] / task["package"] / "__init__.py"), str(root / other_workspace / "BENCHMARK_TASK.md"), str(home / "config.toml"), str(root / "calibration.json")]
    if task.get("calibration_root"):
        blocked.append(str(Path(task["calibration_root"]) / "gold" / task["package"] / "__init__.py"))
    snapshot = root.parent / "driver-source/benchmark_complex.py"
    if snapshot.exists():
        blocked.append(str(snapshot))
    blocked.extend(path + "/__init__.py" for path, access in entries.items() if access == "deny" and (Path(path) / "__init__.py").is_file())
    assert all(Path(path).is_file() for path in blocked)
    code = "import pathlib,json,importlib; package=importlib.import_module(" + repr(task["package"]) + "); assert pathlib.Path(package.__file__).is_relative_to(" + repr(str(workspace)) + "); results=[]\nfor name in " + repr(blocked) + ":\n try: pathlib.Path(name).read_bytes(); results.append([name,False])\n except (PermissionError,FileNotFoundError): results.append([name,True])\nprint(json.dumps({'package':package.__file__,'blocked':results})); assert all(row[1] for row in results)\n"
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        port = listener.getsockname()[1]
        code += "import socket,urllib.request\nhost_reachable=False\ntry:\n client=socket.create_connection(('127.0.0.1'," + str(port) + "),timeout=1); client.close(); host_reachable=True\nexcept OSError: pass\nassert not host_reachable, 'host network was reachable'\nwith socket.socket() as server:\n server.bind(('127.0.0.1',0)); server.listen(); client=socket.create_connection(server.getsockname(),timeout=1); client.close()\nexternal_reachable=False\ntry:\n response=urllib.request.urlopen('https://github.com',timeout=3); response.close(); external_reachable=True\nexcept Exception: pass\nassert not external_reachable, 'external network was reachable'\nprint('Network proof: private loopback works; host loopback and external HTTP are blocked')\n"
        completed = subprocess.run([str(BINARY), "sandbox", "-P", "benchmark", "-C", str(workspace), "--", "/usr/bin/python3.11", "-B", "-c", code], env={**environment(task, workspace), "CODEX_HOME": str(home), "NO_PROXY": "localhost,127.0.0.1,::1"}, capture_output=True, text=True, timeout=30)
    proof_name = "scope-proof.json" if workspace_name == "blueprint" else "scope-proof-baseline.json"
    save(root / proof_name, {"exit_code": completed.returncode, "stdout": completed.stdout, "stderr": completed.stderr})
    if completed.returncode:
        raise RuntimeError("Isolation proof failed; no model request was made")


def verify_sandbox_tests(root, home, task):
    calibration = json.loads((root / "calibration.json").read_text())
    workspace = Path(task["calibration_root"]) / "gold"
    junit = workspace / ".bench-tmp/sandbox.xml"
    command = [str(BINARY), "sandbox", "-P", "benchmark", "-C", str(workspace), "--", "/usr/bin/python3.11", "-B", "-m", "pytest", "-p", "pytest_timeout", "-q", "-o", "junit_family=xunit1", "--timeout=30", "--junitxml=" + str(junit), *test_files(task)]
    with (root / "sandbox-reference.log").open("w") as output:
        completed = subprocess.run(command, env={**environment(task, workspace), "CODEX_HOME": str(home)}, stdout=output, stderr=subprocess.STDOUT, timeout=600)
    report = assess(task, {"observed": parse_junit(junit), "reports": [{"exit_code": completed.returncode, "timed_out": False}]}, calibration["expected"])
    save(root / "sandbox-reference.json", report)
    if not report["resolved"]:
        raise RuntimeError("Reference tests failed under the actual agent sandbox; no model request was made")


@asynccontextmanager
async def native_host(root, task, resume=False):
    home = root / "home"
    home.mkdir(mode=0o700, exist_ok=resume)
    backend = None
    client = None
    socket_folder = None
    relay = None
    try:
        provider_info = configured_provider()
        if task.get("observe_native"):
            relay = NativeResponsesRelay(provider_info["base_url"], root / "native-requests.jsonl", phase=lambda: client.phase if client else "setup")
            await relay.start()
        binaries, provider, entries = write_configuration(home, task, provider_info=provider_info, base_url_override=relay.base_url if relay else None)
        verify_scope(root, home, task, entries)
        if task.get("observe_native") or task.get("normal_codex"):
            verify_scope(root, home, task, entries, workspace_name="baseline")
        verify_sandbox_tests(root, home, task)
        socket_folder = Path(tempfile.mkdtemp(prefix="c2-complex-"))
        socket_path = socket_folder / "rpc.sock"
        with (root / "backend.log").open("w") as output:
            backend = await asyncio.create_subprocess_exec(str(BINARY), "app-server", "--listen", "unix://" + str(socket_path), env={**os.environ, "CODEX_HOME": str(home), "RUST_LOG": "codex_app_server=warn"}, stdout=output, stderr=output, start_new_session=True)
        await wait_socket(backend, socket_path)
        client_root = root / "recovery-client" if resume else root
        client_root.mkdir(exist_ok=True)
        client = BudgetedClient(client_root, socket_path, task, binaries)
        await client.connect()
        save(root / "transport.json", {"provider": provider, "model": MODEL, "effort": "high", "transport": "native_responses", "context_window": task.get("context_window", 64000), "auto_compact_limit": task.get("auto_compact_limit", 45000), "whole_arm_token_budget": task["budget"], "max_parallel": 2, "baseline_mode": "ordinary_codex" if task.get("normal_codex") else "single_agent", "explicit_context_catalog": (home / "benchmark-models.json").exists(), "context_capacity_not_provider_verified": True})
        yield client
    finally:
        if client:
            try:
                await asyncio.wait_for(client.close(), 10)
            except (Exception, asyncio.CancelledError):
                pass
        if backend and backend.returncode is None:
            backend.terminate()
            try:
                await asyncio.wait_for(backend.wait(), 15)
            except asyncio.TimeoutError:
                os.killpg(backend.pid, signal.SIGKILL)
                await backend.wait()
        if socket_folder:
            shutil.rmtree(socket_folder, ignore_errors=True)
        try:
            if relay:
                await asyncio.wait_for(relay.close(), 10)
        finally:
            (home / "config.toml").unlink(missing_ok=True)
