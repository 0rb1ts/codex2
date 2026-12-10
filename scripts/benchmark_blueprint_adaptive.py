import argparse
import asyncio
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import time

from benchmark_blueprint_humaneval import Client, MODEL, evaluate, log, prepare, property_checks, save
from benchmark_swe_support import CACHE, REVISION, candidate_patch, grade, public_tasks, selected_tasks


BINARY = Path.home() / ".cache/codex-target/debug/codex"
SOURCE_HOME = Path.home() / ".codex2"


async def wait_socket(process, socket_path):
    for iteration in range(200):
        if process.returncode is not None:
            raise RuntimeError("Benchmark backend exited; inspect backend.log")
        if socket_path.exists():
            return
        await asyncio.sleep(0.1)
    raise TimeoutError("Benchmark backend did not create its socket")


def install_scope_profile(home):
    entries = {":minimal": "read", ":project_roots": "write", str(BINARY.parent): "read"}
    for directory in sys.path:
        if directory and ("site-packages" in directory or "dist-packages" in directory) and Path(directory).is_dir():
            entries[str(Path(directory).resolve())] = "read"
            installed = Path(directory) / "sympy"
            if installed.is_dir():
                entries[str(installed.resolve())] = "deny"
    for directory in ["/lib/python3/dist-packages/sympy", "/usr/lib/python3/dist-packages/sympy"]:
        if Path(directory).is_dir():
            entries[directory] = "deny"
    lines = ["", "[permissions.benchmark.filesystem]"]
    lines.extend(json.dumps(name) + "=" + json.dumps(access) for name, access in entries.items())
    lines.extend(["", "[permissions.benchmark.network]", "enabled=false", ""])
    with (home / "config.toml").open("a") as output:
        output.write("\n".join(lines))


def verify_scope(root, home):
    probe = root / "scope-probe"
    shutil.copytree(CACHE / "bases" / "sympy__sympy-22080", probe, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    sibling = root / "scope-sibling.txt"
    sibling.write_text("Must not be readable from the worker workspace.\n")
    private = home / "private-sentinel.txt"
    private.write_text("Private backend data must not be readable from a worker.\n")
    blocked = [str(CACHE / "selected-private.json"), "/tmp/codex2-swe-preflight.log", str(sibling), str(private)]
    for directory in sys.path:
        installed = Path(directory or ".") / "sympy/printing/pycode.py"
        if installed.is_file() and ("site-packages" in directory or "dist-packages" in directory):
            blocked.append(str(installed.resolve()))
    for directory in ["/lib/python3/dist-packages/sympy", "/usr/lib/python3/dist-packages/sympy"]:
        candidate = str(Path(directory) / "core/assumptions.py")
        if Path(candidate).is_file() and candidate not in blocked:
            blocked.append(candidate)
    assert all(Path(name).exists() for name in blocked)
    code = "import pathlib,json,sympy,numpy,mpmath,gmpy2; blocked=" + repr(blocked) + "; results=[]\nfor name in blocked:\n try: pathlib.Path(name).read_bytes(); results.append([name,False])\n except (PermissionError,FileNotFoundError): results.append([name,True])\nprint(json.dumps({'source':sympy.__file__,'blocked':results})); assert all(result[1] for result in results)\n"
    command = [str(BINARY), "sandbox", "-P", "benchmark", "-C", str(probe), "--", sys.executable, "-B", "-c", code]
    completed = subprocess.run(command, env={**os.environ, "CODEX_HOME": str(home)}, capture_output=True, text=True, timeout=30)
    save(root / "scope-proof.json", {"exit_code": completed.returncode, "output": completed.stdout, "stderr": completed.stderr})
    if completed.returncode:
        raise RuntimeError("Benchmark filesystem isolation proof failed; inspect scope-proof.json")
    shutil.rmtree(probe)
    log("adaptive_scope_verified", blocked_paths=len(blocked))


async def snapshot(client, run, directory):
    directory.mkdir(parents=True, exist_ok=True)
    save(directory / "run.json", run)
    for node in run["nodes"]:
        result = await client.workflow("run_read", id=run["id"], node_id=node["id"])
        save(directory / (node["id"] + ".json"), result)


async def run_graph(client, workspace, title, prompt, directory, resume_design=False, policy=None, design_timeout=1200, execution_timeout=2700, plan_validator=None, end_to_end_timeout=None, recovery_timeout=90, supervisor_prompt=None, supervisor_timeout=600):
    started = time.monotonic()
    directory.mkdir(parents=True, exist_ok=True)
    if resume_design:
        result = json.loads((directory / "state.json").read_text())
        designer, supervisor = result["designer"], result["supervisor"]
        for thread_id in [designer, supervisor]:
            await client.rpc("thread/resume", {"threadId": thread_id, "cwd": str(workspace), "model": MODEL, "modelProvider": "SELF", "permissions": client.permissions, "approvalPolicy": "never"})
        blueprint = (await client.workflow("read", id=result["blueprint_id"]))["blueprint"]
        started = result["started_monotonic"]
        result["manual_design_resume"] = True
        result["design_turns"] = 1
    else:
        blueprint = (await client.workflow("create", project=str(workspace), title=title))["blueprint"]
        designer = await client.thread(workspace, title + " · Designer")
        supervisor = await client.thread(workspace, title + " · Supervisor")
        await client.workflow("bind", id=blueprint["id"], thread_id=designer, role="designer")
        await client.workflow("bind", id=blueprint["id"], thread_id=supervisor, role="supervisor")
        result = {"blueprint_id": blueprint["id"], "designer": designer, "supervisor": supervisor, "started_monotonic": started, "design_turns": 0}
    arm_deadline = started + end_to_end_timeout if end_to_end_timeout is not None else None

    def remaining_timeout(stage_timeout):
        if arm_deadline is None:
            return stage_timeout
        remaining = arm_deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("Benchmark end-to-end deadline exceeded before next stage")
        return min(stage_timeout, remaining)

    save(directory / "state.json", result)
    log("adaptive_design_started", title=title)
    correction = "Continue the original authorized design task using your existing investigation. The saved blueprint still lacks executable tasks or the required external gate. Read current design facts, then actually SAVE the task/workspace/dependency/gate definitions with blueprint_apply. Plain text and reasoning do not update the graph. Preserve all original requirements. Do not implement, fetch references, start execution, or repeat source investigation already completed. Return briefly after the plan is saved."
    for design_turn in range(1 if resume_design else 2):
        await client.turn(designer, correction if resume_design or design_turn else prompt, timeout=remaining_timeout(design_timeout))
        result["design_turns"] += 1
        result["design_seconds"] = time.monotonic() - started
        blueprint = (await client.workflow("read", id=blueprint["id"]))["blueprint"]
        save(directory / "blueprint.json", blueprint)
        result["task_count"] = sum(node["kind"] == "task" for node in blueprint["nodes"])
        result["gate_count"] = sum(node["kind"] == "gate" for node in blueprint["nodes"])
        issues = plan_validator(blueprint) if plan_validator else []
        result["plan_validation_issues"] = issues
        save(directory / "state.json", result)
        if result["task_count"] and result["gate_count"] and not issues:
            break
        if issues:
            correction = "Read current graph facts and correct these saved execution fields using blueprint_apply, preserving the full task and existing useful design: " + json.dumps(issues) + ". Use node.agent.outputs for machine-readable relative output paths, not only prose. Return after saving; do not repeat source investigation or implement."
        log("adaptive_design_incomplete", title=title, design_turns=result["design_turns"])
    else:
        raise RuntimeError("The saved plan must contain implementation work and external benchmark acceptance")
    log("adaptive_design_completed", title=title, tasks=result["task_count"], gates=result["gate_count"], seconds=result["design_seconds"])
    selected_policy = policy or {"max_parallel": 2, "max_attempts": 2, "max_cycles": 3, "token_budget": 8000000}
    await client.turn(supervisor, supervisor_prompt or (
        "The saved benchmark plan is authorized for execution. Read the overview, inspect only genuinely omitted execution-critical fields, "
        "then use workflow_runtime start with policy=" + json.dumps(selected_policy) + ". "
        "Workers inherit the selected deepseek-v4.1-flash/high configuration. The source directories already exist and the environment has passed external baseline/reference controls. "
        "Do not implement tasks or repeat worker tests yourself. Let the host dispatch the work. Read bounded evidence only on actionable failures; "
        "prefer targeted recovery and preserve independent completed results. Do not add audit stages or poll the run with model calls. "
        "Leave all gates to the external benchmark operator; no model may approve them. Return briefly after starting."), timeout=remaining_timeout(supervisor_timeout))
    previous = None
    deadline = arm_deadline if arm_deadline is not None else time.monotonic() + execution_timeout
    paused_at = None
    while time.monotonic() < deadline:
        run = (await client.workflow("run_read", blueprint_id=blueprint["id"]))["run"]
        if not run:
            await asyncio.sleep(1)
            continue
        result["run_id"] = run["id"]
        status = (run["status"], tuple((node["id"], node["status"], node.get("attempt_id"), node.get("thread_id")) for node in run["nodes"]))
        if status != previous:
            log("adaptive_progress", title=title, status=run["status"], tokens=run["total_tokens"], nodes={node["id"]: node["status"] for node in run["nodes"]})
            save(directory / "run-latest.json", run)
            save(directory / "state.json", result)
            client.checkpoint()
            previous = status
        if all(node["status"] in ["done", "waiting_approval", "skipped"] for node in run["nodes"]):
            break
        if run["status"] in ["completed", "cancelled", "recovery_required"]:
            break
        if run["status"] == "paused":
            paused_at = paused_at or time.monotonic()
            if time.monotonic() - paused_at > recovery_timeout:
                log("adaptive_paused_unresolved", reason=run["reason"])
                break
        else:
            paused_at = None
        await asyncio.sleep(1)
    else:
        run_id = result.get("run_id")
        if run_id:
            await client.workflow("run_control", id=run_id, control="cancel", note="Benchmark execution deadline exceeded")
        raise TimeoutError(f"Benchmark execution exceeded {execution_timeout} seconds")
    if any(node["status"] in ["queued", "starting", "running", "cancel_requested"] for node in run["nodes"]):
        await client.workflow("run_control", id=run["id"], control="cancel", note="Freeze incomplete benchmark candidates before evaluation")
        freeze_deadline = time.monotonic() + 60
        while time.monotonic() < freeze_deadline:
            run = (await client.workflow("run_read", id=run["id"]))["run"]
            if run["status"] == "cancelled":
                break
            await asyncio.sleep(0.5)
        else:
            raise TimeoutError("Workers did not stop; no mutable candidate will be graded")
    result["ready_monotonic"] = time.monotonic()
    result["seconds_to_review"] = result["ready_monotonic"] - started
    result["runtime_status"] = run["status"]
    await snapshot(client, run, directory / "nodes")
    save(directory / "state.json", result)
    return result, run


async def decide(client, run, passed, note):
    for node in run["nodes"]:
        if node["status"] == "waiting_approval":
            await client.workflow("run_gate_decide", id=run["id"], node_id=node["id"], review_key=node["review_key"], decision="approved" if passed else "rejected", note=note)
    result = (await client.workflow("run_read", id=run["id"]))["run"]
    if result["status"] not in ["completed", "cancelled"]:
        await client.workflow("run_control", id=run["id"], control="cancel", note="Evaluation frozen; do not use hidden test feedback for another scored attempt")
    return (await client.workflow("run_read", id=run["id"]))["run"]


async def drain_supervisor(client, thread_id):
    deadline = time.monotonic() + 120
    idle_since = None
    while time.monotonic() < deadline:
        history = await client.rpc("thread/read", {"threadId": thread_id, "includeTurns": False})
        active = history["thread"]["status"]["type"] == "active"
        if active:
            idle_since = None
        else:
            idle_since = idle_since or time.monotonic()
            if time.monotonic() - idle_since > 4:
                return
        await asyncio.sleep(1)


async def light_test(client, root):
    manifest = prepare(root)
    state, run = await run_graph(client, root / "blueprint", "Adaptive HumanEval-12",
        "Design and SAVE an appropriately sized executable workflow for these 12 small independent Python functions. Read README.md and manifest.json. "
        "The implementation deliverables are complete solution.py modules next to the public prompt.py files, focused executable self-tests and a concise result. "
        "Choose the useful task granularity yourself; implementing, testing and fixing a small function belong together. "
        "Use existing workspace declarations for the supplied directories and precise outputs for genuinely parallel work. "
        "The external evaluator performs final independent hidden-test grading, so add an external human gate after all required work. "
        "Do not implement code or start execution in this design turn; save real nodes and dependencies with blueprint_apply. "
        "Preserve all 12 requirements, respect the source-only benchmark rules, and use inherited model settings.", root / "graph")
    state["grade"] = await asyncio.to_thread(evaluate, root, "blueprint")
    state["properties"] = await asyncio.to_thread(property_checks, root, "blueprint")
    passed = all(row["passed"] for row in state["grade"] + state["properties"])
    save(root / "frozen-grade.json", state)
    final = await decide(client, run, passed, "External operator: frozen official HumanEval tests and independent 100-case property checks per task")
    save(root / "run-final.json", final)
    await drain_supervisor(client, state["supervisor"])
    log("adaptive_light_completed", tasks=state["task_count"], passed=sum(row["passed"] for row in state["grade"]), seconds=state["seconds_to_review"])
    return state


async def hard_test(client, root, resume_design=False):
    if not resume_design:
        for mode in ["blueprint", "baseline"]:
            public_tasks(root / mode)
    state, run = await run_graph(client, root / "blueprint", "SWE-bench Verified · SymPy 3",
        "Design and SAVE a workflow to repair the three real repository issues described in tasks.json. "
        "Each listed directory is an independent source snapshot at its own base commit with BENCHMARK_TASK.md, existing tests and a verified working environment. "
        "Repair the actual implementation, add focused regression coverage and run relevant existing tests in each snapshot. "
        "Choose coarse, independently verifiable tasks suited to the issue complexity; avoid mechanical research/audit stages and do not duplicate the same investigation across agents. "
        "Separate existing workspace declarations allow independent issues to run concurrently without shared writes. Use precise output declarations when sharing a workspace. "
        "Use an external human gate after required work; independent benchmark tests are held by the evaluator and unavailable to any agent. "
        "Do not fetch upstream history, benchmark data or reference patches. No implementation or worker spawning in this planning turn. "
        "Commit the actual nodes and dependencies with blueprint_apply. Workers inherit the selected model; keep contracts concrete and results concise.", root / "graph", resume_design)
    state["grade"] = await asyncio.to_thread(grade, root / "blueprint", root / "evaluation-blueprint")
    passed = all(row["resolved"] for row in state["grade"])
    save(root / "frozen-blueprint.json", state)
    save(root / "run-final.json", await decide(client, run, passed, "External operator: original SWE-bench Verified held-out tests; all FAIL_TO_PASS and PASS_TO_PASS required; feedback frozen"))
    await drain_supervisor(client, state["supervisor"])
    state["baselines"] = []
    state["baseline_started_monotonic"] = time.monotonic()
    for row in selected_tasks():
        workspace = root / "baseline" / row["instance_id"]
        baseline = await client.thread(workspace, "Single agent · " + row["instance_id"])
        log("adaptive_hard_baseline_started", thread=baseline, instance=row["instance_id"])
        baseline_started = time.monotonic()
        seconds = await client.turn(baseline,
            "Repair the real SymPy issue in BENCHMARK_TASK.md autonomously. This source snapshot has no Git history and its environment was validated. "
            "Investigate the underlying cause, fix the implementation, add focused regression coverage and run relevant existing tests. "
            "Use python3 -B bin/test -C --no-colors --verbose <test paths>. Work only in this snapshot. "
            "Do not inspect other installed versions of SymPy or any other repository, fetch upstream history or reference answers, "
            "read benchmark caches/hidden tests/other contenders, alter test infrastructure, delegate or call other models. "
            "The sandbox intentionally blocks reference copies; import this checkout from its working directory. "
            "Stop once the issue and required checks are addressed. Return concise actual validation and remaining limitations; do not grow a new audit framework.", timeout=2700)
        patch, _ = candidate_patch(CACHE / "bases" / row["instance_id"], workspace)
        continued = not patch and time.monotonic() - baseline_started < 2670
        if continued:
            log("adaptive_baseline_incomplete", instance=row["instance_id"])
            await client.turn(baseline, "Continue the original repair task using your existing investigation. The workspace has no saved implementation changes yet. Complete the authorized repair and focused checks, or report the actual blocker. Do not repeat completed source investigation, fetch reference copies or other contenders, delegate, or change the test infrastructure. This is the only completion reminder; no hidden-test feedback is available.", timeout=2700 - (time.monotonic() - baseline_started))
        seconds = time.monotonic() - baseline_started
        state["baselines"].append({"instance_id": row["instance_id"], "thread_id": baseline, "seconds": seconds, "completion_reminder": continued})
        save(root / "state.json", state)
    state["baseline_ended_monotonic"] = time.monotonic()
    state["baseline_seconds"] = state["baseline_ended_monotonic"] - state["baseline_started_monotonic"]
    state["baseline_grade"] = await asyncio.to_thread(grade, root / "baseline", root / "evaluation-baseline")
    save(root / "state.json", state)
    log("adaptive_hard_completed", blueprint_resolved=sum(row["resolved"] for row in state["grade"]), baseline_resolved=sum(row["resolved"] for row in state["baseline_grade"]), blueprint_seconds=state["seconds_to_review"], baseline_seconds=state["baseline_seconds"])
    return state


async def main(root, only, native=True, resume_design=False):
    if resume_design:
        if not native or only != "hard" or (root / "resume-design.json").exists():
            raise ValueError("Design resume is limited to one native hard-test recovery")
        previous = json.loads((root / "state.json").read_text())
        if previous.get("transport") != "native_responses":
            raise ValueError("Cannot change transport while resuming design")
        with sqlite3.connect("file:" + str(root / "home/workflows/workflow.sqlite") + "?mode=ro", uri=True) as connection:
            if connection.execute("SELECT COUNT(*) FROM workflow_runs").fetchone()[0]:
                raise ValueError("Cannot resume design after any execution run was created")
        archive = root / "before-design-resume"
        archive.mkdir()
        for name in ["state.json", "backend.log", "notifications.jsonl", "usage.json", "client_requests.json", "scope-proof.json"]:
            if (root / name).exists():
                shutil.copy2(root / name, archive / name)
        save(root / "resume-design.json", {"previous_state": previous, "resumed_monotonic": time.monotonic()})
    elif (root / "state.json").exists():
        raise FileExistsError("Use a fresh benchmark root")
    root.mkdir(parents=True, exist_ok=True)
    root.chmod(0o700)
    home = root / "home"
    home.mkdir(mode=0o700, exist_ok=resume_design)
    provider = None
    if native:
        source = json.loads(subprocess.check_output([
            "/usr/bin/python3.11", "-c",
            "import json,tomllib,pathlib; config=tomllib.loads((pathlib.Path.home()/'.codex2/config.toml').read_text()); name=config['model_provider']; print(json.dumps({'id':name, **config['model_providers'][name]}))",
        ], text=True))
        if source.get("wire_api") != "responses":
            raise ValueError("Native benchmark requires a configured Responses provider")
        provider = source
    endpoint = provider["base_url"] if provider else "http://127.0.0.1:1/v1"
    token = provider.get("experimental_bearer_token") if provider else None
    if provider and not token:
        raise ValueError("Native benchmark requires the configured provider's bearer token")
    credential = "experimental_bearer_token=" + json.dumps(token) + "\n" if token else ""
    (home / "config.toml").write_text(
        f'model="{MODEL}"\nmodel_provider="SELF"\nmodel_reasoning_effort="high"\nmodel_context_window=500000\n'
        'approval_policy="never"\ndefault_permissions="benchmark"\nthread_unload_delay_secs=3600\n'
        '[model_providers.SELF]\nname="Benchmark provider"\n'
        f'base_url={json.dumps(endpoint)}\nwire_api="responses"\nrequires_openai_auth=false\n{credential}'
    )
    (home / "config.toml").chmod(0o600)
    try:
        install_scope_profile(home)
        verify_scope(root, home)
    except BaseException:
        (home / "config.toml").unlink(missing_ok=True)
        raise
    socket_folder = Path(tempfile.mkdtemp(prefix="c2-bench-"))
    socket_path = socket_folder / "rpc.sock"
    bridge = None
    backend = None
    client = None
    state = {"root": str(root), "model": MODEL, "dataset_revision": REVISION, "started_monotonic": time.monotonic(), "transport": "native_responses" if native else "chat_bridge", "source_provider": provider["id"] if provider else "KK"}
    save(root / "state.json", state)
    try:
        if not native:
            with (root / "bridge.log").open("w") as bridge_output:
                bridge = await asyncio.create_subprocess_exec(sys.executable, "-u", str(Path(__file__).with_name("benchmark_responses_bridge.py")), str(root), stdout=bridge_output, stderr=bridge_output, start_new_session=True)
            for iteration in range(100):
                if (root / "bridge-url.txt").exists():
                    break
                if bridge.returncode is not None:
                    raise RuntimeError("Benchmark adapter exited")
                await asyncio.sleep(0.1)
            endpoint = (root / "bridge-url.txt").read_text().strip()
        overrides = ["-c", 'model_provider="SELF"', "-c", "model=" + json.dumps(MODEL), "-c", 'model_providers.SELF.name="Benchmark adapter"', "-c", 'model_providers.SELF.wire_api="responses"', "-c", "model_providers.SELF.requires_openai_auth=false", "-c", "model_providers.SELF.base_url=" + json.dumps(endpoint), "-c", "model_context_window=500000", "-c", 'model_reasoning_effort="high"', "-c", 'web_search="disabled"', "-c", "features.task_graph=false", "-c", "features.goals=false", "-c", "features.multi_agent=false", "-c", "features.multi_agent_v2=false", "-c", "thread_unload_delay_secs=3600"]
        with (root / "backend.log").open("w") as backend_output:
            backend = await asyncio.create_subprocess_exec(str(BINARY), *overrides, "app-server", "--listen", "unix://" + str(socket_path), env={**os.environ, "CODEX_HOME": str(home), "RUST_LOG": "codex_app_server=warn"}, stdout=backend_output, stderr=backend_output, start_new_session=True)
        await wait_socket(backend, socket_path)
        client = Client(root, socket_path, permissions="benchmark", mcp_servers=[])
        await client.connect()
        if only in ["all", "light"]:
            state["light"] = await light_test(client, root / "light")
            save(root / "state.json", state)
        if only in ["all", "hard"]:
            state["hard"] = await hard_test(client, root / "hard", resume_design)
            save(root / "state.json", state)
        state["ended_monotonic"] = time.monotonic()
        save(root / "state.json", state)
    except BaseException as error:
        state["error"] = str(error)
        save(root / "state.json", state)
        log("adaptive_error", error=str(error))
        raise
    finally:
        if client:
            try:
                await asyncio.wait_for(client.close(), 10)
            except (Exception, asyncio.CancelledError) as error:
                log("adaptive_client_cleanup", error=repr(error))
        for process in [backend, bridge]:
            if process and process.returncode is None:
                process.terminate()
                try:
                    await asyncio.wait_for(process.wait(), 15)
                except asyncio.TimeoutError:
                    os.killpg(process.pid, signal.SIGKILL)
                    await process.wait()
        shutil.rmtree(socket_folder, ignore_errors=True)
        for name in ["config.toml", "auth.json"]:
            (home / name).unlink(missing_ok=True)
        if (home / "skills").is_symlink():
            (home / "skills").unlink()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("root", type=Path)
    parser.add_argument("--only", choices=["all", "light", "hard"], default="all")
    transport = parser.add_mutually_exclusive_group()
    transport.add_argument("--native", dest="native", action="store_true")
    transport.add_argument("--bridge", dest="native", action="store_false")
    parser.set_defaults(native=True)
    parser.add_argument("--resume-design", action="store_true")
    arguments = parser.parse_args()
    asyncio.run(main(arguments.root.resolve(), arguments.only, arguments.native, arguments.resume_design))
