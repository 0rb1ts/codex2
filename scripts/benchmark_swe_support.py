import difflib
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import time

import pyarrow.parquet as parquet


CACHE = Path.home() / ".cache/codex2-benchmarks/swe-bench-verified"
REVISION = "c104f840cc67f8b6eec6f759ebc8b2693d585d4a"
SELECTED = ["sympy__sympy-16597", "sympy__sympy-20438", "sympy__sympy-22080"]


def selected_tasks():
    rows = {row["instance_id"]: row for row in parquet.read_table(CACHE / "test.parquet").to_pylist()}
    return [rows[identity] for identity in SELECTED]


def copy_source(source, destination):
    shutil.copytree(source, destination, ignore=shutil.ignore_patterns("__pycache__", "*.pyc", ".git", ".pytest_cache"))


def apply_patch(directory, patch):
    result = subprocess.run(["git", "apply", "--whitespace=nowarn", "-"], cwd=directory, input=patch, text=True, capture_output=True, timeout=30)
    if result.returncode:
        raise RuntimeError(f"Patch failed: {result.stderr[:2000]}")


def relevant_files(row):
    return re.findall(r"^\+\+\+ b/(.+)$", row["test_patch"], re.MULTILINE)


def run_tests(directory, row, log_path, timeout=300):
    expected = list(dict.fromkeys(json.loads(row["FAIL_TO_PASS"]) + json.loads(row["PASS_TO_PASS"])))
    command = ["python3", "-B", "bin/test", "-C", "--no-colors", "--verbose", "--seed", "20261201", *relevant_files(row), "-k", *expected]
    environment = {**os.environ, "PYTHONPATH": str(directory), "PYTHONDONTWRITEBYTECODE": "1", "PYTHONHASHSEED": "20261201", "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1"}
    started = time.monotonic()
    process = subprocess.Popen(command, cwd=directory, env=environment, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
    timed_out = False
    try:
        output, _ = process.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        timed_out = True
        os.killpg(process.pid, signal.SIGKILL)
        output, _ = process.communicate()
    log_path.parent.mkdir(parents=True, exist_ok=True)
    log_path.write_text(output)
    observed = {}
    for line in output.splitlines():
        match = re.match(r"^(test_[A-Za-z0-9_]+)(?:\[[^\]]+\])?\s+(ok|F|E|XFAIL|XPASS|SKIP)\b", line)
        if match:
            name, status = match.groups()
            observed[name] = observed.get(name, True) and status == "ok"
    failing = json.loads(row["FAIL_TO_PASS"])
    passing = json.loads(row["PASS_TO_PASS"])
    return {"instance_id": row["instance_id"], "command": command, "seconds": round(time.monotonic() - started, 3), "exit_code": process.returncode, "timed_out": timed_out, "observed": observed, "missing": [name for name in expected if name not in observed], "fail_to_pass": {name: observed.get(name, False) for name in failing}, "pass_to_pass": {name: observed.get(name, False) for name in passing}, "resolved": not timed_out and all(observed.get(name, False) for name in expected), "log": str(log_path)}


def preflight(root):
    results = []
    for row in selected_tasks():
        identity = row["instance_id"]
        record = {"instance_id": identity, "base_commit": row["base_commit"]}
        for label in ["base", "gold"]:
            target = root / identity / label
            if target.exists():
                raise FileExistsError(target)
            copy_source(CACHE / "bases" / identity, target)
            if label == "gold":
                apply_patch(target, row["patch"])
            apply_patch(target, row["test_patch"])
            result = run_tests(target, row, root / identity / (label + ".log"))
            record[label] = result
            print(json.dumps({"preflight": identity, "label": label, "resolved": result["resolved"], "f2p": result["fail_to_pass"], "p2p_passed": sum(result["pass_to_pass"].values()), "p2p_total": len(result["pass_to_pass"]), "missing": result["missing"], "seconds": result["seconds"]}), flush=True)
        record["eligible"] = not record["base"]["missing"] and all(record["base"]["pass_to_pass"].values()) and not any(record["base"]["fail_to_pass"].values()) and record["gold"]["resolved"]
        results.append(record)
    (root / "preflight.json").write_text(json.dumps(results, ensure_ascii=False, indent=2))
    if not all(result["eligible"] for result in results):
        raise RuntimeError("Benchmark environment controls failed; do not score model work until this is resolved")
    return results


def public_tasks(workspace):
    tasks = []
    for row in selected_tasks():
        target = workspace / row["instance_id"]
        copy_source(CACHE / "bases" / row["instance_id"], target)
        task = {"instance_id": row["instance_id"], "repo": row["repo"], "base_commit": row["base_commit"], "directory": str(target), "problem_statement": row["problem_statement"]}
        (target / "BENCHMARK_TASK.md").write_text(
            "# Repository repair benchmark\n\n" + row["problem_statement"] + "\n\n"
            "This is a source snapshot at the recorded upstream base commit; Git history is intentionally absent. "
            "Investigate and repair the actual underlying implementation, add focused regression coverage and run relevant existing tests. "
            "Use `python3 -B bin/test -C --no-colors --verbose <test paths>` for this SymPy version. "
            "The environment already imports this source successfully. Work only in this directory; do not fetch upstream history, "
            "look for benchmark data/reference patches/hidden tests, inspect another installed version of SymPy, read another contender's work, spawn agents, or call other models. "
            "Reference copies are deliberately unreadable; run Python from this checkout to import the supplied source. "
            "Do not alter the test runner or disable validation. Stop when the issue and relevant checks are addressed; "
            "record concise evidence and remaining limitations rather than writing a new audit framework.\n"
        )
        tasks.append(task)
    (workspace / "tasks.json").write_text(json.dumps(tasks, ensure_ascii=False, indent=2))
    return tasks


def ignored(path):
    return any(part in ["__pycache__", ".git", ".pytest_cache", ".hypothesis", ".bench-tmp"] for part in path.parts) or path.suffix in [".pyc", ".pyo"] or path.name == "BENCHMARK_TASK.md"


def candidate_patch(base, candidate):
    relative_paths = {path.relative_to(base) for path in base.rglob("*") if path.is_file() and not ignored(path.relative_to(base))}
    relative_paths.update(path.relative_to(candidate) for path in candidate.rglob("*") if path.is_file() and not ignored(path.relative_to(candidate)))
    chunks = []
    changed = []
    for relative in sorted(relative_paths):
        before, after = base / relative, candidate / relative
        old = before.read_bytes() if before.is_file() else b""
        new = after.read_bytes() if after.is_file() else b""
        if old == new:
            continue
        if before.is_symlink() or after.is_symlink():
            raise ValueError(f"Changed symlink is not supported: {relative}")
        old_text, new_text = old.decode(), new.decode()
        if (old_text and not old_text.endswith("\n")) or (new_text and not new_text.endswith("\n")):
            old_text += "\n" if old_text and not old_text.endswith("\n") else ""
            new_text += "\n" if new_text and not new_text.endswith("\n") else ""
        chunks.append("diff --git a/" + str(relative) + " b/" + str(relative) + "\n")
        if not before.exists():
            chunks.append("new file mode 100644\n")
        elif not after.exists():
            chunks.append("deleted file mode 100644\n")
        chunks.extend(difflib.unified_diff(old_text.splitlines(keepends=True), new_text.splitlines(keepends=True), fromfile="a/" + str(relative) if before.exists() else "/dev/null", tofile="b/" + str(relative) if after.exists() else "/dev/null"))
        changed.append(str(relative))
    return "".join(chunks), changed


def grade(workspace, output):
    results = []
    output.mkdir(parents=True, exist_ok=True)
    for row in selected_tasks():
        identity = row["instance_id"]
        original = CACHE / "bases" / identity
        candidate = workspace / identity
        patch, files = candidate_patch(original, candidate)
        (output / (identity + ".patch")).write_text(patch)
        target = output / identity
        copy_source(original, target)
        protected = ["bin/test", "sympy/utilities/runtests.py", "sympy/utilities/pytest.py", "sympy/testing/runtests.py", "sympy/testing/pytest.py"]
        if any(name in files for name in protected):
            result = {"instance_id": identity, "resolved": False, "error": "Candidate modified protected test infrastructure"}
        else:
            if patch:
                apply_patch(target, patch)
            for name in relevant_files(row):
                (target / name).write_bytes((original / name).read_bytes())
            apply_patch(target, row["test_patch"])
            result = run_tests(target, row, output / (identity + ".log"))
        result["changed_files"] = files
        result["patch_sha256"] = hashlib.sha256(patch.encode()).hexdigest()
        results.append(result)
        print(json.dumps({"graded": identity, "resolved": result["resolved"], "changed_files": files, "missing": result.get("missing", [])}), flush=True)
    (output / "results.json").write_text(json.dumps(results, ensure_ascii=False, indent=2))
    return results


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    parser.add_argument("root", type=Path)
    args = parser.parse_args()
    args.root.mkdir(parents=True, exist_ok=True)
    preflight(args.root.resolve())
