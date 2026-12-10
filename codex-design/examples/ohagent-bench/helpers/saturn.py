"""Saturn-style, zero-token surface ranking and adversarial verification.

This module deliberately stays outside ohagent's private investigator prompt.
It gives the benchmark workflow a bounded, auditable layer that can be changed
without affecting the installed ohagent package.
"""

from __future__ import annotations

import asyncio
import json
import re
from collections import Counter
from dataclasses import replace
from typing import Any

from ohagent.cwe import normalize_cwe, render_catalog
from ohagent.discover.outline import outline, render_outline
from ohagent.discover.tools import MAX_READ_LINES, TOOL_SPECS, ToolError, Toolbox
from ohagent.gitx import GitRepo
from ohagent.llm import ChatRequest, LLMClient, Message
from ohagent.llm.jsonx import parse_json_object
from ohagent.models import LineRange
from ohagent.source import find_line

MAX_HOT_LINES = 28
MAX_FUNCTIONS = 16
MAX_REGIONS = 10
MAX_VERIFIER_WINDOW = 45
MAX_EVIDENCE_CHARS = 24_000


async def _chat_json_robust(
    client: LLMClient,
    request: ChatRequest,
    *,
    attempts: int = 3,
) -> tuple[dict[str, Any], Any]:
    """Retry JSON-only requests with a larger budget and an explicit nudge.

    Some providers emit long reasoning text before the JSON object and hit the
    output cap. ``chat_json`` only doubles the cap once, so audit calls that
    reason past 12k tokens are silently dropped. This wrapper doubles up to
    24k and appends a terse instruction that breaks the reasoning loop.
    """
    current = request
    last: Exception | None = None
    for attempt in range(attempts):
        try:
            return await client.chat_json(current, attempts=1)
        except Exception as error:
            last = error
            if attempt + 1 >= attempts:
                break
            limit = min(int(current.max_tokens or 4096) * 2, 24000)
            messages = list(current.messages)
            messages.append(
                Message(
                    "user",
                    "Return ONLY the JSON object now. Your reply must start with { "
                    "and contain no analysis, thoughts, or prose.",
                )
            )
            current = replace(current, max_tokens=limit, messages=tuple(messages))
    if last is not None:
        raise last
    raise ValueError("empty JSON request")

# Path hints are intentionally local to the benchmark. They are not labels and
# do not mention a future fix or a known answer.
PATH_HINTS: tuple[tuple[str, float, str], ...] = (
    ("stub", 3.0, "IPC stub"),
    ("parcel", 2.0, "parcel boundary"),
    ("marshal", 2.0, "marshalling"),
    ("serial", 2.0, "serialization"),
    ("ipc", 2.0, "IPC"),
    ("parser", 3.0, "parser"),
    ("parse", 2.0, "parsing"),
    ("decode", 3.0, "decoder"),
    ("codec", 2.0, "codec"),
    ("demux", 2.5, "demuxer"),
    ("tlv", 2.0, "TLV"),
    ("softbus", 1.5, "dSoftBus"),
    ("token", 1.5, "access token"),
    ("napi", 1.5, "NAPI"),
    ("service", 1.0, "system service"),
    ("server", 1.0, "server handler"),
    ("json", 1.5, "JSON input"),
    ("image", 1.0, "image decoder"),
    ("media", 1.0, "media parser"),
)

CODE_HINTS: tuple[tuple[str, float, str], ...] = (
    ("ipc_entry", 3.0, r"\b(?:OnRemoteRequest|Unmarshalling|HandleRemoteRequest)\b"),
    ("parcel_read", 2.4, r"\bRead(?:U?[Ii]nt\d+|Uint\d+|Buffer|RawData|String\d*|Parcelable|RemoteObject|UnpaddedBuffer|CString|Bool|Float|Double|FileDescriptor)\s*\("),
    ("trust_input", 1.6, r"\b(?:dataLen|length|len|size|count|offset|index|capacity|num|infoNum)\b"),
    ("unsafe_copy", 1.8, r"\b(?:memcpy|memmove|strcpy|strncpy|strcat|sprintf|snprintf|strcmp|strlen)(?:_s)?\s*\("),
    ("allocation", 1.4, r"\b(?:new\s*(?:\(std::nothrow\)\s*)?[\w:<>]+\s*(?:\[|\()|malloc|calloc|realloc|make_shared|make_unique)\b"),
    ("pointer_use", 1.1, r"(?:->|\.release\(|\.reset\(|\.get\(\)|delete\s|free\s*\()"),
    ("subscript", 1.1, r"\w\s*\[[^\]]+\]"),
    ("container", 1.2, r"\b(?:front|back|at|begin|end|erase|insert|push_back|pop_back|clear|empty|size)\s*\("),
    ("string_slice", 1.5, r"\b(?:substr|find|find_last_of|find_first_of|rfind)\s*\("),
    ("arithmetic", 0.9, r"(?:\*|\+|-|<<|>>|/|%)\s*(?:static_cast<)?\s*(?:[A-Za-z_]\w*|\([^)]*\))"),
    ("auth_check", 2.2, r"\b(?:GetCallingTokenID|GetCallingUid|GetCallingPid|VerifyAccessToken|CheckPermission|VerifyPermission|IsSystemAppCall|IsSACall|IsShellCall|CheckParam)\b"),
    ("lock", 1.6, r"\b(?:lock_guard|unique_lock|Mutex|mutex|Lock|Unlock|lock)\b"),
    ("list_mutation", 1.5, r"\b(?:LIST_FOR_EACH|ListDelete|ListTailInsert|ListHeadInsert|ListEmpty|ListSize)\b"),
    ("callback", 1.2, r"\b(?:callback|Cb_|cb_|Cb|Callback)\b"),
    ("json", 1.5, r"\b(?:JSON_Parse|cJSON|json::parse|is_discarded|is_object|GetObjectItem|ParseInfoFromJson)\b"),
    ("path", 1.3, r"\b(?:path|uri|url|Path|Uri|Url)\b"),
    ("uninitialized", 1.5, r"\b(?:int32_t|uint32_t|int|bool|size_t|uint64_t|int64_t)\s+\w+\s*;"),
    ("cast", 1.0, r"\b(?:reinterpret_cast|static_cast|dynamic_cast|const_cast)\b"),
    ("post_task", 1.5, r"\b(?:PostSyncTask|PostTask|EventRunner|EventHandler)\b"),
    ("deinit", 1.5, r"\b(?:Clear\w*|Deinit|Destroy)\s*\("),
    ("caller_identity", 1.5, r"\b(?:GetBundleName|GetCallingUid|GetCallingPid|GetNameForUid|GetCallingTokenID)\b"),
    ("guard", 0.8, r"\b(?:CHECK_POINTER|if\s*\([^)]*==\s*nullptr|if\s*\(!)"),
    ("control", 0.5, r"\b(?:if|else\s+if|while|for)\s*\("),
    ("return", 0.4, r"\breturn\b"),
)

FUNCTION_NAME_HINTS: tuple[tuple[str, float, str], ...] = (
    ("trust_boundary", 4.0, r"(?:OnRemoteRequest|Unmarshalling|Stub|Inner|HandleRemoteRequest)"),
    ("security_check", 4.0, r"(?:Verify|Check|Permission|Auth|IsValid|IsSceneBoard|IsSystemApp|IsSA|IsShell)"),
    ("on_callback", 3.0, r"^On[A-Z]"),
    ("authz_query", 3.0, r"(?:Is\w*Call|Get\w*ByBundleName|Get\w*ByUid|Get\w*ByPid|Get\w*Permission)"),
    ("lifecycle", 2.5, r"(?:Deinit|Destroy|Clear|Release|Free|Close|Stop|Unregister|Remove)\w*"),
    ("death_callback", 2.5, r"(?:Died|Death|OnRemoteDied|OnCallConnectDied)"),
    ("input_parser", 3.0, r"(?:Parse|Unpack|Decode|Deserialize|Read|Recv|Receive)\w*"),
    ("service_action", 2.0, r"(?:Process|Handle|Notify|Update|Add|Remove|Delete|Create|Init|Start|Stop|Set|Get|Query|Install|Uninstall|Publish|Disc|Coap|Connect|Open|Close|Release|Free|Clear|Load|Save|Continue)\w*"),
    ("security_context", 1.5, r"(?:Remote|Parcel|Token|Permission|Path|Uri|Url|Json|List|Map|Callback|Cb|Lock|Mutex)"),
)

COMPILED_CODE = tuple((name, weight, re.compile(pattern, re.I)) for name, weight, pattern in CODE_HINTS)
COMPILED_NAMES = tuple((name, weight, re.compile(pattern, re.I)) for name, weight, pattern in FUNCTION_NAME_HINTS)
CONTROL_LINE = re.compile(r"^\s*(?:if|for|while|switch|catch|else|return|do)\b")
SIGNATURE = re.compile(r"([~\w:]+)\s*\(")


def _read_lines(repo: GitRepo, head: str, path: str) -> list[str]:
    content = repo.read_file(head, path)
    if content is None:
        raise ValueError(f"Target source file is unavailable at {head}: {path}")
    return content.splitlines()


def _path_score(path: str) -> tuple[float, list[str]]:
    lowered = path.lower()
    score = 0.0
    reasons: list[str] = []
    for needle, weight, label in PATH_HINTS:
        if needle in lowered:
            score += weight
            reasons.append(label)
    return score, reasons


def _line_score(text: str) -> tuple[float, list[str]]:
    stripped = text.strip()
    if not stripped or stripped.startswith("//") or stripped.startswith("*"):
        return 0.0, []
    if stripped in ("{", "}", "};", "};"):
        return 0.0, []
    score = 0.0
    labels: list[str] = []
    for name, weight, regex in COMPILED_CODE:
        if regex.search(stripped):
            score += weight
            labels.append(name)
    if "auth_check" in labels and ("control" in labels or "return" in labels):
        score += 0.8
    if "trust_input" in labels and "arithmetic" in labels:
        score += 0.6
    if "pointer_use" in labels and ("control" in labels or "return" in labels):
        score += 0.3
    return round(score, 2), labels


def _find_functions(lines: list[str]) -> list[dict[str, Any]]:
    """Use ohagent's OpenHarmony-style outline parser for function boundaries."""
    return [
        {"name": entry.name, "start": entry.start, "end": entry.end}
        for entry in outline(lines)
    ]


def _unchecked_member_derefs(lines: list[str], function: dict[str, Any]) -> list[int]:
    """Lines that dereference a member pointer which is never null-checked.

    CWE-476 fixes in OpenHarmony often add a CHECK_POINTER for one member while
    leaving a sibling member dereferenced. This catches that local asymmetry
    without any model tokens.
    """
    body = lines[function["start"] - 1 : function["end"]]
    guarded: set[str] = set()
    for line in body:
        if re.search(r"CHECK_POINTER|nullptr", line):
            guarded.update(re.findall(r"[A-Za-z_]\w*", line))
    hits: list[int] = []
    for offset, line in enumerate(body):
        for name in re.findall(r"\b([A-Za-z_]\w*_)->", line):
            if name not in guarded:
                hits.append(function["start"] + offset)
    return hits


CONTAINER_ACCESS = re.compile(r"\b([A-Za-z_]\w*)\s*\[\s*0\s*\]|\b([A-Za-z_]\w*)\s*\.\s*(?:front|back)\s*\(\s*\)")


def _unchecked_container_access(lines: list[str], function: dict[str, Any]) -> list[int]:
    """Lines that index/front/back a container without an emptiness guard."""
    body = lines[function["start"] - 1 : function["end"]]
    guarded: set[str] = set()
    for line in body:
        if re.search(r"\.empty\s*\(\s*\)|\.size\s*\(\s*\)\s*(?:>|>=|!=|==)|!\s*[A-Za-z_]\w*\.empty", line):
            guarded.update(re.findall(r"[A-Za-z_]\w*", line))
    hits: list[int] = []
    for offset, line in enumerate(body):
        for match in CONTAINER_ACCESS.finditer(line):
            name = match.group(1) or match.group(2)
            if name and name not in guarded:
                hits.append(function["start"] + offset)
    return hits


def _infer_lens(lines: list[str], function: dict[str, Any]) -> str:
    """Pick a focused audit lens for a globally ranked function."""
    body = "\n".join(lines[function["start"] - 1 : function["end"]])
    name = str(function.get("name") or "")
    if re.search(r"callerToken|GetCallingTokenID|GetCallingUid|VerifyAccessToken|CheckPermission|Permission", body) or re.search(
        r"Verify|Permission|Auth|Inner|Stub|OnRemote", name, re.I
    ):
        return "authz"
    if _unchecked_member_derefs(lines, function):
        return "null"
    if re.search(r"JSON_Parse|cJSON|json::parse|Read(?:U?[Ii]nt|Buffer|RawData|String|Parcelable)|MessageParcel|Unmarshalling", body):
        return "parsing"
    if re.search(r"memcpy|memmove|substr|\.size\(|\.length\(|\[[^\]]+\]|<<|>>", body):
        return "bounds"
    if re.search(r"lock_guard|unique_lock|Mutex|mutex|delete\s|\.reset\(|\.release\(", body):
        return "lifetime"
    return "general"


def _function_score(lines: list[str], function: dict[str, Any]) -> tuple[float, list[str]]:
    name = str(function["name"])
    body = "\n".join(lines[function["start"] - 1 : function["end"]])
    name_score = 0.0
    code_score = 0.0
    labels: list[str] = []
    for label, weight, regex in COMPILED_NAMES:
        if regex.search(name):
            name_score += weight
            labels.append(label)
    for name_label, weight, regex in COMPILED_CODE:
        hits = len(regex.findall(body))
        if hits:
            code_score += min(hits, 4) * weight
            labels.append(name_label)
    score = name_score + min(code_score, 8.0)
    length = function["end"] - function["start"] + 1
    if length > 800:
        score -= 5.0
    elif length > 400:
        score -= 3.0
    elif length > 250:
        score -= 1.5
    if length < 8:
        score -= 1.0
    elif length < 80:
        score += 0.5
    return round(score, 2), labels


def _regions(hot_lines: list[dict[str, Any]], total: int) -> list[dict[str, Any]]:
    regions: list[dict[str, Any]] = []
    used: set[int] = set()
    for item in sorted(hot_lines, key=lambda entry: (-entry["score"], entry["line"])):
        line = int(item["line"])
        if any(abs(line - other) <= 4 for other in used):
            continue
        start = max(1, line - 4)
        end = min(total, line + 4)
        nearby = [entry for entry in hot_lines if start <= entry["line"] <= end]
        score = round(item["score"] + 0.25 * sum(entry["score"] for entry in nearby), 2)
        labels = sorted({label for entry in nearby for label in entry["labels"]})
        regions.append({"start": start, "end": end, "anchor": line, "score": score, "labels": labels[:8]})
        used.add(line)
        if len(regions) >= MAX_REGIONS:
            break
    return sorted(regions, key=lambda region: (-region["score"], region["start"]))


def _overlaps_region(item: dict[str, Any], region: dict[str, Any] | None) -> bool:
    if not region:
        return True
    return int(item["start"]) <= int(region["end"]) and int(item["end"]) >= int(region["start"])


def rank_surface(
    repo: GitRepo,
    head: str,
    path: str,
    region: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Rank trust-boundary functions and suspicious regions with zero model tokens."""
    lines = _read_lines(repo, head, path)
    path_score, path_reasons = _path_score(path)
    functions = [item for item in _find_functions(lines) if _overlaps_region(item, region)]
    ranked_functions = []
    for function in functions:
        score, labels = _function_score(lines, function)
        if score <= 0:
            continue
        ranked_functions.append({**function, "score": score, "labels": labels[:10]})
    ranked_functions.sort(key=lambda item: (-item["score"], item["start"]))

    hot_lines = []
    start = max(1, int(region["start"])) if region else 1
    end = min(len(lines), int(region["end"])) if region else len(lines)
    for number, text in enumerate(lines, 1):
        if number < start or number > end:
            continue
        score, labels = _line_score(text)
        if score <= 0:
            continue
        hot_lines.append({"line": number, "score": score, "labels": labels, "text": text.strip()[:220]})
    hot_lines.sort(key=lambda item: (-item["score"], item["line"]))

    boundaries = [
        item
        for item in hot_lines
        if any(label in item["labels"] for label in ("ipc_entry", "parcel_read", "auth_check"))
    ][:12]
    guards = [
        item
        for item in hot_lines
        if any(label in item["labels"] for label in ("auth_check", "lock", "control"))
    ][:12]

    ranked_regions = _regions(hot_lines, len(lines))
    if region:
        low = max(1, int(region["start"]))
        high = min(len(lines), int(region["end"]))
        ranked_regions = [
            {**item, "start": max(low, int(item["start"])), "end": min(high, int(item["end"]))}
            for item in ranked_regions
        ]
    return {
        "path": path,
        "lineCount": len(lines),
        "region": region,
        "pathScore": path_score,
        "pathReasons": path_reasons,
        "functions": ranked_functions[:MAX_FUNCTIONS],
        "hotLines": hot_lines[:MAX_HOT_LINES],
        "regions": ranked_regions,
        "trustBoundaries": boundaries,
        "guards": guards,
        "summary": _rank_summary(path, len(lines), path_reasons, ranked_functions[:10], ranked_regions[:8], ranked_functions[:24]),
    }


def _rank_summary(
    path: str,
    line_count: int,
    path_reasons: list[str],
    functions: list[dict[str, Any]],
    regions: list[dict[str, Any]],
    all_functions: list[dict[str, Any]] | None = None,
) -> str:
    parts = [f"File: {path} ({line_count} lines). Path hints: {', '.join(path_reasons) or 'none'}."]
    if functions:
        parts.append("Functions with the strongest surface signals (heuristic, may be wrong):")
        for item in functions:
            parts.append(
                f"- {item['name']} lines {item['start']}-{item['end']} "
                f"score {item['score']} [{', '.join(item['labels'][:6])}]"
            )
    if regions:
        parts.append("Hot regions to inspect first:")
        for item in regions:
            parts.append(
                f"- lines {item['start']}-{item['end']} (anchor {item['anchor']}) "
                f"score {item['score']} [{', '.join(item['labels'][:6])}]"
            )
    small = [
        item
        for item in (all_functions or functions)
        if item["end"] - item["start"] + 1 <= 30
        and any(
            label in item["labels"]
            for label in ("security_check", "authz_query", "lifecycle", "input_parser", "arithmetic", "string_slice", "deinit")
        )
    ][:6]
    if small:
        parts.append("Small security-relevant functions (missing checks often hide here):")
        for item in small:
            parts.append(f"- {item['name']} lines {item['start']}-{item['end']} [{', '.join(item['labels'][:6])}]")
    parts.append("Treat this pre-survey as a lead, not as proof. The defect may be a missing check on an ordinary-looking line.")
    return "\n".join(parts)


def function_at(lines: list[str], line: int) -> dict[str, Any] | None:
    for function in _find_functions(lines):
        if function["start"] <= line <= function["end"]:
            return function
    return None


def _source_was_read(line: int, transcript: list[dict[str, Any]], path: str) -> bool:
    for step in transcript:
        if step.get("action") != "read_file":
            continue
        args = step.get("args") or {}
        if str(args.get("path") or "").strip("/") != path:
            continue
        try:
            start = max(int(args.get("start", 1)), 1)
            end = min(int(args.get("end", start + MAX_READ_LINES - 1)), start + MAX_READ_LINES - 1)
        except (TypeError, ValueError):
            continue
        if start <= line <= end:
            return True
    return False


def _anchor_findings(
    toolbox: Toolbox,
    raw: object,
    default_path: str,
    limit: int,
    transcript: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    suspects: list[dict[str, Any]] = []
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, dict):
            continue
        path = str(item.get("path") or default_path).replace("\\", "/").strip("/")
        code = item.get("code")
        content = toolbox.repo.read_file(toolbox.rev, path)
        if content is None or not isinstance(code, str) or not code.strip():
            continue
        lines = content.splitlines()
        hint = item.get("line")
        anchor = find_line(lines, code, hint=hint if isinstance(hint, int) and not isinstance(hint, bool) else None)
        if anchor is None:
            continue
        cwes: list[str] = []
        raw_cwes = item.get("cwe") if isinstance(item.get("cwe"), list) else [item.get("cwe")]
        for value in raw_cwes:
            if isinstance(value, (str, int)) and not isinstance(value, bool):
                normalized = normalize_cwe(value)
                if normalized and normalized not in cwes:
                    cwes.append(normalized)
        confidence = item.get("confidence")
        suspects.append(
            {
                "path": path,
                "line": anchor.line,
                "text": lines[anchor.line - 1],
                "cwes": cwes[:2],
                "confidence": max(0.0, min(float(confidence), 1.0))
                if isinstance(confidence, (int, float)) and not isinstance(confidence, bool)
                else 0.5,
                "reason": str(item.get("reason") or "").strip(),
                "reviewed": True,
                "sourceRead": _source_was_read(anchor.line, transcript, path),
            }
        )
    suspects.sort(key=lambda entry: -entry["confidence"])
    return suspects[:limit]


def _merge_ranges(ranges: list[tuple[int, int]], total: int) -> list[tuple[int, int]]:
    merged: list[tuple[int, int]] = []
    for start, end in sorted(ranges):
        start = max(1, start)
        end = min(total, end)
        if start > end:
            continue
        if merged and start <= merged[-1][1] + 1:
            merged[-1] = (merged[-1][0], max(merged[-1][1], end))
        else:
            merged.append((start, end))
    return merged


def _function_excerpt(
    lines: list[str],
    function: dict[str, Any],
    hot_lines: list[dict[str, Any]],
    *,
    max_lines: int = 170,
) -> str:
    start = int(function["start"])
    end = int(function["end"])
    length = end - start + 1
    if length <= max_lines:
        ranges = [(start, end)]
    else:
        ranges = [(start, min(end, start + 45)), (max(start, end - 25), end)]
        inside = [item for item in hot_lines if start <= item["line"] <= end][:4]
        for item in inside:
            ranges.append((max(start, item["line"] - 12), min(end, item["line"] + 12)))
        ranges = _merge_ranges(ranges, len(lines))
        while sum(b - a + 1 for a, b in ranges) > max_lines and len(ranges) > 2:
            ranges.pop(1)
    chunks: list[str] = []
    previous = None
    for first, last in ranges:
        if previous is not None and first > previous + 1:
            chunks.append(f"... (lines {previous + 1}-{first - 1} omitted) ...")
        chunks.extend(f"{number:>6}| {lines[number - 1]}" for number in range(first, last + 1))
        previous = last
    return "\n".join(chunks)


def survey_excerpts(rank: dict[str, Any], lines: list[str], budget_chars: int = 72_000) -> str:
    functions = rank.get("functions") or []
    return survey_excerpts_from_functions(functions, lines, rank.get("hotLines") or [], budget_chars, 16)


def survey_excerpts_from_functions(
    functions: list[dict[str, Any]],
    lines: list[str],
    hot_lines: list[dict[str, Any]],
    budget_chars: int = 72_000,
    limit: int = 16,
) -> str:
    parts: list[str] = []
    used = 0
    for function in functions[:limit]:
        header = (
            f"### {function['name']}  lines {function['start']}-{function['end']}  "
            f"score {function['score']}  [{', '.join(function.get('labels', [])[:8])}]"
        )
        body = _function_excerpt(lines, function, hot_lines)
        block = f"{header}\n{body}"
        if used + len(block) > budget_chars:
            break
        parts.append(block)
        used += len(block)
    return "\n\n".join(parts)


SURVEY_SYSTEM = """\
Output JSON only. Do not write analysis, thoughts, markdown, or a preamble.
Your first character must be "{" and your last character must be "}".

You are a read-only security surveyor. You receive excerpts of the most
security-relevant functions from one historical OpenHarmony C/C++ file. One
real defect was fixed later in this file. Find its exact line.

Prefer defects that are easy to miss:
- missing caller identity/permission check on an IPC/Stub/Inner entry point;
- missing length, index, offset or overflow check before allocation, copy,
  substring, or array/container access;
- missing null/empty check after allocation, lookup, deserialization, or a
  container query;
- missing lock or the wrong lock around shared state, callback sets, lists or
  lifetime changes;
- missing free/release on an error branch, or use-after-free/double-free;
- missing initialization on a failed deserialization branch;
- JSON/type confusion, path traversal, or unchecked parser arithmetic.

Do not report a line merely because it looks unusual. The correct line for a
missing check is the line that uses the unvalidated value, calls the unguarded
API, iterates/deletes without the lock, returns without freeing, or
dereferences the unchecked result.

Return only JSON:
{"findings":[{"path":"file","line":123,"code":"exact source line",
"cwe":["CWE-123"],"confidence":0.0,"reason":"concrete reachable failure"}]}

At most three findings, highest confidence first. Use an empty array if these
excerpts do not support a concrete finding. Never invent a line number; copy
the exact source line into code.
"""


LENS_PATTERNS: dict[str, dict[str, str]] = {
    "bounds": {
        "name": r"(?:Parse|Read|Recv|Unpack|Decode|Crop|Resize|Copy|Set|Get|Process|Check|Valid|Size|Length|Index|Offset|Alloc|Create)",
        "code": r"(?:memcpy|memmove|substr|\.size\(|\.length\(|\[[^\]]+\]|\b(?:size|len|length|count|offset|index|width|height|left|top)\b|\*|\+|-|<<|>>)",
    },
    "authz": {
        "name": r"(?:Verify|Check|Permission|Auth|Is\w*Call|Get\w*ByBundleName|Get\w*ByUid|Get\w*ByPid|OnRemote|Stub|Inner)",
        "code": r"(?:GetCallingTokenID|GetCallingUid|GetCallingPid|VerifyAccessToken|CheckPermission|VerifyPermission|IsSystemAppCall|IsSACall|IsShellCall|GetNameForUid|GetBundleName|CheckParam)",
    },
    "lifetime": {
        "name": r"(?:Deinit|Destroy|Clear|Release|Free|Close|Stop|Unregister|Remove|Died|Death|Callback|Register)",
        "code": r"(?:lock_guard|unique_lock|Mutex|mutex|Lock|Unlock|LIST_FOR_EACH|ListDelete|ListTailInsert|free\(|delete\s|\.reset\(|\.release\(|callback|Cb_)",
    },
    "parsing": {
        "name": r"(?:Parse|Unpack|Decode|Deserialize|Read|Recv|Receive|Json|Parcel|Tlv)",
        "code": r"(?:JSON_Parse|cJSON|json::parse|is_discarded|Read(?:U?[Ii]nt|Buffer|RawData|String|Parcelable|RemoteObject)|MessageParcel|Unmarshalling)",
    },
    "null": {
        "name": r"(?:Died|Death|Handle|On[A-Z]|Process|Update|Notify|Get|Find|Remove|Clear)",
        "code": r"(?:CHECK_POINTER|==\s*nullptr|!=\s*nullptr)",
    },
}

LENS_INSTRUCTIONS: dict[str, str] = {
    "bounds": "\nFocus this pass on bounds and arithmetic: integer overflow/underflow, signed/unsigned conversion, length/offset/index validation, substring/container bounds, and allocation-size arithmetic.\n",
    "authz": "\nFocus this pass on authorization: missing caller identity or permission checks on IPC/Stub/Inner entry points. Compare sibling methods in the same file: if most call CheckParam, VerifyAccessToken, IsSystemAppCall, IsSACall, or CheckPermission and one that also takes callerToken does not, the outlier is suspicious.\n",
    "lifetime": "\nFocus this pass on lifetime and concurrency: missing lock or wrong lock, use-after-free, double-free, deleting while iterating, callback-set mutation, and error-path leaks.\n",
    "parsing": "\nFocus this pass on parsing: untrusted header lengths, type confusion, JSON top-level type, failed Parcel/Unmarshal reads, and uninitialized values.\n",
    "null": "\nFocus this pass on unchecked pointer dereferences (CWE-476). A function that null-checks some pointers but dereferences a member or helper result without a guard is suspicious. The finding line is the dereference that lacks the check, not the guarded sibling.\n",
}

LENS_NAME_BOOST: dict[str, tuple[str, float]] = {
    "bounds": (r"(?:Parse|Unpack|Decode|ClockTicks|ToMs|Size|Length|Index|Offset|Crop|Resize|Substr)", 3.0),
    "authz": (r"(?:Is\w*Call|Get\w*ByBundleName|Get\w*ByUid|Get\w*ByPid|Get\w*Permission|Verify\w*Permission|Check\w*Permission)", 6.0),
    "lifetime": (r"(?:Deinit|Destroy|Clear|Release|Free|Close|Stop|Unregister|Remove|Died|Death)", 3.5),
    "parsing": (r"(?:Parse|Unpack|Decode|Deserialize|Read|Recv|Receive|Json|Parcel|Tlv)", 3.0),
    "null": (r"(?:Died|Death|Callback|Handle|Process|Update|Notify)", 3.0),
}


def select_lens_functions(lines: list[str], lens: str) -> list[dict[str, Any]]:
    spec = LENS_PATTERNS[lens]
    name_rx = re.compile(spec["name"], re.I)
    code_rx = re.compile(spec["code"], re.I)
    candidates: list[dict[str, Any]] = []
    for function in _find_functions(lines):
        body = "\n".join(lines[function["start"] - 1 : function["end"]])
        name_hits = len(name_rx.findall(function["name"]))
        code_hits = len(code_rx.findall(body))
        if not name_hits and not code_hits:
            continue
        score, labels = _function_score(lines, function)
        lens_score = min(name_hits, 2) * 2.0 + min(code_hits, 6) * 1.5
        boost_pattern, boost_weight = LENS_NAME_BOOST[lens]
        if re.search(boost_pattern, function["name"], re.I):
            lens_score += boost_weight
        length = function["end"] - function["start"] + 1
        if lens == "bounds" and length <= 30 and re.search(r"[*+\-/%]|<<|>>|\.size\(|substr|\[", body):
            lens_score += 15.0
        elif lens == "authz" and length <= 30 and re.search(r"GetCalling|Permission|BundleName|Is\w*Call", function["name"], re.I):
            lens_score += 3.0
        elif lens == "lifetime" and length <= 30 and re.search(r"Deinit|Destroy|Clear|Release|Free|Close|Stop|Remove", function["name"], re.I):
            lens_score += 3.0
        elif lens == "parsing" and length <= 30 and re.search(r"Parse|Read|Recv|Unpack|Decode", function["name"], re.I):
            lens_score += 3.0
        elif lens == "null" and length <= 80 and re.search(r"CHECK_POINTER|==\s*nullptr|!=\s*nullptr", body):
            lens_score += 4.0
        candidates.append(
            {
                **function,
                "score": round(score + lens_score, 2),
                "labels": [*labels, f"lens:{lens}"],
            }
        )
    candidates.sort(key=lambda item: (-item["score"], item["start"]))
    return candidates[:20] if lens == "authz" else candidates[:16]


async def survey_functions(
    client: LLMClient,
    repo: GitRepo,
    head: str,
    path: str,
    rank: dict[str, Any],
    lens: str | None = None,
) -> dict[str, Any]:
    lines = _read_lines(repo, head, path)
    functions = select_lens_functions(lines, lens) if lens else (rank.get("functions") or [])[:16]
    excerpt_limit = 20 if lens == "authz" else 16
    excerpts = survey_excerpts_from_functions(functions, lines, rank.get("hotLines") or [], 72_000, excerpt_limit)
    if not excerpts:
        return {"suspects": [], "sourceRead": [], "surveyed": [], "usage": {}}
    request = ChatRequest(
        messages=(
            Message("system", SURVEY_SYSTEM + (LENS_INSTRUCTIONS[lens] if lens else "")),
            Message("user", f"Target: {path}\n\nFunction excerpts:\n{excerpts}"),
        ),
        tag=f"saturn.survey.{lens}" if lens else "saturn.survey",
        json_mode=True,
        thinking=False,
        max_tokens=8000,
    )
    try:
        answer, _ = await _chat_json_robust(client, request)
    except Exception as error:
        return {
            "suspects": [],
            "sourceRead": [],
            "surveyed": [
                {"name": item["name"], "start": item["start"], "end": item["end"], "score": item["score"]}
                for item in functions[:excerpt_limit]
            ],
            "excerptChars": len(excerpts),
            "error": str(error)[:600],
            "lens": lens,
        }
    raw = answer.get("findings")
    suspects = _anchor_findings(Toolbox(repo, head), raw, path, 3, [])
    for suspect in suspects:
        suspect["sourceRead"] = True
    return {
        "suspects": suspects,
        "sourceRead": [True for _ in suspects],
        "surveyed": [
            {"name": item["name"], "start": item["start"], "end": item["end"], "score": item["score"]}
            for item in functions[:excerpt_limit]
        ],
        "excerptChars": len(excerpts),
        "lens": lens,
    }


async def survey_lenses(
    client: LLMClient,
    repo: GitRepo,
    head: str,
    path: str,
    rank: dict[str, Any],
    lenses: tuple[str, ...] = ("bounds", "authz", "lifetime"),
) -> dict[str, Any]:
    results = await asyncio.gather(
        *(survey_functions(client, repo, head, path, rank, lens) for lens in lenses),
        return_exceptions=True,
    )
    merged: list[dict[str, Any]] = []
    errors = []
    by_lens = {}
    for lens, result in zip(lenses, results):
        if isinstance(result, Exception):
            errors.append({"lens": lens, "error": str(result)[:400]})
            continue
        by_lens[lens] = result.get("suspects", [])
        if result.get("error"):
            errors.append({"lens": lens, "error": result["error"]})
        for suspect in result.get("suspects", []):
            item = dict(suspect)
            item["lens"] = lens
            merged.append(item)
    merged.sort(key=lambda item: -float(item.get("confidence", 0.5)))
    unique = []
    for item in merged:
        if any(other["path"] == item["path"] and other["line"] == item["line"] for other in unique):
            continue
        unique.append(item)
    return {
        "suspects": unique[:4],
        "sourceRead": [True for _ in unique[:4]],
        "byLens": by_lens,
        "errors": errors,
    }


def select_audit_functions(
    rank: dict[str, Any],
    lines: list[str],
    *,
    limit: int = 12,
) -> list[dict[str, Any]]:
    """Diversified shortlist: global rank plus small lens-specific wrappers."""
    selected: list[dict[str, Any]] = []

    def add(function: dict[str, Any], lens: str) -> None:
        if any(item["start"] == function["start"] and item["end"] == function["end"] for item in selected):
            return
        selected.append({**function, "lens": lens})

    for lens in ("bounds", "authz", "lifetime", "parsing", "null"):
        for function in select_lens_functions(lines, lens)[:1]:
            add(function, lens)

    all_functions = _find_functions(lines)
    small_bounds = []
    small_arith = []
    small_dispatch = []
    small_authz = []
    small_lifetime = []
    small_parsing = []
    unchecked_null = []
    for function in all_functions:
        length = function["end"] - function["start"] + 1
        body = "\n".join(lines[function["start"] - 1 : function["end"]])
        score, labels = _function_score(lines, function)
        if _unchecked_member_derefs(lines, function):
            bonus = 8.0 + (4.0 if "death_callback" in labels else 0.0)
            unchecked_null.append((score + bonus, function))
        if length > 30:
            continue
        if re.search(r"[*+\-/%]|<<|>>|\.size\(|substr|\[", body):
            small_bounds.append((score + 5.0, function))
        if re.search(r"[*+\-]", body) and re.search(r"static_cast|\.size\(|substr|find_last_of|find_first_of", body):
            arith_boost = 3.0 if re.search(r"(?:Parse|Unpack|Decode|ClockTicks|ToMs|Size|Length|Index|Offset|Crop|Resize|Substr)", function["name"], re.I) else 0.0
            small_arith.append((score + 6.0 + arith_boost, function))
        if re.search(r"PostSyncTask|PostTask|EventRunner|std::function|make_shared|make_unique|\[[^\]]*this", body):
            small_dispatch.append((score + 6.0, function))
        if re.search(r"GetCalling|Permission|BundleName|Is\w*Call|Auth", function["name"], re.I):
            small_authz.append((score + 4.0, function))
        if re.search(r"Deinit|Destroy|Clear|Release|Free|Close|Stop|Remove|Died|Death", function["name"], re.I):
            small_lifetime.append((score + 4.0, function))
        if re.search(r"Parse|Read|Recv|Unpack|Decode|Deserialize", function["name"], re.I):
            small_parsing.append((score + 3.0, function))

    for group, lens, max_add in (
        (unchecked_null, "null", 4),
        (small_arith, "bounds", 4),
        (small_dispatch, "authz", 2),
        (small_authz, "authz", 2),
        (small_lifetime, "lifetime", 2),
        (small_parsing, "parsing", 1),
        (small_bounds, "bounds", 1),
    ):
        added = 0
        for _, function in sorted(group, key=lambda item: (-item[0], item[1]["start"])):
            before = len(selected)
            add(function, lens)
            if len(selected) > before:
                added += 1
            if added >= max_add:
                break

    # Global surface rank must still be represented. A medium-sized function
    # can miss every lens/small heuristic even when its trust-boundary score is
    # high, so fill the remaining slots from the ranked shortlist.
    for function in sorted(rank.get("functions") or [], key=lambda item: (-float(item.get("score", 0)), item.get("start", 0))):
        if len(selected) >= limit:
            break
        add(function, _infer_lens(lines, function))

    return selected[:limit]


AUDIT_SYSTEM = """\
Output JSON only. Do not write analysis, thoughts, markdown, or a preamble.
Your first character must be "{" and your last character must be "}".

You audit exactly one C/C++ function from a historical OpenHarmony file. One
real security defect was fixed later somewhere in this file. Decide whether
THIS function contains it.

{focus}

Return only JSON:
{"findings":[{"path":"file","line":123,"code":"exact source line",
"cwe":["CWE-123"],"confidence":0.0,"reason":"concrete failure"}]}

Use an empty array if this function looks safe. Never report a line outside the
supplied function. Copy the exact source line into code. Do not invent a line
number. The correct line for a missing check is the line that uses the
unvalidated value, calls the unguarded API, iterates/deletes without the lock,
returns without freeing, or dereferences the unchecked result.
"""

AUDIT_FOCUS: dict[str, str] = {
    "general": "Check all common classes: bounds/overflow, missing authorization, lifetime/concurrency, parsing/initialization, resource leaks, path traversal, and logic errors.",
    "bounds": "Focus on bounds and arithmetic: integer overflow/underflow, signed/unsigned conversion, length/offset/index validation, substring/container bounds, and allocation-size arithmetic. Time conversions such as ticks * milliseconds-per-tick are common overflow sites.",
    "authz": "Focus on authorization: missing caller identity or permission checks on IPC/Stub/Inner entry points. Compare sibling methods in the same file: if most call CheckParam, VerifyAccessToken, IsSystemAppCall, IsSACall, or CheckPermission and one that also takes callerToken does not, the outlier is suspicious.",
    "lifetime": "Focus on lifetime and concurrency: missing lock or wrong lock, use-after-free, double-free, deleting while iterating, callback-set mutation, and error-path leaks.",
    "parsing": "Focus on parsing: untrusted header lengths, type confusion, JSON top-level type, failed Parcel/Unmarshal reads, and uninitialized values.",
    "null": "Focus on unchecked pointer dereferences (CWE-476): member or helper-result pointers used without a null check, especially when sibling pointers in the same function are guarded. Report the unguarded dereference line.",
}


async def audit_functions(
    client: LLMClient,
    repo: GitRepo,
    head: str,
    path: str,
    rank: dict[str, Any],
) -> dict[str, Any]:
    lines = _read_lines(repo, head, path)
    functions = select_audit_functions(rank, lines)
    toolbox = Toolbox(repo, head)
    results: list[dict[str, Any]] = []
    errors: list[dict[str, Any]] = []
    produced: set[tuple[int, int]] = set()

    async def audit_one(function: dict[str, Any], lens_override: str | None = None) -> None:
        lens = lens_override or function.get("lens") or "general"
        key = (int(function["start"]), int(function["end"]))
        body = _function_excerpt(lines, function, rank.get("hotLines") or [], max_lines=220)
        user = (
            f"Target: {path}\n"
            f"Function: {function['name']} lines {function['start']}-{function['end']}\n\n{body}"
        )
        request = ChatRequest(
            messages=(
                Message("system", AUDIT_SYSTEM.replace("{focus}", AUDIT_FOCUS.get(lens, AUDIT_FOCUS["general"]))),
                Message("user", user),
            ),
            tag=f"saturn.audit.{lens}",
            json_mode=True,
            thinking=False,
            max_tokens=6000,
        )
        try:
            answer, _ = await _chat_json_robust(client, request)
        except Exception as error:
            errors.append({"function": function["name"], "lens": lens, "error": str(error)[:400]})
            return
        for suspect in _anchor_findings(toolbox, answer.get("findings"), path, 2, []):
            if not function["start"] <= suspect["line"] <= function["end"]:
                continue
            suspect["lens"] = lens
            suspect["function"] = function["name"]
            suspect["sourceRead"] = True
            results.append(suspect)
            produced.add(key)

    await asyncio.gather(*(audit_one(function) for function in functions))
    # A specialised lens can be the wrong class for the real defect (for
    # example a double-free audited as authorization). Re-check functions that
    # produced nothing with the broad lens, highest-scoring first.
    empty = [
        function
        for function in functions
        if (int(function["start"]), int(function["end"])) not in produced
    ]
    empty.sort(key=lambda function: (-_function_score(lines, function)[0], function["start"]))
    if empty:
        await asyncio.gather(*(audit_one(function, "general") for function in empty[:4]))
    for function in functions:
        if function.get("lens") != "null":
            continue
        hits = _unchecked_member_derefs(lines, function)
        if not hits:
            continue
        line = hits[0]
        _, labels = _function_score(lines, function)
        confidence = 0.82 if "death_callback" in labels else 0.6
        results.append(
            {
                "path": path,
                "line": line,
                "text": lines[line - 1].strip(),
                "cwes": ["CWE-476"],
                "confidence": confidence,
                "reason": "Member pointer dereferenced without a null check while sibling pointers in the same function are guarded.",
                "reviewed": True,
                "sourceRead": True,
                "lens": "null",
                "function": function["name"],
                "static": True,
            }
        )
    container_hits: list[tuple[float, dict[str, Any], int]] = []
    for function in _find_functions(lines):
        hits = _unchecked_container_access(lines, function)
        if not hits:
            continue
        score, _ = _function_score(lines, function)
        container_hits.append((score, function, hits[0]))
    container_hits.sort(key=lambda item: (-item[0], item[1]["start"]))
    for _, function, line in container_hits[:3]:
        results.append(
            {
                "path": path,
                "line": line,
                "text": lines[line - 1].strip(),
                "cwes": ["CWE-125", "CWE-129"],
                "confidence": 0.8,
                "reason": "Container indexed or front/back accessed without an emptiness check.",
                "reviewed": True,
                "sourceRead": True,
                "lens": "bounds",
                "function": function["name"],
                "static": True,
            }
        )
    results.sort(key=lambda item: -float(item.get("confidence", 0.5)))
    unique: list[dict[str, Any]] = []
    for item in results:
        existing = next(
            (other for other in unique if other["path"] == item["path"] and other["line"] == item["line"]),
            None,
        )
        if existing is not None:
            if item.get("static"):
                existing["static"] = True
            continue
        unique.append(item)
    return {
        "suspects": unique[:8],
        "sourceRead": [True for _ in unique[:8]],
        "audited": [
            {"name": item["name"], "start": item["start"], "end": item["end"], "lens": item.get("lens")}
            for item in functions
        ],
        "errors": errors,
    }


INVESTIGATOR_SYSTEM = """\
You are a read-only C/C++ security auditor. You are given one historical
OpenHarmony source file and its ancestor history ending at the target revision.
One real security defect was fixed later in this file. Find the exact line.

Method:
1. Start from trust boundaries, not from recently modified lines. Look for IPC
   OnRemoteRequest / Unmarshalling, MessageParcel::Read*, network/TLV parsers,
   media/image headers, file/path inputs, NAPI handlers, ioctl, or
   copy_from_user.
2. Trace forward: untrusted source -> validation/sanitizer -> dangerous sink
   (bounds read/write, integer arithmetic before allocation, lifetime/UAF,
   null dereference, missing permission check).
3. Check callers and callees before concluding. A length bound, null check,
   VerifyAccessToken, smart pointer, or safe API may already guard the path.
4. Do not assume a recently changed line is the defect. Do not invent a commit
   or a CWE. Use only source and ancestor history.
5. Missing-step defects are common. Report the line that uses the unvalidated
   value, calls the unguarded API, iterates or deletes without the right lock,
   returns without freeing, or dereferences a possibly-null result. For an
   uninitialized value, report the declaration or first use that should have
   been initialized.

The pre-survey below is a zero-token heuristic. It can be wrong. Use it to
choose where to read first, then verify the actual dataflow.

Available read-only tools (one per step):
{tools}

History tools are limited to {history_limit} calls. You do not need to trace
the introducing commit; a later stage does that.

Output exactly one JSON object per step:
{{"thought":"why (<=80 chars)","action":"tool name","args":{{...}}}}
When answering, action is "answer" and args has "findings":
{{"findings":[{{"path":"file","code":"exact source line","line":123,
"cwe":["CWE-123"],"confidence":0.0,"reason":"concrete reachable failure"}}]}}
At most two findings, highest confidence first. The code string must be copied
exactly from the file; the program anchors the line from the code.

CWE catalog:
{catalog}
"""

INVESTIGATOR_TASK = """\
Target file: {path}
This file contains one later-fixed security defect. History ends at this
revision.

{rank}

{survey}

Function index:
{outline}
"""

_HISTORY_TOOLS = frozenset({"file_history", "search_history", "show_commit", "blame"})
_FORCE_ANSWER = "Step budget exhausted. Answer now with your best two findings; use low confidence if uncertain."
_REPEATED = "That exact call was already made. Its result is above. Choose a different action or answer."
_EMPTY_ANSWER = "The answer had no usable finding. Copy an exact source line into code and try again."
_BAD_FORMAT = "The last step was not valid JSON. Output one JSON object only; keep thought short and avoid unescaped quotes."


def _compact(turns: list[tuple[str, str]]) -> bool:
    if sum(len(text) for _, text in turns) <= 300_000:
        return False
    observations = [index for index, (role, _) in enumerate(turns) if role == "user" and index > 0]
    keep = set(observations[-8:])
    changed = False
    for index in observations:
        role, text = turns[index]
        if index not in keep and len(text) > 600:
            turns[index] = (role, text[:600] + "\n... (older observation truncated)")
            changed = True
    return changed


async def investigate_saturn(
    client: LLMClient,
    repo: GitRepo,
    head: str,
    path: str,
    rank: dict[str, Any] | None,
    *,
    max_steps: int = 14,
    history_limit: int = 2,
    max_findings: int = 2,
    sample: int = 0,
    avoid: list[dict[str, Any]] | None = None,
    survey: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    toolbox = Toolbox(repo, head)
    content = repo.read_file(head, path) or ""
    outline = render_outline(path, content.splitlines())[:18_000]
    rank_text = (rank or {}).get("summary") or "No pre-survey available."
    if avoid:
        rank_text += "\n\nA previous independent pass proposed these lines. Re-check them, but also look for a different root cause if they are wrong:\n"
        for item in avoid[:2]:
            rank_text += f"- line {item.get('line')}: {str(item.get('text') or '')[:160]}\n"
    survey_text = "No independent survey candidates."
    if survey:
        survey_text = "Independent survey candidates (unverified; confirm or refute them against the source):\n"
        for item in survey[:3]:
            survey_text += (
                f"- line {item.get('line')}: {str(item.get('text') or '')[:180]} "
                f"(confidence {item.get('confidence', 0.5)}; {str(item.get('reason') or '')[:220]})\n"
            )
    system = INVESTIGATOR_SYSTEM.format(
        tools=TOOL_SPECS,
        history_limit=history_limit,
        catalog=render_catalog(),
    )
    task = INVESTIGATOR_TASK.format(path=path, rank=rank_text, survey=survey_text, outline=outline)
    turns: list[tuple[str, str]] = [("user", task)]
    transcript: list[dict[str, Any]] = []
    tools: Counter[str] = Counter()
    seen: set[str] = set()
    history_calls = 0
    format_failures = 0
    empty_answers = 0
    force_sent = False
    suspects: list[dict[str, Any]] = []
    finished = "failed"
    steps = 0

    for _ in range(max_steps + 2 + 2):
        forced = steps >= max_steps
        if forced and not force_sent:
            turns.append(("user", _FORCE_ANSWER))
            force_sent = True
        request = ChatRequest(
            messages=(Message("system", system), *[Message(role, text) for role, text in turns]),
            tag="saturn.investigate",
            thinking=False,
            sample=sample,
            max_tokens=4000,
        )
        try:
            data, _ = await client.chat_json(request)
        except Exception:
            format_failures += 1
            if format_failures >= 2:
                break
            turns.append(("user", _BAD_FORMAT))
            continue
        format_failures = 0
        action = str(data.get("action") or "").strip()
        args = data.get("args") if isinstance(data.get("args"), dict) else {}
        if action == "answer" and "findings" not in args and "findings" in data:
            args = {"findings": data["findings"]}
        turns.append(("assistant", json.dumps(data, ensure_ascii=False)))
        transcript.append({"action": action, "args": args})
        if action == "answer":
            suspects = _anchor_findings(toolbox, args.get("findings"), path, max_findings, transcript)
            if suspects or empty_answers >= 1:
                finished = "forced" if forced else "answered"
                break
            empty_answers += 1
            turns.append(("user", _EMPTY_ANSWER))
            continue
        if forced:
            turns.append(("user", "Answer now; only the answer action is accepted."))
            continue
        steps += 1
        tools[action] += 1
        key = json.dumps([action, args], ensure_ascii=False, sort_keys=True)
        if key in seen:
            observation = _REPEATED
        elif action in _HISTORY_TOOLS and history_calls >= history_limit:
            observation = "History-tool budget exhausted. Continue reading source and answer when ready."
        else:
            if action in _HISTORY_TOOLS:
                history_calls += 1
            seen.add(key)
            try:
                observation = toolbox.run(action, args)
            except ToolError as error:
                observation = f"Tool error: {error}"
        turns.append(("user", f"Observation:\n{observation}"))
        _compact(turns)

    return {
        "suspects": suspects,
        "sourceRead": [item.get("sourceRead", False) for item in suspects],
        "votes": [1 for _ in suspects],
        "steps": steps,
        "finished": [finished],
        "tools": dict(tools),
        "toolTrace": transcript[:80],
        "repeats": 0,
        "formatFailures": format_failures,
        "rank": {"functions": (rank or {}).get("functions", [])[:8], "regions": (rank or {}).get("regions", [])[:6]},
    }


SATURN_INVESTIGATOR_HINT = """\

额外检查点（Saturn 方法）：
1. 先看对外信任边界和最近未被检查的入口。
2. 对可疑点检查 caller/callee 是否已有长度、判空、权限、锁或生命周期保护。
3. 缺检查类缺陷答在“使用未校验值/调用未保护接口/遍历删除/返回未释放/解引用未判空”的那一行。
4. 不要因为某行最近改过就认定它是缺陷；不要编造提交或 CWE。
5. 小函数（尤其是 Get/Is/Check/Verify/Deinit/Remove/Parse/ClockTicks）经常藏缺检查，优先看预调查里的小函数列表。
"""


def _read_was_read(line: int, transcript: list[dict[str, Any]], path: str) -> bool:
    for step in transcript:
        if step.get("action") != "read_file":
            continue
        args = step.get("args") or {}
        if str(args.get("path") or "").strip("/") != path:
            continue
        try:
            start = max(int(args.get("start", 1)), 1)
            end = min(int(args.get("end", start + MAX_READ_LINES - 1)), start + MAX_READ_LINES - 1)
        except (TypeError, ValueError):
            continue
        if start <= line <= end:
            return True
    return False


async def investigate_with_hints(
    client: LLMClient,
    repo: GitRepo,
    head: str,
    path: str,
    rank: dict[str, Any] | None,
    *,
    max_steps: int = 12,
    runs: int = 1,
    thinking: bool = False,
    avoid: list[dict[str, Any]] | None = None,
    kb: list[dict[str, Any]] | None = None,
    kb_entries: list[dict[str, Any]] | None = None,
    region: dict[str, Any] | None = None,
    context: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Reuse ohagent's proven JSON investigator loop with rank hints injected."""
    import ohagent.discover.agent as discover

    hint = (rank or {}).get("summary") or "No pre-survey available."
    if region:
        hint += (
            f"\n\n本次调查区域：{path}:{region.get('start')}-{region.get('end')}。"
            "优先分析这个区域；允许读取区域外的调用方、被调用方和共享基础代码，"
            "但不要把其他区域当成你的目标。\n"
        )
    if context and isinstance(context.get("callers"), list):
        callers = context["callers"][:4]
        if callers:
            hint += (
                "\n\n跨文件调用点（零成本预调查，只用于理解调用关系；它们不是本次调查目标）：\n"
            )
            for caller in callers:
                hint += (
                    f"- {caller.get('path')}:{caller.get('line')}"
                    f" · {str(caller.get('symbol') or '')}"
                    f" · {str(caller.get('text') or '')[:180]}\n"
                )
                snippet = str(caller.get("snippet") or "").strip()
                if snippet:
                    hint += "\n".join("    " + line for line in snippet.splitlines()[:24]) + "\n"
            if context.get("truncated"):
                hint += "（调用点上下文已截断；需要更多上下文时请自行 read_file / search_code。）\n"
    if avoid:
        hint += "\n\n上一轮独立调查提出过这些位置，请先复核；如果它们不对，再找别的根因：\n"
        for item in avoid[:2]:
            hint += f"- 第 {item.get('line')} 行：{str(item.get('text') or '')[:160]}\n"
    if kb:
        hint += "\n\n历史修复知识库（仅来自题目版本之前的祖先提交，不是本题的 fix；只能作为模式参考）：\n"
        for item in kb[:8]:
            hint += (
                f"- {str(item.get('sha') or '')[:12]} {str(item.get('subject') or '')[:120]}"
                f" | {item.get('path')}:{item.get('line')}"
                f" | signals={','.join(str(value) for value in (item.get('signals') or []))}\n"
            )
            added = [str(value) for value in (item.get("new_text") or []) if str(value).strip()]
            if added:
                hint += "  added: " + " / ".join(added[:2])[:240] + "\n"
            cwes = item.get("cwes") or []
            if cwes:
                hint += "  cwe: " + ",".join(str(value) for value in cwes[:2]) + "\n"
            levels = item.get("levels")
            if isinstance(levels, dict):
                l1 = levels.get("L1") or {}
                l2 = levels.get("L2") or {}
                l3 = levels.get("L3") or {}
                hint += (
                    f"  L1={l1.get('path')}:{l1.get('line')}"
                    f" L2={','.join(str(value) for value in (l2.get('commits') or []))[:160]}"
                    f" L3={','.join(str(value) for value in (l3.get('cwes') or []))}\n"
                )
            patch = str(item.get("patch_preview") or "").strip()
            if patch:
                hint += "  patch:\n" + "\n".join(
                    "    " + line for line in patch.splitlines()[:6]
                ) + "\n"
        if any(item.get("oracle") for item in kb):
            hint += (
                "\nORACLE MODE: the entries above include benchmark labels. "
                "This run is for analysis only and is not a valid benchmark score.\n"
            )
    if kb_entries and not any(item.get("oracle") for item in (kb or [])):
        hint += "\n\n相关历史修复提交（仅祖先历史，供模式参考，不是本题答案）：\n"
        for entry in kb_entries[:5]:
            sites = entry.get("sites") if isinstance(entry.get("sites"), list) else []
            first = sites[0] if sites and isinstance(sites[0], dict) else {}
            location = ""
            if first.get("path"):
                lines = first.get("lines") if isinstance(first.get("lines"), list) else []
                location = f" | {first.get('path')}:{lines[0] if lines else '?'}"
            hint += (
                f"- {str(entry.get('sha') or '')[:12]} {str(entry.get('subject') or '')[:120]}"
                f" | signals={','.join(str(value) for value in (entry.get('signals') or []))}"
                f"{location}\n"
            )
    escaped = hint.replace("{", "{{").replace("}", "}}")
    old_task = discover._TASK
    old_system = discover._SYSTEM
    try:
        discover._TASK = old_task.replace(
            "{outline}",
            "{outline}\n\n零成本预调查（启发式，可能不准，先读这些位置再核实）：\n" + escaped,
        )
        discover._SYSTEM = old_system.replace(
            "CWE 候选表：\n{catalog}",
            "CWE 候选表：\n{catalog}\n" + SATURN_INVESTIGATOR_HINT,
        )
        found = await discover.investigate(
            client,
            repo,
            head,
            path,
            discover.AgentOptions(
                max_steps=max_steps,
                thinking=thinking,
                runs=runs,
                max_findings=2,
                history_limit=2,
            ),
        )
    finally:
        discover._TASK = old_task
        discover._SYSTEM = old_system
    suspects = []
    for index, item in enumerate(found.suspects[:4]):
        suspect = {
            "path": item.path,
            "line": item.line,
            "text": item.text,
            "function": item.function,
            "cwes": list(item.cwes),
            "confidence": item.confidence,
            "reason": item.reason,
            "reviewed": item.reviewed,
            "votes": found.votes[index] if index < len(found.votes) else 1,
        }
        suspect["sourceRead"] = _read_was_read(item.line, found.transcript, path)
        suspects.append(suspect)
    return {
        "suspects": suspects,
        "sourceRead": [item["sourceRead"] for item in suspects],
        "votes": list(found.votes[:4]),
        "steps": found.steps,
        "finished": found.finishes,
        "tools": dict(found.tools),
        "toolTrace": found.transcript[:80],
        "repeats": found.repeats,
        "formatFailures": found.format_failures,
    }


VERIFIER_SYSTEM = """\
Output JSON only. Do not write analysis, thoughts, markdown, or a preamble.
Your first character must be "{" and your last character must be "}".

You are an independent adversarial verifier. Your default hypothesis for the
candidate is SAFE / FALSE POSITIVE. Try to falsify the claim using only the
supplied historical source evidence.

Checklist:
1. Reachability: is the function reachable from an external trust boundary, or
   is it dead/test/internal-only code behind an unbypassable check?
2. Upstream guards: do callers or helpers already bound the length/index,
   check for null, verify the caller token/permission, hold the right lock, or
   keep the object alive?
3. API semantics: does memcpy_s, std::vector::at, Parcel::ReadBuffer, or an
   unsigned promotion already reject the bad value? Is the arithmetic promoted
   before multiplication?
4. Exact line/root cause: is the proposed line the actual root cause, or only a
   nearby symptom? For a missing check, the correct line is the use/call/loop/
   return that lacks the check.

Return exactly one JSON object:
{"verdict":"confirmed|false_positive|needs_context","reason":"short concrete reason",
"corrected_line":123,"corrected_code":"exact source line or empty",
"cwe":["CWE-123"],"confidence":0.0}

Use confirmed only when reachability + a missing guard + concrete impact are
proven by the evidence. Use false_positive when the evidence refutes the claim.
Use needs_context when a critical caller cannot be resolved from the supplied
evidence; do not use false_positive merely because proof is incomplete.
This benchmark file is known to contain one real defect. Do not reject a
candidate solely because the input is not proven attacker-controlled; use
needs_context for that. Use false_positive only when a concrete guard, safe
API, or unreachable path in the supplied evidence refutes the claim.
"""


def _grep_callers(repo: GitRepo, head: str, name: str) -> str:
    short = name.split("::")[-1]
    if len(short) < 5 or short in ("Process", "Handle", "Update", "Get", "Set", "Init"):
        return ""
    code, out, _ = repo.try_run(
        "grep", "-n", "-I", "-m", "3", "-E", "-e", rf"\b{re.escape(short)}\s*\(",
        head, "--", "*.c", "*.cc", "*.cpp", "*.cxx", "*.h", "*.hh", "*.hpp",
    )
    if code != 0 or not out:
        return ""
    lines = out.splitlines()
    return "\n".join(lines[:18])


def verifier_evidence(
    repo: GitRepo,
    head: str,
    path: str,
    suspect: dict[str, Any],
    rank: dict[str, Any] | None,
) -> str:
    lines = _read_lines(repo, head, path)
    line = int(suspect["line"])
    start = max(1, line - MAX_VERIFIER_WINDOW)
    end = min(len(lines), line + MAX_VERIFIER_WINDOW)
    window = "\n".join(f"{number:>6}| {lines[number - 1]}" for number in range(start, end + 1))
    function = function_at(lines, line)
    function_text = ""
    if function:
        function_text = f"\nEnclosing function: {function['name']} lines {function['start']}-{function['end']}\n"
        if function["end"] - function["start"] <= 180:
            function_text += "\n".join(
                f"{number:>6}| {lines[number - 1]}" for number in range(function["start"], function["end"] + 1)
            )
    auth_lines = []
    for number, text in enumerate(lines, 1):
        if re.search(r"\b(?:GetCallingTokenID|GetCallingUid|GetCallingPid|VerifyAccessToken|CheckPermission|VerifyPermission|IsSystemAppCall|IsSACall|IsShellCall)\b", text):
            auth_lines.append(f"{number:>6}| {text.strip()}")
        if len(auth_lines) >= 12:
            break
    callers = _grep_callers(repo, head, function["name"]) if function else ""
    hot = ""
    if rank:
        hot = "\n".join(
            f"- {item['line']}: {item['text']}" for item in (rank.get("hotLines") or [])[:10]
        )
    evidence = f"""\
Candidate: {path}:{line}
Code: {suspect.get('text', '')}
Reason: {suspect.get('reason', '')}
CWEs: {', '.join(suspect.get('cwes', []))}
Confidence: {suspect.get('confidence', 0.5)}

Source window ({start}-{end}):
{window}
{function_text}
Same-file caller/permission checks:
{chr(10).join(auth_lines) or '(none found)'}

Cross-file call sites (bounded):
{callers or '(none found or too generic)'}

Pre-survey hot lines:
{hot or '(none)'}
"""
    return evidence[:MAX_EVIDENCE_CHARS]


def alternate_candidates(
    lines: list[str],
    suspect: dict[str, Any],
    function: dict[str, Any] | None,
) -> list[int]:
    """Pick one nearby guard/dispatch line as a second location guess."""
    line = int(suspect["line"])
    pool: set[int] = set()
    if function:
        for offset in range(0, 6):
            pool.add(int(function["start"]) + offset)
    for delta in (-4, -3, -2, -1, 1, 2, 3, 4):
        pool.add(line + delta)
    for back in range(1, 8):
        index = line - back
        if 1 <= index <= len(lines):
            text = lines[index - 1]
            if "[" in text and ("](" in text or "std::function" in text or "= [" in text):
                pool.add(index)
    scored: list[tuple[float, int]] = []
    for number in pool:
        if number == line or not 1 <= number <= len(lines):
            continue
        text = lines[number - 1].strip()
        if not text or text.startswith(("//", "*")) or text in ("{", "}", "};"):
            continue
        score, labels = _line_score(text)
        if any(
            label in labels
            for label in ("control", "pointer_use", "auth_check", "subscript", "string_slice", "deinit", "guard")
        ):
            score += 1.0
        if "std::function" in text or ("[" in text and "](" in text):
            score += 1.5
        if "make_shared" in text or "make_unique" in text:
            score += 1.0
        if "PostSyncTask" in text or "PostTask" in text:
            score -= 0.5
        score -= abs(number - line) * 0.15
        scored.append((score, number))
    scored.sort(key=lambda item: (-item[0], abs(item[1] - line)))
    return [number for _, number in scored[:2]]


async def verify_suspects(
    client: LLMClient,
    repo: GitRepo,
    head: str,
    path: str,
    suspects: list[dict[str, Any]],
    rank: dict[str, Any] | None,
) -> dict[str, Any]:
    lines = _read_lines(repo, head, path)
    verdicts = []
    candidates = suspects[:4]
    for suspect in candidates:
        evidence = verifier_evidence(repo, head, path, suspect, rank)
        request = ChatRequest(
            messages=(
                Message("system", VERIFIER_SYSTEM),
                Message(
                    "user",
                    f"Target: {path}\nCandidate line: {suspect['line']}\n\n{evidence}",
                ),
            ),
            tag="saturn.verify",
            json_mode=True,
            thinking=False,
            max_tokens=6000,
        )
        try:
            answer, _ = await _chat_json_robust(client, request)
        except Exception:
            verdicts.append(
                {
                    "verdict": "needs_context",
                    "reason": "verifier request failed",
                    "confidence": suspect.get("confidence", 0.5),
                    "corrected": None,
                    "cwes": suspect.get("cwes", []),
                    "falsePositiveKind": None,
                }
            )
            continue
        verdict = str(answer.get("verdict") or "needs_context").strip().lower()
        if verdict not in ("confirmed", "false_positive", "needs_context"):
            verdict = "needs_context"
        reason_text = str(answer.get("reason") or "").strip()[:1200]
        false_positive_kind = None
        if verdict == "false_positive":
            if re.search(
                r"(?:CheckParam|CheckIsSystemApp|VerifyAccessToken|CheckPermission|VerifyPermission|IsSystemAppCall|IsSACall|already\s+(?:checks|calls|validates)|nullptr|bound\s+check|length\s+check|guard|safe\s+API)",
                reason_text,
                re.I,
            ):
                false_positive_kind = "guard"
            else:
                false_positive_kind = "unproven"
        corrected = None
        corrected_code = answer.get("corrected_code")
        if isinstance(corrected_code, str) and corrected_code.strip():
            hint = answer.get("corrected_line")
            anchor = find_line(
                lines,
                corrected_code,
                hint=hint if isinstance(hint, int) and not isinstance(hint, bool) else None,
            )
            if anchor is not None:
                corrected = {
                    "line": anchor.line,
                    "text": lines[anchor.line - 1],
                }
        cwes = suspect.get("cwes", [])
        raw_cwes = answer.get("cwe") if isinstance(answer.get("cwe"), list) else []
        normalized = []
        for value in raw_cwes:
            if isinstance(value, (str, int)) and not isinstance(value, bool):
                item = normalize_cwe(value)
                if item and item not in normalized:
                    normalized.append(item)
        if normalized:
            cwes = normalized[:2]
        confidence = answer.get("confidence")
        verdicts.append(
            {
                "verdict": verdict,
                "reason": reason_text,
                "confidence": max(0.0, min(float(confidence), 1.0))
                if isinstance(confidence, (int, float)) and not isinstance(confidence, bool)
                else suspect.get("confidence", 0.5),
                "corrected": corrected,
                "cwes": cwes,
                "falsePositiveKind": false_positive_kind,
            }
        )

    selected = []
    for suspect, verdict in zip(candidates, verdicts):
        item = dict(suspect)
        item["cwes"] = verdict["cwes"]
        if verdict["corrected"] and verdict["verdict"] == "confirmed":
            item["line"] = verdict["corrected"]["line"]
            item["text"] = verdict["corrected"]["text"]
        item["verifier"] = {
            "verdict": verdict["verdict"],
            "reason": verdict["reason"],
            "confidence": verdict["confidence"],
            "falsePositiveKind": verdict.get("falsePositiveKind"),
        }
        selected.append(item)

    rank_order = {"confirmed": 0, "needs_context": 1, "false_positive": 2}
    selected.sort(key=lambda item: (-int(item.get("votes", 0) or 0), rank_order.get(item["verifier"]["verdict"], 1), -float(item.get("confidence", 0.5))))
    proven = [
        item
        for item in selected
        if item["verifier"]["verdict"] in ("confirmed", "needs_context") or int(item.get("votes", 0) or 0) >= 2
    ]
    if proven:
        static_proven = [item for item in proven if item.get("static")]
        kept = []
        for item in [*proven[:2], *static_proven[:2]]:
            if any(other["path"] == item["path"] and other["line"] == item["line"] for other in kept):
                continue
            kept.append(item)
        kept = kept[:4]
    else:
        # The benchmark target is known to contain a defect. When the verifier
        # refutes every candidate it has no positive evidence either; keep the
        # investigator's top two so the tracer still sees the original ranking.
        kept = candidates[:2]
    alternates = []
    for kept_item in kept:
        function = function_at(lines, int(kept_item["line"]))
        for number in alternate_candidates(lines, kept_item, function)[:1]:
            item = dict(kept_item)
            item["line"] = number
            item["text"] = lines[number - 1]
            item["confidence"] = max(0.0, min(float(item.get("confidence", 0.5)) - 0.15, 0.95))
            item["reason"] = f"Nearby guard/dispatch line for: {item.get('reason', '')}"[:1200]
            item["sourceLine"] = int(kept_item["line"])
            item["verifier"] = {
                "verdict": "alternate",
                "reason": "Second allowed location near the candidate; may be the missing-check or dispatch site.",
                "confidence": item["confidence"],
            }
            alternates.append(item)

    needs_second = not any(item["verifier"]["verdict"] == "confirmed" for item in kept)
    return {
        "suspects": kept,
        "alternates": alternates,
        "verdicts": verdicts,
        "sourceRead": [item.get("sourceRead", True) for item in kept],
        "needsSecondPass": needs_second,
        "summary": [
            {
                "line": item["line"],
                "verdict": item["verifier"]["verdict"],
                "reason": item["verifier"]["reason"][:240],
                "falsePositiveKind": item["verifier"].get("falsePositiveKind"),
            }
            for item in kept
        ],
    }
