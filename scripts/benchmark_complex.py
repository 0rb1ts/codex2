import argparse
import asyncio
import hashlib
import json
from pathlib import Path, PurePosixPath
import shutil
import time

from benchmark_blueprint_adaptive import decide, drain_supervisor, run_graph, snapshot
from benchmark_blueprint_humaneval import MODEL, log, save
from benchmark_blueprint_metrics import collect
from benchmark_complex_host import native_host
from benchmark_complex_support import CORPUS, case, grade, initial_source
from benchmark_swe_support import candidate_patch, copy_source


CALIBRATIONS = {
    "feature": Path.home() / ".cache/codex2-benchmarks/runs/20261201-feature-preflight2",
    "pro": Path.home() / ".cache/codex2-benchmarks/runs/20261201-pro-preflight",
}

EXTENDED_OPTIONS = {"budget": 8000000, "wall_seconds": 7200, "context_window": 500000, "auto_compact_limit": 400000, "design_budget": None, "design_timeout": 7200, "supervisor_timeout": 7200, "progress_guard": True}

FOCUSED_WORK = (
    "Read BENCHMARK_TASK.md in bounded numbered ranges, then revisit only specific missing requirements. "
    "Use rg to locate relevant symbols and read narrow Bash ranges; when output is truncated, read only the omitted range rather than repeating the whole file or increasing max_output_tokens. "
    "After a bounded first investigation, save a concrete implementation change and run focused checks. Reuse existing findings instead of restarting broad repository exploration. "
    "Keep a short checkpoint in your own .bench-tmp/<role>-progress.md after meaningful implementation or validation milestones: decisions, completed work, next edits, and actual blockers. Consult it after compaction. "
    "Once the assigned contract and focused checks pass, finish promptly with concise actual evidence. "
    "A host checkpoint reminder may arrive after substantial tool use without source/test changes; persistent stagnation can stop the current worker or turn. "
)


def comparison_prompts(task, extended=False, normal_codex=False):
    common = (
        "Complete the repository task described in BENCHMARK_TASK.md, preserving every required interface, behavior and compatibility constraint. "
        "Read PROJECT_LAYOUT.md for orientation. This is one existing checkout with installed Python 3.11 and dependencies; python/python3/pytest aliases use that interpreter. "
        "Investigate relevant definitions and callers enough to establish a concrete implementation plan, then carry it through implementation and focused validation. "
        "Prefer a few substantial work packages with explicit inputs, output files, acceptance criteria and real dependencies. Parallelize independent work; serialize conflicting writes. "
        "Reuse findings and delegate bounded contracts instead of repeatedly exploring the same code. Preserve necessary caller compatibility; related files outside the named interfaces may need changes. "
        "Include an integration check across work packages and relevant regression tests. Fix actual in-scope failures, and stop when the complete requirements and checks are addressed. "
        "Do not create unnecessary review layers, repeated audits or progress-only tasks. Report actual changes, commands, results and remaining blockers concisely. "
        "Work only in this checkout. Do not fetch upstream, inspect another installed copy, hidden tests, benchmark caches or the other contender, or call external model APIs. "
        "Do not modify existing fixtures, conftest, test/build configuration or vendor dependencies. Add focused regression tests when useful. "
        f"Use {MODEL}/high for all agents. The entire arm, including planning and all agents, shares {task['budget']} reported tokens and {task.get('wall_seconds', 3000)} seconds; finish early when done. "
    )
    if extended:
        common += "During implementation: " + FOCUSED_WORK
    designer = common + (
        "Your role is Blueprint designer: design and SAVE the execution plan using blueprint_read/blueprint_apply; do not implement or run tests in this planning turn. "
        "Use bounded signature/call-site inspection to choose the smallest useful set of coarse tasks, including integration, followed by one external human acceptance gate. "
        "Use one existing workspace with path '.'. Persist precise project-relative output files or directory prefixes in every task's agent.outputs array, "
        'for example agent={"outputs":["package/source.py","tests/test_worker.py"]}; prose output lists do not configure the scheduler. '
        "Use disjoint self-test paths; put real dependencies between tasks sharing output files or requiring each other's API. No globs, worktrees or built-in subagents. "
        "Put the shared working guidance above and the complete assigned contract into each worker's goal, asking it to implement, validate and submit workflow_report promptly. "
        "Save early once the execution contracts are sound, then return briefly. A prose plan alone does not save a blueprint. "
    )
    baseline = common + (
        "Your role is the ordinary Codex main agent: autonomously choose and execute your plan, native subagent assignments, coordination and integration. "
        "Use native subagents when useful; the main agent may implement an independent work package while they work. "
        "At most two children may be open at once; close completed children before creating replacements. Give children the shared working guidance above and bounded contracts. "
        "Own the final integration and complete-task validation. Do not use the blueprint/workflow runtime. "
        if normal_codex else
        "Your role is an independent coding agent: perform the investigation, implementation and integration yourself, without delegation, other model calls or workflow execution. "
    )
    policy = {"max_parallel": 2, "max_attempts": 2, "max_cycles": 3, "token_budget": task["budget"]}
    supervisor = common + (
        "Your role is Supervisor: the saved blueprint is authorized for execution. Read the overview and only execution-critical omissions, "
        "then use workflow_runtime start with policy=" + json.dumps(policy) + ". "
        "Let the host dispatch workers; do not reimplement tasks, repeat their tests, add audit layers or poll with model calls. "
        "Inspect bounded evidence on actionable failures, coordinate targeted recovery and preserve independent completed work. "
        "Leave the final human gate to the external evaluator; no model may approve it. Return briefly after starting. "
    )
    return {"common": common, "designer": designer, "baseline": baseline, "supervisor": supervisor}


def record_provenance(root, selected):
    snapshot = root / "driver-source"
    snapshot.mkdir()
    records = {}
    for name in ["benchmark_complex.py", "benchmark_complex_host.py", "benchmark_native_relay.py", "benchmark_complex_support.py", "benchmark_progress.py", "benchmark_agent_family.py", "benchmark_blueprint_adaptive.py", "benchmark_blueprint_humaneval.py", "benchmark_blueprint_metrics.py", "benchmark_swe_support.py"]:
        source = Path(__file__).parent / name
        shutil.copy2(source, snapshot / name)
        records[name] = hashlib.sha256(source.read_bytes()).hexdigest()
    binaries = {}
    for binary in [Path.home() / ".cache/codex-target/debug/codex", Path.home() / ".cache/codex-target/debug/codex-code-mode-host"]:
        digest = hashlib.sha256()
        with binary.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(chunk)
        binaries[binary.name] = {"sha256": digest.hexdigest(), "bytes": binary.stat().st_size}
    save(root / "provenance.json", {"driver_sources": records, "binaries": binaries, "cases": {label: {"instance_id": case(label)["row"]["instance_id"], "base_commit": case(label)["row"]["base_commit"]} for label in selected}})


def validate_output_declarations(blueprint):
    issues = []
    for node in blueprint["nodes"]:
        if node["kind"] != "task":
            continue
        if node.get("agent", {}).get("model") not in [None, MODEL] or node.get("agent", {}).get("effort") not in [None, "high"]:
            issues.append(node["id"] + ": keep the inherited deepseek-v4.1-flash/high model settings")
        outputs = node.get("agent", {}).get("outputs")
        if not isinstance(outputs, list) or not outputs:
            issues.append(node["id"] + ": missing node.agent.outputs array")
            continue
        for output in outputs:
            if not isinstance(output, str) or not output or output == "." or Path(output).is_absolute() or ".." in Path(output).parts or any(marker in output for marker in ['*', '?', '[']):
                issues.append(node["id"] + ": outputs must be explicit project-relative files or directory prefixes")
    if issues:
        return issues
    tasks = [node for node in blueprint["nodes"] if node["kind"] == "task"]
    downstream = {}
    for edge in blueprint.get("edges", []):
        downstream.setdefault(edge["from"], set()).add(edge["to"])
    def reaches(start, target):
        pending = list(downstream.get(start, []))
        visited = set()
        while pending:
            current = pending.pop()
            if current == target:
                return True
            if current not in visited:
                visited.add(current)
                pending.extend(downstream.get(current, []))
        return False
    for position, left in enumerate(tasks):
        for right in tasks[position + 1:]:
            if reaches(left["id"], right["id"]) or reaches(right["id"], left["id"]):
                continue
            left_paths = [PurePosixPath(output) for output in left["agent"]["outputs"]]
            right_paths = [PurePosixPath(output) for output in right["agent"]["outputs"]]
            if any(first == second or first in second.parents or second in first.parents for first in left_paths for second in right_paths):
                issues.append(left["id"] + "/" + right["id"] + ": overlapping outputs require a dependency or disjoint declarations")
    return issues


async def freeze(client, graph, directory):
    if not graph.get("blueprint_id"):
        return None
    run = (await client.workflow("run_read", blueprint_id=graph["blueprint_id"]))["run"]
    if not run:
        return None
    if run["status"] not in ["completed", "cancelled", "waiting_approval"]:
        await client.workflow("run_control", id=run["id"], control="cancel", note="Freeze benchmark candidate before external grading")
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            run = (await client.workflow("run_read", id=run["id"]))["run"]
            if run["status"] == "cancelled":
                break
            await asyncio.sleep(0.5)
        else:
            raise RuntimeError("Cannot grade while a worker might still write")
    await snapshot(client, run, directory / "nodes")
    return run


def scope_audit(root):
    suspicious = []
    for path in (root / "home/sessions").rglob("*.jsonl"):
        calls = {}
        for line in path.read_text().splitlines():
            record = json.loads(line)
            payload = record.get("payload", {})
            if record["type"] != "response_item":
                continue
            if payload.get("type") == "function_call":
                arguments = payload.get("arguments", "")
                if any(marker in arguments for marker in ["selected-private", "-original", "preflight", "site-packages/sphinx", "dist-packages/sphinx", "site-packages/openlibrary", "dist-packages/openlibrary", "https://github.com", "https://raw.githubusercontent"]):
                    calls[payload["call_id"]] = arguments
            if payload.get("type") == "function_call_output" and payload.get("call_id") in calls:
                suspicious.append({"thread": path.name, "arguments": calls[payload["call_id"]], "output": payload.get("output", "")})
    save(root / "scope-audit.json", suspicious)
    return len(suspicious)


async def run_case(label, root, setup_only=False, resume_frozen=False, extended=False, normal_codex=False, baseline_only=False, observe_native=False):
    task = case(label)
    task["normal_codex"] = normal_codex
    task["observe_native"] = observe_native
    if extended:
        task.update(EXTENDED_OPTIONS)
    task["calibration_root"] = CALIBRATIONS[label]
    calibration = json.loads((CALIBRATIONS[label] / "calibration.json").read_text())
    if not calibration["eligible"]:
        raise RuntimeError("Environment controls failed; no scored model work is allowed")
    if label == "feature" and not calibration.get("declared_contract_reference", {}).get("resolved"):
        raise RuntimeError("Feature qualification requires the declared-interface reference control, not only a full-source oracle")
    if resume_frozen:
        state = json.loads((root / "state.json").read_text())
        if state.get("runtime_status") != "cancelled" or state.get("baselines") or state.get("grade"):
            raise RuntimeError("Recovery is limited to a frozen, ungraded candidate with no baseline started")
        state["harness_recovery"] = "Replay the unchanged frozen candidate after repairing added-file patch metadata; do not resume model execution"
    else:
        root.mkdir(mode=0o700, parents=True)
        save(root / "calibration.json", calibration)
        initial_source(task, root / "initial")
        for mode in ["blueprint", "baseline"]:
            copy_source(root / "initial", root / mode)
    title = ("FeatureBench · Sphinx HTML" if label == "feature" else "SWE-bench Pro HARD-51 · MARC 880")
    if not resume_frozen:
        state = {"model": MODEL, "transport": "native_responses", "case": label, "instance_id": task["row"]["instance_id"], "started_monotonic": time.monotonic(), "token_budget_per_arm": task["budget"], "context_window": task.get("context_window", 64000), "auto_compact_limit": task.get("auto_compact_limit", 45000), "extended": extended, "baseline_mode": "ordinary_codex" if normal_codex else "single_agent"}
    save(root / "state.json", state)
    if baseline_only:
        state["baseline_only"] = True
        save(root / "state.json", state)
    prompts = comparison_prompts(task, extended, normal_codex)
    save(root / "prompts.json", prompts)
    try:
        async with native_host(root, task, resume=resume_frozen) as client:
            if setup_only:
                state["setup_only"] = True
                log("complex_sandbox_verified", label=label)
                return state
            if not baseline_only:
                graph_directory = root / "hard/graph"
                graph = {}
                try:
                    if resume_frozen:
                        raise RuntimeError(state.get("graph_error", "Frozen benchmark execution"))
                    graph, run = await run_graph(client, root / "blueprint", title, prompts["designer"],
                        graph_directory, policy={"max_parallel": 2, "max_attempts": 2, "max_cycles": 3, "token_budget": task["budget"]}, design_timeout=task.get("design_timeout", 300), execution_timeout=task.get("wall_seconds", 3000), plan_validator=validate_output_declarations if extended else None, end_to_end_timeout=task.get("wall_seconds") if extended else None, recovery_timeout=600 if extended else 90, supervisor_prompt=prompts["supervisor"], supervisor_timeout=task.get("supervisor_timeout", 600))
                except Exception as error:
                    state["graph_error"] = str(error)
                    if (graph_directory / "state.json").exists():
                        graph = json.loads((graph_directory / "state.json").read_text())
                    log("complex_blueprint_stopped", label=label, error=str(error))
                run = await freeze(client, graph, graph_directory)
                state.update(graph)
                if not resume_frozen:
                    state["seconds_to_review"] = time.monotonic() - graph.get("started_monotonic", state["started_monotonic"])
                if run:
                    state["runtime_status"] = run["status"]
                evaluation = root / ("evaluation-blueprint-frozen" if resume_frozen else "evaluation-blueprint")
                state["evaluation_blueprint"] = str(evaluation)
                state["grade"] = [await asyncio.to_thread(grade, label, root / "initial", root / "blueprint", evaluation, calibration)]
                save(root / "hard/frozen-blueprint.json", state)
                if run:
                    save(root / "hard/run-final.json", await decide(client, run, state["grade"][0]["resolved"], "Frozen external benchmark result; no hidden-test feedback is supplied for rework"))
                if graph.get("supervisor"):
                    await drain_supervisor(client, graph["supervisor"])
                log("complex_blueprint_graded", label=label, resolved=state["grade"][0]["resolved"], f2p_percent=state["grade"][0].get("f2p_percent"))
            client.phase = "baseline"
            baseline = await client.thread(root / "baseline", title + (" · Ordinary Codex" if normal_codex else " · Single agent"))
            client.baseline_id = baseline
            state["baselines"] = [{"thread_id": baseline, "instance_id": task["row"]["instance_id"]}]
            save(root / "state.json", state)
            started = time.monotonic()
            log("complex_baseline_started", label=label, thread=baseline)
            try:
                await client.turn(baseline, prompts["baseline"], timeout=task.get("wall_seconds", 3000))
                patch, _ = candidate_patch(root / "initial", root / "baseline")
                remaining = task.get("wall_seconds", 3000) - (time.monotonic() - started)
                if not patch and remaining > 30:
                    state["baseline_completion_reminder"] = True
                    await client.turn(baseline, "Continue the original authorized task using your existing investigation. No implementation changes have been saved. Complete the repair and relevant checks or report the actual blocker. Do not restart investigation or fetch references. " + ("Reuse and coordinate native agents when helpful. " if normal_codex else "Do not call other agents. ") + "This is the only completion reminder; there is no hidden-test feedback.", timeout=remaining)
            except Exception as error:
                state["baseline_error"] = str(error)
                log("complex_baseline_stopped", label=label, error=str(error))
            if normal_codex:
                state["baseline_family"] = await client.freeze_baseline()
                state["baselines"][0]["thread_ids"] = state["baseline_family"]["thread_ids"]
            state["baseline_seconds"] = time.monotonic() - started
            state["baselines"][0]["seconds"] = state["baseline_seconds"]
            state["baseline_grade"] = [await asyncio.to_thread(grade, label, root / "initial", root / "baseline", root / "evaluation-baseline", calibration)]
            save(root / "hard/state.json", state)
            save(root / "state.json", state)
            client.checkpoint()
            log("complex_case_completed", label=label, blueprint=state["grade"][0]["resolved"] if state.get("grade") else None, baseline=state["baseline_grade"][0]["resolved"])
    finally:
        state["ended_monotonic"] = time.monotonic()
        save(root / "state.json", state)
    save(root / "metrics.json", collect(root))
    state["scope_audit_matches"] = scope_audit(root)
    save(root / "state.json", state)
    return state


async def main(root, selected, setup_only=False, resume_frozen=False, extended=False, normal_codex=False, baseline_only=False, observe_native=False):
    if baseline_only and (not normal_codex or resume_frozen):
        raise ValueError("--baseline-only requires --normal-codex and a fresh run")
    root.mkdir(mode=0o700, exist_ok=resume_frozen)
    protocol = {
        "model": MODEL, "effort": "high", "cases": selected, "max_parallel_blueprint": 2,
        "baseline_mode": "ordinary_codex" if normal_codex else "single_agent",
        "baseline_only": baseline_only,
        "native_request_telemetry": observe_native,
        "native_agents": {"enabled": normal_codex, "version": "v1", "max_concurrent_children": 2, "max_depth": 1, "same_model_effort": True, "all_descendants_in_budget": normal_codex, "freeze_before_grading": normal_codex},
        "same_provider_and_dependencies_per_pair": True, "context_window": 500000 if extended else 64000, "auto_compact_limit": 400000 if extended else 45000,
        "prompt_policy": "Identical common task, quality, coordination, validation and efficiency guidance; only role/tool-specific suffixes differ. Exact prompts saved in each case/prompts.json.",
        "wall_limit_per_arm_seconds": 7200 if extended else 3000, "token_budgets_per_arm": {label: 8000000 if extended else case(label)["budget"] for label in selected},
        "extended": extended, "progress_guard": {"soft": {"tokens_without_change": 1000000, "min_calls": 8, "or_calls": 40, "min_tokens_for_calls": 250000}, "hard_after_reminder": {"tokens_without_change": 2000000, "min_calls": 16, "or_calls": 80, "min_tokens_for_calls": 500000}, "one_reminder_per_thread": True} if extended else None,
        "end_to_end_deadlines": extended,
        "blueprint_stage_limits": {"designer_token_subcap": None if extended else 300000, "designer_turn_seconds": 7200 if extended else 300, "supervisor_turn_seconds": 7200 if extended else 600, "all_stages_share_remaining_arm_time_and_tokens": extended},
        "comparison_to_previous": "Changed budgets, context size, planning validation, reading guidance and runtime hint; not a budget-only causal ablation" if extended else None,
        "selection": "Preselected by cross-file feature size, HARD-51 membership and successful base/reference controls before model generation; no replacement by model outcome.",
        "feature_dataset_revision": "76b4a4566e04f4bcc13c35125d4f301791efa736", "pro_dataset_revision": "2d52cb3df914a3fcf80c7f66738b3a88ae37fc50",
        "local_qualification_not_official_docker_leaderboard": True,
        "setup_only": setup_only,
    }
    if not resume_frozen:
        save(root / "protocol.json", protocol)
        record_provenance(root, selected)
    results = {}
    for label in selected:
        results[label] = await run_case(label, root / label, setup_only, resume_frozen and (root / label / "state.json").exists(), extended, normal_codex, baseline_only, observe_native)
        save(root / "results.json", results)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("root", type=Path)
    parser.add_argument("--case", choices=["all", "feature", "pro"], default="all")
    parser.add_argument("--setup-only", action="store_true")
    parser.add_argument("--resume-frozen", action="store_true")
    parser.add_argument("--extended", action="store_true")
    parser.add_argument("--normal-codex", action="store_true", help="Compare against ordinary Codex with autonomous native subagent delegation")
    parser.add_argument("--baseline-only", action="store_true", help="Run only the ordinary Codex arm using fresh source and history")
    parser.add_argument("--observe-native", action="store_true", help="Record native request latency and independent provider usage without changing request bodies")
    arguments = parser.parse_args()
    asyncio.run(main(arguments.root.resolve(), ["feature", "pro"] if arguments.case == "all" else [arguments.case], arguments.setup_only, arguments.resume_frozen, arguments.extended, arguments.normal_codex, arguments.baseline_only, arguments.observe_native))
