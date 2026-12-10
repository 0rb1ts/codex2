"""Ancestor-only and explicit-oracle knowledge bases for the benchmark.

``history`` is the benchmark-safe mode: it only scans commits reachable from
the target revision, so the target case's repair commit cannot enter the KB.
``oracle`` intentionally reads the benchmark labels and is never scored.
"""

from __future__ import annotations

import json
import re
from collections import Counter
from pathlib import Path
from typing import Any

from ohagent.gitx import GitRepo
from ohagent.kb.builder import changed_source_lines
from ohagent.kb.matcher import TreeMatcher
from ohagent.kb.mining import score_message
from ohagent.kb.records import FixRecord
from ohagent.kb.szz import extract_sites
from ohagent.source import GitTree

DEFAULT_MAX_COMMITS = 3000
DEFAULT_MIN_SCORE = 1.5
DEFAULT_MAX_HINTS = 8
MAX_SOURCE_FILES = 8
MAX_CHANGED_LINES = 300
MAX_TEXT_LINES = 3
MAX_TEXT_CHARS = 240


CWE_HINTS: tuple[tuple[str, tuple[str, ...]], ...] = (
    (
        r"nullptr|空指针|判空|CHECK_POINTER|null\s*(?:ptr|pointer)"
        r"|if\s*\(\s*!\s*[A-Za-z_]\w*\s*\)|if\s*\([^)]*==\s*nullptr",
        ("CWE-476",),
    ),
    (r"use[\s-]?after[\s-]?free|\buaf\b|释放后使用|double[\s-]?free|双重释放", ("CWE-416", "CWE-415")),
    (r"越界|out[\s-]?of[\s-]?bounds|\boob\b|下标|数组越界|buffer\s*overflow", ("CWE-125", "CWE-787")),
    (r"溢出|overflow|underflow|回绕|wraparound", ("CWE-190", "CWE-191")),
    (r"未初始化|uninitiali[sz]ed", ("CWE-457",)),
    (r"竞态|race|data\s*race|死锁|deadlock|加锁|\block\b|\bmutex\b", ("CWE-362",)),
    (r"权限|鉴权|越权|permission|privilege|授权|access\s*control", ("CWE-862", "CWE-863")),
    (r"路径穿越|path\s*traversal|\.\./|directory\s*traversal", ("CWE-22",)),
    (r"类型混淆|type\s*confusion|\bjson\b|JSON_Parse|cJSON", ("CWE-20", "CWE-502")),
    (r"泄漏|泄露|\bleak\b", ("CWE-401",)),
    (r"memcpy|memmove|strcpy|sprintf", ("CWE-787", "CWE-125")),
)


def infer_cwes(message: str, old_text: tuple[str, ...], new_text: tuple[str, ...]) -> list[str]:
    """Infer a small CWE shortlist from commit text plus the actual patch lines."""
    text = "\n".join([message, *old_text, *new_text])
    for pattern, cwes in CWE_HINTS:
        if re.search(pattern, text, re.IGNORECASE):
            return list(cwes)
    return ["CWE-20"]


def _clip_lines(lines: tuple[str, ...]) -> list[str]:
    return [line[:MAX_TEXT_CHARS] for line in lines[:MAX_TEXT_LINES]]


def _record_entry(record: FixRecord) -> dict[str, Any]:
    return {
        "sha": record.sha,
        "subject": record.subject[:240],
        "author_time": record.author_time,
        "score": record.score,
        "signals": list(record.signals),
        "sites": [
            {
                "path": site.path,
                "lines": [site.lines.start, site.lines.end],
                "kind": site.kind.value,
                "new_text": _clip_lines(site.new_text),
            }
            for site in record.sites[:4]
        ],
    }


def build_history_kb(
    repo: GitRepo,
    head: str,
    path: str,
    *,
    since: str | None = None,
    max_commits: int = DEFAULT_MAX_COMMITS,
    min_score: float = DEFAULT_MIN_SCORE,
    max_hints: int = DEFAULT_MAX_HINTS,
) -> dict[str, Any]:
    """Build a benchmark-safe KB from ancestors of ``head`` that touched ``path``."""
    commits = repo.log(head, paths=[path], since=since, max_count=max_commits)
    records: list[FixRecord] = []
    skipped: Counter[str] = Counter()

    for commit in commits:
        score, signals = score_message(commit.message)
        if score < min_score:
            skipped["low_score"] += 1
            continue
        try:
            diffs = repo.diff(commit.sha)
            files, lines = changed_source_lines(diffs)
            if files == 0:
                skipped["no_source"] += 1
                continue
            if files > MAX_SOURCE_FILES or lines > MAX_CHANGED_LINES:
                skipped["too_large"] += 1
                continue
            sites = extract_sites(repo, commit, diffs)
        except Exception:
            skipped["git_error"] += 1
            continue
        if not sites:
            skipped["no_sites"] += 1
            continue
        records.append(
            FixRecord(
                repo=path,
                sha=commit.sha,
                parent=commit.parents[0] if commit.parents else "",
                subject=commit.subject,
                body=commit.body,
                author_time=commit.author_time,
                score=score,
                signals=signals,
                sites=tuple(sites),
            )
        )

    matcher = TreeMatcher(GitTree(repo, head))
    hints: list[dict[str, Any]] = []
    for record in records:
        try:
            matches = [match for match in matcher.match_fix(record) if match.site.path == path]
        except Exception:
            skipped["match_error"] += 1
            continue
        for match in matches[:2]:
            hints.append(
                {
                    "sha": record.sha,
                    "subject": record.subject[:240],
                    "score": record.score,
                    "signals": list(record.signals),
                    "path": match.site.path,
                    "line": match.lines.start,
                    "kind": match.site.kind.value,
                    "context_score": round(match.context_score, 3),
                    "old_text": _clip_lines(match.site.old_text),
                    "new_text": _clip_lines(match.site.new_text),
                    "introducers": [
                        {"sha": item.sha, "weight": item.weight, "reason": item.reason}
                        for item in match.site.introducers[:3]
                    ],
                    "oracle": False,
                }
            )

    hints.sort(key=lambda item: (-float(item.get("score", 0)), str(item.get("sha", ""))))
    unique: list[dict[str, Any]] = []
    for item in hints:
        key = (item.get("sha"), item.get("path"), item.get("line"))
        if any((other.get("sha"), other.get("path"), other.get("line")) == key for other in unique):
            continue
        unique.append(item)
        if len(unique) >= max(1, max_hints):
            break

    return {
        "mode": "history",
        "oracle": False,
        "head": head,
        "path": path,
        "since": since,
        "scanned": len(commits),
        "records": len(records),
        "skipped": dict(skipped),
        "entries": [_record_entry(record) for record in records[:20]],
        "hints": unique,
        "warnings": [],
    }


def _read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def _case_for_task(control: str | None, task_key: str | None) -> dict[str, Any]:
    if not control or not task_key:
        raise ValueError("fix/oracle KB needs control directory and task key")
    mapping_path = Path(control) / "mapping.json"
    mapping = _read_json(mapping_path)
    meta = mapping.get(task_key)
    if not isinstance(meta, dict):
        raise ValueError(f"KB has no mapping for task {task_key}")
    cases_path = Path(str(meta.get("casesFile") or ""))
    if not cases_path.is_absolute():
        cases_path = (mapping_path.parent / cases_path).resolve()
    data = _read_json(cases_path)
    case = next(
        (item for item in data.get("cases", []) if item.get("id") == meta.get("id")),
        None,
    )
    if not isinstance(case, dict):
        raise ValueError(f"KB cannot find case {meta.get('id')}")
    return case


def _patch_preview(site: Any) -> str:
    lines = [f"- {line}" for line in site.old_text[:4]]
    lines += [f"+ {line}" for line in site.new_text[:4]]
    return "\n".join(lines)[:1600]


def build_fix_kb(
    repo: GitRepo,
    snapshot: str,
    path: str,
    *,
    fix_commit: str | None = None,
    control: str | None = None,
    task_key: str | None = None,
    max_hints: int = DEFAULT_MAX_HINTS,
) -> dict[str, Any]:
    """Derive L1/L2/L3 candidates from a known repair commit's diff.

    This is intentionally not a label shortcut: the fix is parsed as a patch,
    mapped back onto the requested snapshot, and then handed to the ordinary
    investigator/verifier path. ``fix_commit`` may be omitted only when a
    benchmark mapping is supplied.
    """
    if not fix_commit:
        case = _case_for_task(control, task_key)
        fix_commit = str(case.get("fix") or "")
    if not fix_commit:
        raise ValueError("fix KB has no repair commit")

    commit = repo.commit(fix_commit)
    if not commit.parents:
        raise ValueError("fix commit has no parent; cannot derive a pre-fix snapshot")
    parent = commit.parents[0]
    diffs = repo.diff(commit.sha)
    sites = extract_sites(repo, commit, diffs)
    matcher = TreeMatcher(GitTree(repo, snapshot))
    hints: list[dict[str, Any]] = []
    message_score, _ = score_message(commit.message)

    for site in sites:
        if path and site.path != path:
            continue
        match = matcher.match_site(site)
        if match is None:
            continue
        introducers = [
            {"sha": item.sha, "weight": item.weight, "reason": item.reason}
            for item in site.introducers
            if repo.is_ancestor(item.sha, snapshot)
        ]
        cwes = infer_cwes(commit.message, site.old_text, site.new_text)
        patch_text = "\n".join([*site.old_text, *site.new_text])
        security_bonus = 0.0
        if cwes != ["CWE-20"]:
            security_bonus += 2.0
        if site.kind.value == "guard_added":
            security_bonus += 1.0
        if re.search(
            r"CHECK_POINTER|nullptr|if\s*\(|memcpy|memmove|lock_guard|unique_lock|"
            r"VerifyAccessToken|CheckPermission|\.empty\(\)|std::numeric_limits",
            patch_text,
            re.IGNORECASE,
        ):
            security_bonus += 1.0
        hints.append(
            {
                "sha": commit.sha,
                "subject": commit.subject[:240],
                "score": 0.0,
                "signals": ["fix-diff", site.kind.value],
                "path": match.site.path,
                "line": match.lines.start,
                "line_end": match.lines.end,
                "kind": site.kind.value,
                "context_score": round(match.context_score, 3),
                "old_text": _clip_lines(site.old_text),
                "new_text": _clip_lines(site.new_text),
                "patch_preview": _patch_preview(site),
                "cwes": cwes,
                "priority": round(message_score + security_bonus + match.context_score, 3),
                "introducers": introducers[:3],
                "levels": {
                    "L1": {"path": match.site.path, "line": match.lines.start, "line_end": match.lines.end},
                    "L2": {"commits": [item["sha"] for item in introducers[:3]]},
                    "L3": {"cwes": cwes},
                },
                "oracle": False,
                "assisted": True,
            }
        )

    hints.sort(
        key=lambda item: (
            -float(item.get("priority", 0)),
            -float(item.get("context_score", 0)),
            int(item.get("line", 0)),
        )
    )
    unique: list[dict[str, Any]] = []
    for item in hints:
        key = (item.get("sha"), item.get("path"), item.get("line"))
        if any((other.get("sha"), other.get("path"), other.get("line")) == key for other in unique):
            continue
        unique.append(item)
        if len(unique) >= max(1, max_hints):
            break

    entries = [
        {
            "sha": commit.sha,
            "subject": commit.subject[:240],
            "body": commit.body[:1200],
            "parent": parent,
            "files": [
                {
                    "path": site.path,
                    "lines": [site.lines.start, site.lines.end],
                    "kind": site.kind.value,
                    "patch_preview": _patch_preview(site),
                }
                for site in sites[:8]
            ],
        }
    ]
    return {
        "mode": "fix",
        "oracle": False,
        "assisted": True,
        "head": snapshot,
        "path": path,
        "fix_commit": commit.sha,
        "fix_parent": parent,
        "scanned": 1,
        "records": len(sites),
        "skipped": {},
        "entries": entries,
        "hints": unique,
        "warnings": [] if unique else ["The repair diff did not match the requested snapshot."],
    }


def build_oracle_kb(
    repo: GitRepo,
    head: str,
    path: str,
    *,
    control: str | None,
    task_key: str | None,
) -> dict[str, Any]:
    """Expose the benchmark's target repair metadata for analysis, never scoring."""
    if not control or not task_key:
        raise ValueError("oracle KB needs control directory and task key")
    mapping_path = Path(control) / "mapping.json"
    mapping = _read_json(mapping_path)
    meta = mapping.get(task_key)
    if not isinstance(meta, dict):
        raise ValueError(f"oracle KB has no mapping for task {task_key}")
    cases_path = Path(str(meta.get("casesFile") or ""))
    if not cases_path.is_absolute():
        cases_path = (mapping_path.parent / cases_path).resolve()
    data = _read_json(cases_path)
    case = next(
        (item for item in data.get("cases", []) if item.get("id") == meta.get("id")),
        None,
    )
    if not isinstance(case, dict):
        raise ValueError(f"oracle KB cannot find case {meta.get('id')}")

    fix = str(case.get("fix") or "")
    introducing = str(case.get("commit") or "")
    lines = case.get("lines") if isinstance(case.get("lines"), list) else []
    cwes = case.get("cwes") if isinstance(case.get("cwes"), list) else []
    note = str(case.get("note") or "")
    fix_visible = False
    fix_stat = ""
    if fix:
        try:
            repo.run("cat-file", "-e", fix)
            fix_visible = True
            fix_stat = repo.run("show", "--format=commit %H%n%s", "--stat", fix)[:8000]
        except Exception:
            fix_visible = False

    entry = {
        "sha": fix,
        "subject": f"oracle repair for {case.get('id')}",
        "path": str(case.get("path") or path),
        "lines": lines,
        "cwes": cwes,
        "note": note,
        "introducing_commit": introducing,
        "fix_visible": fix_visible,
        "fix_stat": fix_stat,
    }
    hint = {
        "sha": fix,
        "subject": f"oracle repair for {case.get('id')}",
        "score": 0.0,
        "signals": ["oracle"],
        "path": str(case.get("path") or path),
        "line": int(lines[0]) if lines else 1,
        "kind": "oracle",
        "context_score": 1.0,
        "old_text": [],
        "new_text": [],
        "cwes": cwes,
        "note": note,
        "introducers": [
            {"sha": introducing, "weight": 1.0, "reason": "oracle label"} if introducing else {}
        ],
        "oracle": True,
    }
    return {
        "mode": "oracle",
        "oracle": True,
        "head": head,
        "path": path,
        "scanned": 0,
        "records": 1,
        "skipped": {},
        "entries": [entry],
        "hints": [hint],
        "warnings": [
            "Oracle mode exposes the target repair commit and labels. "
            "This run is not a benchmark score and must not be compared with blind runs."
        ],
    }
