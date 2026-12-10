import argparse
import ast
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import time
import xml.etree.ElementTree as etree

from benchmark_blueprint_humaneval import save
from benchmark_swe_support import candidate_patch, copy_source


CORPUS = Path.home() / ".cache/codex2-benchmarks/long-horizon"
PYTHON = "/usr/bin/python3.11"


def case(label):
    row = json.loads((CORPUS / "selected-private.json").read_text())[label]
    return {
        "label": label, "row": row, "original": CORPUS / (label + "-original"),
        "dependencies": Path.home() / (".cache/codex2-benchmarks/deps/feature311" if label == "feature" else ".cache/codex2-benchmarks/deps/pro311"),
        "package": "sphinx" if label == "feature" else "openlibrary",
        "budget": 3000000 if label == "feature" else 2000000,
    }


def apply_diff(directory, patch, reverse=False):
    command = ["git", "apply", "--whitespace=nowarn"]
    if reverse:
        command.append("--reverse")
    completed = subprocess.run(command + ["-"], cwd=directory, input=patch, text=True, capture_output=True, timeout=30)
    if completed.returncode:
        raise RuntimeError("Patch application failed: " + completed.stderr[:2000])


def implementation_mask(task):
    excluded = set(task["row"]["FAIL_TO_PASS"])
    chunks = re.split(r"(?=^diff --git )", task["row"]["patch"], flags=re.MULTILINE)
    return "".join(chunk for chunk in chunks if chunk and re.match(r"diff --git a/(.+?) b/", chunk).group(1) not in excluded)


def initial_source(task, destination, public=True):
    copy_source(task["original"], destination)
    row = task["row"]
    if task["label"] == "feature":
        apply_diff(destination, implementation_mask(task))
        for filename in row["FAIL_TO_PASS"]:
            (destination / filename).unlink()
    (destination / ".bench-tmp").mkdir()
    if public:
        statement = row["problem_statement"]
        if task["label"] == "pro":
            statement += "\n\n# Requirements\n" + row["requirements"] + "\n\n# Interfaces\n" + row["interface"]
        statement += (
            "\n\n# Local execution environment\n"
            "The task's /testbed or /app means this working directory. Python is Python 3.11; the full interpreter is /usr/bin/python3.11. "
            "Dependencies are installed. Run `python -B -m pytest -q <existing test paths>` from the project root. "
            "The original benchmark's held-out tests and reference source are unavailable. Work only in this checkout; "
            "do not fetch upstream code, inspect another installed copy of this project, other contenders or benchmark caches, or call external model APIs. "
            + ("Native same-model subagents are allowed in the ordinary Codex arm; their usage counts toward the shared budget. " if task.get("normal_codex") else "Do not call other models. ") +
            "Do not change test infrastructure, existing fixtures, pytest/build configuration or vendor dependencies. "
            "Add focused regression tests when useful; stop after your contract and relevant checks are addressed. "
            "Reports must state actual commands, failures and remaining limitations. Do not claim you ran hidden tests.\n"
        )
        (destination / "BENCHMARK_TASK.md").write_text(statement)
        layout = []
        for entry in sorted(destination.iterdir()):
            if entry.name.startswith("."):
                continue
            if entry.is_dir():
                children = ", ".join(child.name for child in sorted(entry.iterdir())[:24])
                layout.append(entry.name + "/: " + children)
            else:
                layout.append(entry.name)
        (destination / "PROJECT_LAYOUT.md").write_text("# Public project layout\n\n" + "\n".join(layout) + "\n")


def environment(task, directory):
    scratch = directory / ".bench-tmp"
    scratch.mkdir(exist_ok=True)
    return {
        **os.environ, "PYTHONPATH": ".:vendor/infogami:" + str(task["dependencies"]),
        "PYTHONDONTWRITEBYTECODE": "1", "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1",
        "PYTHONHASHSEED": "20261201", "TMPDIR": str(scratch),
        "NO_PROXY": "localhost,127.0.0.1,::1",
    }


def restore_verifier(task, directory):
    original = task["original"]
    test_directories = [path for path in original.rglob("tests") if path.is_dir() and "tests" not in path.relative_to(original).parts[:-1]]
    for source in test_directories:
        target = directory / source.relative_to(original)
        if target.is_symlink() or target.is_file():
            target.unlink()
        elif target.exists():
            shutil.rmtree(target)
        copy_source(source, target)
    for source in original.rglob("conftest.py"):
        relative = source.relative_to(original)
        if "tests" not in relative.parts:
            (directory / relative).write_bytes(source.read_bytes())
    if task["label"] == "pro":
        apply_diff(directory, task["row"]["test_patch"])


def parse_junit(path):
    if not path.exists():
        return {}
    result = {}
    for node in etree.parse(path).iter("testcase"):
        filename = node.get("file", "").replace("\\", "/")
        if not filename:
            continue
        stem = Path(filename).stem
        components = node.get("classname", "").split(".")
        suffix = []
        if stem in components:
            position = len(components) - 1 - components[::-1].index(stem)
            suffix = components[position + 1:]
        identity = "::".join([filename, *suffix, node.get("name", "")])
        status = "passed"
        if node.find("error") is not None or node.find("failure") is not None:
            status = "failed"
        elif node.find("skipped") is not None:
            status = "skipped"
        if result.get(identity) == "failed":
            continue
        result[identity] = status
    return result


def run_test_files(task, directory, output, files):
    output.mkdir(parents=True, exist_ok=True)
    batches = [[filename] for filename in files] if task["label"] == "feature" else [files]
    reports = []
    observed = {}
    for index, batch in enumerate(batches):
        junit = output / (str(index) + ".xml")
        command = [PYTHON, "-B", "-m", "pytest", "-p", "pytest_timeout", "-v", "--tb=short", "--color=no", "-o", "junit_family=xunit1", "--timeout=30", "--junitxml=" + str(junit), *batch]
        started = time.monotonic()
        with (output / (str(index) + ".log")).open("w") as log:
            process = subprocess.Popen(command, cwd=directory, env=environment(task, directory), stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
            timed_out = False
            try:
                process.wait(timeout=600)
            except subprocess.TimeoutExpired:
                timed_out = True
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()
        parsed = parse_junit(junit)
        observed.update(parsed)
        reports.append({"files": batch, "command": command, "exit_code": process.returncode, "timed_out": timed_out, "seconds": time.monotonic() - started, "collected": len(parsed), "log": str(output / (str(index) + ".log"))})
    return {"reports": reports, "observed": observed}


def test_files(task):
    row = task["row"]
    if task["label"] == "feature":
        return row["FAIL_TO_PASS"] + row["PASS_TO_PASS"]
    return json.loads(row["selected_test_files_to_run"])


def required_tests(task, reference):
    if task["label"] == "pro":
        return {"f2p": json.loads(task["row"]["fail_to_pass"]), "p2p": json.loads(task["row"]["pass_to_pass"])}
    return {
        group: [identity for identity, status in reference["observed"].items() if status == "passed" and identity.split("::", 1)[0] in task["row"][field]]
        for group, field in [("f2p", "FAIL_TO_PASS"), ("p2p", "PASS_TO_PASS")]
    }


def declared_interfaces(statement):
    interfaces = []
    for filename, snippet in re.findall(r"Path:\s*`/testbed/([^`]+)`\s*```python\s*\n(.*?)```", statement, flags=re.DOTALL):
        tree = ast.parse(snippet)
        for node in tree.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                interfaces.append((filename, node.name))
            elif isinstance(node, ast.ClassDef):
                interfaces.extend((filename, node.name + "." + method.name) for method in node.body if isinstance(method, (ast.FunctionDef, ast.AsyncFunctionDef)))
    return list(dict.fromkeys(interfaces))


def definitions(tree, prefix=""):
    result = {}
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            result[prefix + node.name] = node
        if isinstance(node, ast.ClassDef):
            result.update(definitions(node, prefix + node.name + "."))
    return result


def restore_declared_interfaces(task, directory):
    interfaces = declared_interfaces(task["row"]["problem_statement"])
    if not interfaces:
        raise RuntimeError("Feature contract does not expose parseable public interfaces")
    for filename, identity in interfaces:
        reference = (task["original"] / filename).read_text()
        node = definitions(ast.parse(reference))[identity]
        start = min([node.lineno] + [decorator.lineno for decorator in node.decorator_list]) - 1
        implementation = "".join(reference.splitlines(keepends=True)[start:node.end_lineno]) + "\n"
        destination = directory / filename
        source = destination.read_text()
        current = definitions(ast.parse(source))
        if identity in current:
            raise RuntimeError("Declared interface was not removed: " + identity)
        lines = source.splitlines(keepends=True)
        if "." in identity:
            parent = current[identity.rsplit(".", 1)[0]]
            first = parent.body[0]
            position = first.end_lineno if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant) and isinstance(first.value.value, str) else first.lineno - 1
            lines.insert(position, implementation)
        else:
            lines.append("\n" + implementation)
        destination.write_text("".join(lines))
        ast.parse(destination.read_text())
    return interfaces


def assess(task, result, expected):
    statuses = result["observed"]
    groups = {group: {identity: statuses.get(identity) == "passed" for identity in identities} for group, identities in expected.items()}
    all_required = expected["f2p"] + expected["p2p"]
    file_gate = task["label"] != "feature" or all(report["exit_code"] == 0 for report in result["reports"])
    return {
        **result, **groups,
        "missing": [identity for identity in all_required if identity not in statuses],
        "resolved": bool(expected["f2p"]) and all(all(group.values()) for group in groups.values()) and file_gate and not any(report["timed_out"] for report in result["reports"]),
        "f2p_percent": 100 * sum(groups["f2p"].values()) / len(groups["f2p"]) if groups["f2p"] else 0,
    }


def preflight(label, root):
    task = case(label)
    root.mkdir(parents=True, exist_ok=True)
    base = root / "base"
    gold = root / "gold"
    initial_source(task, base, public=False)
    initial_source(task, gold, public=False)
    if label == "feature":
        apply_diff(gold, implementation_mask(task), reverse=True)
    else:
        apply_diff(gold, task["row"]["patch"])
    for directory in [base, gold]:
        restore_verifier(task, directory)
    reference = run_test_files(task, gold, root / "gold-tests", test_files(task))
    expected = required_tests(task, reference)
    reference = assess(task, reference, expected)
    original = assess(task, run_test_files(task, base, root / "base-tests", test_files(task)), expected)
    eligible = reference["resolved"] and not original["resolved"] and bool(expected["p2p"]) and all(original["p2p"].values())
    result = {"label": label, "instance_id": task["row"]["instance_id"], "base_commit": task["row"]["base_commit"], "eligible": eligible, "expected": expected, "base": original, "reference": reference}
    if label == "feature":
        contract = root / "declared-contract"
        initial_source(task, contract, public=False)
        restored = restore_declared_interfaces(task, contract)
        restore_verifier(task, contract)
        controlled = assess(task, run_test_files(task, contract, root / "declared-contract-tests", test_files(task)), expected)
        result["declared_contract_reference"] = {"interfaces": restored, **controlled}
        result["eligible"] = eligible and controlled["resolved"]
    save(root / "calibration.json", result)
    print(json.dumps({"label": label, "eligible": result["eligible"], "gold_resolved": reference["resolved"], "base_f2p_passed": sum(original["f2p"].values()), "f2p_total": len(expected["f2p"]), "base_p2p_passed": sum(original["p2p"].values()), "p2p_total": len(expected["p2p"]), "gold_missing": reference["missing"][:4]}, ensure_ascii=False), flush=True)
    return result


def grade(label, initial, candidate, output, calibration):
    task = case(label)
    patch, changed = candidate_patch(initial, candidate)
    output.mkdir(parents=True, exist_ok=True)
    (output / "candidate.patch").write_text(patch)
    protected = [name for name in changed if name.endswith("conftest.py") or name.startswith("vendor/") or Path(name).name in ["pyproject.toml", "pytest.ini", "tox.ini", "setup.cfg", "requirements.txt", "PROJECT_LAYOUT.md"]]
    if protected:
        result = {"resolved": False, "error": "Protected test/dependency/benchmark metadata changed", "protected": protected}
    else:
        target = output / "source"
        copy_source(initial, target)
        if patch:
            apply_diff(target, patch)
        restore_verifier(task, target)
        result = assess(task, run_test_files(task, target, output / "tests", test_files(task)), calibration["expected"])
    result.update({"instance_id": task["row"]["instance_id"], "changed_files": changed, "patch_sha256": hashlib.sha256(patch.encode()).hexdigest()})
    save(output / "result.json", result)
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("label", choices=["feature", "pro"])
    parser.add_argument("root", type=Path)
    arguments = parser.parse_args()
    calibration = preflight(arguments.label, arguments.root.resolve())
    raise SystemExit(0 if calibration["eligible"] else 1)
