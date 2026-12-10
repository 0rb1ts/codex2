import argparse
from collections import defaultdict
import json
from pathlib import Path
import sqlite3

from benchmark_agent_family import AgentFamily


TOKEN_FIELDS = ["input_tokens", "output_tokens", "total_tokens", "cached_input_tokens", "reasoning_output_tokens"]


def read_json(path):
    return json.loads(path.read_text())


def records(path):
    for line in path.read_text().splitlines():
        if line.strip():
            yield json.loads(line)


def interval_union(intervals):
    total = 0
    end = float("-inf")
    for start, stop in sorted(intervals):
        total += max(0, stop - max(start, end))
        end = max(end, stop)
    return round(total, 3)


def native_wire_ledger(path, native):
    started = set()
    finished = set()
    responses = {}
    failures = []
    mismatches = []
    missing_usage = []
    for record in (records(path) if path.exists() else []):
        if record["event"] == "start":
            started.add(record["request_id"])
            continue
        finished.add(record["request_id"])
        if record.get("http_status") != 200 or not record.get("completed"):
            failures.append(record["request_id"])
        if not record.get("usage"):
            missing_usage.append(record["request_id"])
            continue
        identity = record.get("response_id")
        if not identity:
            raise ValueError("Wire usage without a response ID")
        previous = responses.setdefault(identity, record)
        if previous["usage"] != record["usage"]:
            raise ValueError("Conflicting wire usage for response " + identity)
        if identity in native:
            for field in ["input_tokens", "output_tokens", "total_tokens"]:
                if record["usage"].get(field) != native[identity]["usage"].get(field):
                    mismatches.append({"response_id": identity, "field": field})
            cached = record["usage"].get("input_tokens_details", {}).get("cached_tokens", 0)
            if cached != native[identity]["usage"].get("cached_input_tokens", 0):
                mismatches.append({"response_id": identity, "field": "cached_input_tokens"})
    evidence = {"expected": path.exists(), "started_requests": len(started), "finished_requests": len(finished), "unique_usage_responses": len(responses), "unfinished_requests": sorted(started - finished), "failed_or_incomplete_requests": failures, "requests_without_usage": missing_usage, "usage_mismatches": mismatches, "native_without_wire": sorted(native.keys() - responses.keys()) if path.exists() else [], "wire_without_native": sorted(responses.keys() - native.keys()), "unique_reported_tokens": sum(record["usage"].get("total_tokens", 0) for record in responses.values())}
    evidence["complete_and_consistent"] = path.exists() and not any(evidence[key] for key in ["unfinished_requests", "failed_or_incomplete_requests", "requests_without_usage", "usage_mismatches", "native_without_wire", "wire_without_native"])
    return responses, evidence


def collect(root):
    roles = {}
    phases = {}
    family = AgentFamily(root / "home").refresh()
    standalone = read_json(root / "state.json") if (root / "state.json").exists() else {}
    if standalone.get("baseline_only"):
        for baseline in standalone.get("baselines", []):
            roles[baseline["thread_id"]] = ("hard", "baseline", baseline["instance_id"])
            for identity in family.members(baseline["thread_id"]) | set(baseline.get("thread_ids", [])):
                if identity != baseline["thread_id"]:
                    roles[identity] = ("hard", "baseline", "native_child/" + identity)
        phases["hard"] = {key: standalone[key] for key in ["baseline_only", "baseline_mode", "baseline_seconds", "baseline_grade", "baselines", "baseline_family"] if key in standalone}
    for phase in ["light", "hard"]:
        directory = root / phase
        graph_state = directory / "graph/state.json"
        if not graph_state.exists():
            continue
        state = read_json(graph_state)
        if (directory / "state.json").exists():
            state.update(read_json(directory / "state.json"))
        elif (directory / "frozen-grade.json").exists():
            state.update(read_json(directory / "frozen-grade.json"))
        roles[state["designer"]] = (phase, "blueprint", "designer")
        roles[state["supervisor"]] = (phase, "blueprint", "supervisor")
        run_path = directory / "run-final.json"
        if not run_path.exists():
            run_path = directory / "graph/nodes/run.json"
        if run_path.exists():
            run = read_json(run_path)
            if "attempts" not in run:
                database = root / "home/workflows/workflow.sqlite"
                with sqlite3.connect("file:" + str(database) + "?mode=ro", uri=True) as connection:
                    row = connection.execute("SELECT data FROM workflow_runs WHERE id=?", (run["id"],)).fetchone()
                if row is None:
                    raise ValueError("Full run evidence is unavailable: " + run["id"])
                run = json.loads(row[0])
            for attempt in run["attempts"]:
                if attempt.get("thread_id"):
                    roles[attempt["thread_id"]] = (phase, "blueprint", attempt["node_id"])
        for baseline in state.get("baselines", []):
            roles[baseline["thread_id"]] = (phase, "baseline", baseline["instance_id"])
            if state.get("baseline_mode") == "ordinary_codex":
                for identity in family.members(baseline["thread_id"]) | set(baseline.get("thread_ids", [])):
                    if identity != baseline["thread_id"]:
                        roles[identity] = (phase, "baseline", "native_child/" + identity)
        phases[phase] = {key: state[key] for key in ["task_count", "gate_count", "design_seconds", "design_turns", "manual_design_resume", "seconds_to_review", "baseline_seconds", "runtime_status", "grade", "properties", "baseline_grade", "baselines", "baseline_mode", "baseline_family"] if key in state}
        if run_path.exists():
            phases[phase]["final_run_status"] = run["status"]

    native = {}
    for path in (root / "home/sessions").rglob("*.jsonl"):
        for record in records(path):
            if record.get("type") != "token_usage_record":
                continue
            payload = record["payload"]
            identity = payload["response_id"]
            if identity in native and native[identity] != payload:
                raise ValueError("Conflicting usage for response " + identity)
            native[identity] = payload

    wire, wire_evidence = native_wire_ledger(root / "native-requests.jsonl", native)

    bridge = {}
    bridge_path = root / "bridge-requests.jsonl"
    for record in (records(bridge_path) if bridge_path.exists() else []):
        identity = record["response_id"]
        if identity in bridge and bridge[identity] != record:
            raise ValueError("Conflicting adapter usage for response " + identity)
        bridge[identity] = record

    groups = defaultdict(lambda: {"requests": 0, **{field: 0 for field in TOKEN_FIELDS}, "request_seconds": 0, "intervals": [], "models": set()})
    for phase, mode, role in roles.values():
        groups[f"{phase}/{mode}"]
        groups[f"{phase}/{mode}/{role}"]
    mismatches = []
    for identity, payload in native.items():
        phase, mode, role = roles.get(payload["thread_id"], ("unknown", "unknown", payload["thread_id"]))
        for key in [f"{phase}/{mode}", f"{phase}/{mode}/{role}"]:
            group = groups[key]
            group["requests"] += 1
            for field in TOKEN_FIELDS:
                group[field] += payload["usage"].get(field, 0)
            if identity in bridge or identity in wire:
                request = bridge.get(identity, wire.get(identity))
                group["request_seconds"] += request["seconds"]
                group["intervals"].append((request["started_monotonic"], request["ended_monotonic"]))
                group["models"].add(request.get("upstream_model", request.get("model")))
        if identity in bridge:
            reported = bridge[identity]["usage"]
            for field in ["input_tokens", "output_tokens", "total_tokens"]:
                if reported.get(field) != payload["usage"].get(field):
                    mismatches.append({"response_id": identity, "field": field})

    for group in groups.values():
        intervals = group.pop("intervals")
        group["request_seconds"] = round(group["request_seconds"], 3) if intervals else None
        group["request_active_seconds"] = interval_union(intervals) if intervals else None
        group["models"] = sorted(group["models"], key=str)
        group["uncached_input_tokens"] = group["input_tokens"] - group["cached_input_tokens"]
        if group["total_tokens"] != group["input_tokens"] + group["output_tokens"]:
            raise ValueError("Total token accounting is inconsistent")

    scores = {}
    if "hard" in phases and "grade" in phases["hard"] and "baseline_grade" in phases["hard"]:
        phase = phases["hard"]
        passed = sum(row["resolved"] for row in phase["grade"])
        baseline_passed = sum(row["resolved"] for row in phase["baseline_grade"])
        graph_tokens = groups["hard/blueprint"]["total_tokens"]
        baseline_tokens = groups["hard/baseline"]["total_tokens"]
        comparison_ready = phase.get("runtime_status") in ["waiting_approval", "completed"] or phase.get("final_run_status") == "completed"
        comparable = comparison_ready and graph_tokens > 0 and baseline_tokens > 0 and not phase.get("manual_design_resume") and not any(record["usage"].get("total_tokens", 0) == 0 for record in native.values()) and not any(record["usage"].get("total_tokens", 0) == 0 or record.get("completion_error") for record in bridge.values())
        comparable = comparable and (not wire_evidence["expected"] or wire_evidence["complete_and_consistent"])
        scores["hard"] = {
            "blueprint_quality": 100 * passed / len(phase["grade"]),
            "baseline_quality": 100 * baseline_passed / len(phase["baseline_grade"]),
            "eligible_for_controlled_efficiency_comparison": comparable,
            "time_efficiency_baseline_100": 100 * passed * phase["baseline_seconds"] / (baseline_passed * phase["seconds_to_review"]) if baseline_passed and comparable else None,
            "token_efficiency_baseline_100": 100 * passed * baseline_tokens / (baseline_passed * graph_tokens) if baseline_passed and comparable else None,
            "wall_speedup": phase["baseline_seconds"] / phase["seconds_to_review"] if comparable and passed == len(phase["grade"]) and baseline_passed == len(phase["baseline_grade"]) else None,
            "observed_duration_ratio": phase["baseline_seconds"] / phase["seconds_to_review"],
        }
    return {
        "root": str(root), "phases": phases, "groups": dict(groups), "scores": scores,
        "accounting": {
            "native_responses": len(native), "adapter_responses": len(bridge),
            "native_wire": wire_evidence,
            "adapter_expected": bridge_path.exists(),
            "native_without_adapter": sorted(native.keys() - bridge.keys()),
            "adapter_without_native": sorted(bridge.keys() - native.keys()),
            "usage_mismatches": mismatches,
            "zero_usage_responses": sorted(identity for identity, record in bridge.items() if record["usage"].get("total_tokens", 0) == 0),
            "explicit_adapter_failures": sorted(identity for identity, record in bridge.items() if record.get("completion_error")),
            "unmatched_adapter_usage": {field: sum(record["usage"].get(field, 0) for identity, record in bridge.items() if identity not in native) for field in ["input_tokens", "output_tokens", "total_tokens"]},
            "note": "Cached input and reasoning output are subsets, not extra tokens. Adapter-only usage is reported separately; provider billing may include unfinished calls without usage.",
        },
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("root", type=Path)
    arguments = parser.parse_args()
    result = collect(arguments.root.resolve())
    (arguments.root / "metrics.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"groups": result["groups"], "scores": result["scores"], "accounting": result["accounting"]}, ensure_ascii=False, indent=2))
