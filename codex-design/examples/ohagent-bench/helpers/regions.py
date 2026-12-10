"""Repository-to-region partitioning for the repo-scan mode.

Regions are non-overlapping source ranges. Investigators may read shared
helpers outside their region, but each region is the only *target* for that
investigation, which keeps duplicate analysis bounded.

The partitioner deliberately does three things beyond a plain function split:

* oversized functions are cut at blank/statement/brace boundaries;
* small gaps between functions are absorbed, while large gaps become their own
  block region so top-level code is not silently skipped;
* each selected region gets a bounded, zero-token caller/reference context pack
  gathered with ``git grep``. This gives source-to-sink investigations a small
  amount of cross-file evidence without asking every investigator to rediscover
  the same callers.
"""

from __future__ import annotations

import re
from collections import Counter
from pathlib import Path
from typing import Any

from ohagent.discover.outline import FunctionEntry, outline
from ohagent.gitx import GitRepo

SOURCE_SUFFIXES = (".c", ".cc", ".cpp", ".cxx", ".h", ".hh", ".hpp")
SOURCE_GLOBS = ("*.c", "*.cc", "*.cpp", "*.cxx", "*.h", "*.hh", "*.hpp")
EXCLUDED_PARTS = {
    ".git",
    "test",
    "tests",
    "unittest",
    "unittests",
    "fuzz",
    "fuzzer",
    "third_party",
    "third-party",
    "vendor",
    "build",
    "out",
    "docs",
    "doc",
    "examples",
}

PATH_HINTS = (
    ("ipc", 2.0),
    ("parcel", 2.0),
    ("stub", 2.5),
    ("service", 1.5),
    ("server", 1.5),
    ("parser", 2.0),
    ("parse", 1.5),
    ("json", 1.5),
    ("media", 1.0),
    ("image", 1.0),
    ("softbus", 1.5),
    ("token", 1.5),
    ("permission", 1.5),
    ("napi", 1.0),
)

SENSITIVE = (
    r"\b(?:OnRemoteRequest|Unmarshalling|Read(?:U?[Ii]nt\d*|Buffer|RawData|String|Parcelable))\b",
    r"\b(?:memcpy|memmove|strcpy|strcat|sprintf|snprintf)\b",
    r"\b(?:GetCallingTokenID|GetCallingUid|VerifyAccessToken|CheckPermission|IsSystemAppCall)\b",
    r"\b(?:lock_guard|unique_lock|Mutex|pthread_mutex|std::mutex)\b",
    r"\b(?:JSON_Parse|cJSON|json::parse|GetObjectItem)\b",
    r"\b(?:new\s|malloc|calloc|realloc|make_shared|make_unique)\b",
    r"(?:->|\.release\(|\.reset\(|delete\s|free\s*\()",
    r"(?:\[[^\]]+\]|\.front\(|\.back\(|\.at\()",
    r"\b(?:Parse|Unpack|Decode|Deserialize|Recv|Receive|Handle)\w*\s*\(",
)

COMPILED_SENSITIVE = tuple(re.compile(pattern, re.IGNORECASE) for pattern in SENSITIVE)
CALL = re.compile(r"\b([A-Za-z_]\w*(?:::\w+)?)\s*\(")
CALL_KEYWORDS = frozenset(
    {
        "if",
        "for",
        "while",
        "switch",
        "return",
        "sizeof",
        "defined",
        "catch",
        "static_cast",
        "reinterpret_cast",
        "const_cast",
        "dynamic_cast",
    }
)

KIND_BONUS = {
    "function": 1.0,
    "function-part": 0.8,
    "mixed": 0.8,
    "block": 0.3,
    "preamble": 0.0,
}
FUNCTION_KINDS = frozenset({"function", "function-part", "mixed"})


def _is_source(path: str) -> bool:
    parts = {part.lower() for part in Path(path).parts}
    return path.lower().endswith(SOURCE_SUFFIXES) and not (parts & EXCLUDED_PARTS)


def _path_score(path: str) -> float:
    lowered = path.lower()
    return sum(weight for needle, weight in PATH_HINTS if needle in lowered)


def _sensitive_hits(text: str) -> int:
    return sum(1 for pattern in COMPILED_SENSITIVE if pattern.search(text))


def _clamp(value: int, low: int, high: int) -> int:
    return max(low, min(high, value))


def _unique_functions(functions: list[FunctionEntry]) -> list[FunctionEntry]:
    seen: set[tuple[str, int, int]] = set()
    unique: list[FunctionEntry] = []
    for function in functions:
        key = (function.name, function.start, function.end)
        if key in seen:
            continue
        seen.add(key)
        unique.append(function)
    return unique


def _split_span(lines: list[str], start: int, end: int, max_lines: int) -> list[tuple[int, int]]:
    """Split a long span near a blank line, closing brace, or statement end."""
    if end - start + 1 <= max_lines:
        return [(start, end)]
    chunks: list[tuple[int, int]] = []
    cursor = start
    while end - cursor + 1 > max_lines:
        target = cursor + max_lines - 1
        floor = cursor + max(10, max_lines // 2)
        cut = target
        for position in range(target, floor - 1, -1):
            text = lines[position - 1]
            stripped = text.strip()
            if not stripped or text.startswith("}") or stripped.endswith(";") or stripped.endswith("}"):
                cut = position
                break
        if cut <= cursor:
            cut = target
        chunks.append((cursor, cut))
        cursor = cut + 1
    chunks.append((cursor, end))
    return chunks


def _call_names(text: str) -> list[str]:
    names: list[str] = []
    for match in CALL.finditer(text):
        name = match.group(1)
        if name.split("::")[-1] in CALL_KEYWORDS:
            continue
        if name not in names:
            names.append(name)
    return names


def _region_record(
    path: str,
    lines: list[str],
    functions: list[FunctionEntry],
    start: int,
    end: int,
    priority_hint: float,
    *,
    kind: str,
    symbol: str,
    part: int = 0,
    parts: int = 1,
) -> dict[str, Any]:
    text = "\n".join(lines[start - 1 : end])
    hits = _sensitive_hits(text)
    line_count = max(1, end - start + 1)
    functions = _unique_functions(functions)
    function_count = len(functions)
    priority = round(
        priority_hint
        + hits * 1.2
        + function_count * 1.5
        + min(line_count / 100, 5)
        + KIND_BONUS.get(kind, 0.0),
        3,
    )
    steps = _clamp(
        12 + hits * 2 + function_count * 2 + (2 if kind == "function-part" else 0),
        12,
        40,
    )
    record: dict[str, Any] = {
        "path": path,
        "start": start,
        "end": end,
        "lines": line_count,
        "kind": kind,
        "symbol": symbol,
        "functions": [item.name for item in functions],
        "sensitiveHits": hits,
        "priority": priority,
        "steps": steps,
        "reason": f"{kind} · {function_count} functions, {line_count} lines, {hits} sensitive patterns",
    }
    if parts > 1:
        record["part"] = part
        record["parts"] = parts
    return record


def _unit(
    kind: str,
    start: int,
    end: int,
    functions: list[FunctionEntry],
    symbol: str,
    *,
    part: int = 0,
    parts: int = 1,
    locked: bool = False,
) -> dict[str, Any]:
    return {
        "kind": kind,
        "start": start,
        "end": end,
        "functions": functions,
        "symbol": symbol,
        "part": part,
        "parts": parts,
        "locked": locked,
    }


def _file_units(
    lines: list[str],
    *,
    max_region_lines: int,
    max_functions: int,
) -> list[dict[str, Any]]:
    functions = sorted(outline(lines), key=lambda item: (item.start, item.end))
    gap_min = max(12, max_region_lines // 8)

    if not functions:
        chunks = _split_span(lines, 1, len(lines), max_region_lines)
        return [
            _unit("block", start, end, [], "", part=index, parts=len(chunks), locked=True)
            for index, (start, end) in enumerate(chunks, start=1)
        ]

    units: list[dict[str, Any]] = []
    first = functions[0]
    attach_preamble = first.start > 1 and first.start - 1 < gap_min
    if first.start > 1 and not attach_preamble:
        units.append(_unit("preamble", 1, first.start - 1, [], "preamble"))

    for index, function in enumerate(functions):
        start = 1 if index == 0 and attach_preamble else function.start
        if function.end - start + 1 > max_region_lines:
            chunks = _split_span(lines, start, function.end, max_region_lines)
            for part, (chunk_start, chunk_end) in enumerate(chunks, start=1):
                units.append(
                    _unit(
                        "function-part",
                        chunk_start,
                        chunk_end,
                        [function],
                        function.name,
                        part=part,
                        parts=len(chunks),
                        locked=True,
                    )
                )
        else:
            units.append(_unit("function", start, function.end, [function], function.name))

    # Cover gaps: absorb small ones into the next unit, keep large ones as blocks.
    covered: list[dict[str, Any]] = []
    cursor = 1
    for unit in units:
        if unit["start"] > cursor:
            gap_start = cursor
            gap_end = unit["start"] - 1
            if gap_end - gap_start + 1 >= gap_min:
                covered.append(_unit("block", gap_start, gap_end, [], "gap"))
            else:
                unit["start"] = gap_start
        covered.append(unit)
        cursor = unit["end"] + 1

    if cursor <= len(lines):
        tail = len(lines) - cursor + 1
        if covered and tail < gap_min and covered[-1]["end"] - covered[-1]["start"] + 1 + tail <= max_region_lines:
            covered[-1]["end"] = len(lines)
        else:
            covered.append(_unit("block", cursor, len(lines), [], "tail"))

    # Merge adjacent function units when the combined span stays bounded.
    merged: list[dict[str, Any]] = []
    for unit in covered:
        previous = merged[-1] if merged else None
        if (
            previous
            and not previous.get("locked")
            and not unit.get("locked")
            and previous["kind"] in FUNCTION_KINDS
            and unit["kind"] in FUNCTION_KINDS
            and unit["end"] - previous["start"] + 1 <= max_region_lines
            and len(previous["functions"]) + len(unit["functions"]) <= max_functions
        ):
            previous["end"] = unit["end"]
            previous["functions"].extend(unit["functions"])
            previous["kind"] = "mixed"
            names = [item.name for item in _unique_functions(previous["functions"])]
            previous["symbol"] = ", ".join(names[:3])
            continue
        merged.append(unit)
    return merged


def _file_regions(
    repo: GitRepo,
    rev: str,
    path: str,
    *,
    max_region_lines: int,
    max_functions: int,
) -> list[dict[str, Any]]:
    content = repo.read_file(rev, path)
    if content is None:
        return []
    lines = content.splitlines()
    if not lines:
        return []
    units = _file_units(lines, max_region_lines=max_region_lines, max_functions=max_functions)
    records: list[dict[str, Any]] = []
    for unit in units:
        records.append(
            _region_record(
                path,
                lines,
                unit["functions"],
                unit["start"],
                unit["end"],
                _path_score(path),
                kind=unit["kind"],
                symbol=unit["symbol"],
                part=unit.get("part", 0),
                parts=unit.get("parts", 1),
            )
        )
    return records


def _caller_context(
    repo: GitRepo,
    rev: str,
    path: str,
    region: dict[str, Any],
    *,
    max_refs: int,
    context_lines: int,
    max_chars: int,
) -> dict[str, Any]:
    """Collect a bounded set of external references to this region's symbols."""
    if max_refs <= 0:
        return {}
    names = list(region.get("functions") or [])
    names = names[:2]
    if not names:
        return {}

    refs: list[dict[str, Any]] = []
    seen: set[tuple[str, int]] = set()
    chars = 0
    truncated = False
    for name in names:
        pattern = rf"\b{re.escape(name)}\s*\("
        code, output, _ = repo.try_run(
            "grep",
            "-n",
            "-I",
            "-E",
            "-e",
            pattern,
            rev,
            "--",
            *SOURCE_GLOBS,
        )
        if code not in (0, 1):
            continue
        for raw in output.splitlines():
            match = re.match(r"^[0-9a-f]{40}:(.*):(\d+):(.*)$", raw)
            if not match:
                continue
            ref_path = match.group(1)
            ref_line = int(match.group(2))
            text = match.group(3).strip()
            if ref_path == path or not _is_source(ref_path):
                continue
            key = (ref_path, ref_line)
            if key in seen:
                continue
            seen.add(key)
            content = repo.read_file(rev, ref_path)
            if content is None:
                continue
            ref_lines = content.splitlines()
            if not 1 <= ref_line <= len(ref_lines):
                continue
            start = max(1, ref_line - context_lines)
            end = min(len(ref_lines), ref_line + context_lines)
            snippet = "\n".join(f"{number:>6}| {ref_lines[number - 1]}" for number in range(start, end + 1))
            if chars + len(snippet) > max_chars:
                snippet = snippet[: max(0, max_chars - chars)]
                truncated = True
            refs.append(
                {
                    "path": ref_path,
                    "line": ref_line,
                    "symbol": name,
                    "text": text[:200],
                    "snippet": snippet,
                }
            )
            chars += len(snippet)
            if len(refs) >= max_refs or chars >= max_chars:
                truncated = True
                break
        if len(refs) >= max_refs or chars >= max_chars:
            break

    if not refs:
        return {}
    return {"symbols": names, "callers": refs, "truncated": truncated}


def build_regions(
    repo: GitRepo,
    rev: str,
    *,
    max_regions: int = 24,
    max_files: int = 200,
    max_investigators: int = 2,
    max_region_lines: int = 500,
    max_functions: int = 8,
    max_regions_per_file: int = 3,
    min_priority: float = 0.0,
    context_refs: int = 3,
    context_lines: int = 10,
    max_context_chars: int = 8000,
    only_paths: list[str] | None = None,
) -> dict[str, Any]:
    """Rank source files and split them into non-overlapping investigation regions."""
    files = [path for path in repo.list_files(rev) if _is_source(path)]
    if only_paths:
        allowed = {str(path).strip().lstrip("./") for path in only_paths if str(path).strip()}
        files = [path for path in files if path in allowed]
    files.sort(key=lambda path: (-_path_score(path), path))
    files = files[: max(1, max_files)]

    regions: list[dict[str, Any]] = []
    for path in files:
        regions.extend(
            _file_regions(
                repo,
                rev,
                path,
                max_region_lines=max(80, max_region_lines),
                max_functions=max(1, max_functions),
            )
        )

    seen: set[tuple[str, int, int]] = set()
    unique: list[dict[str, Any]] = []
    for region in regions:
        key = (region["path"], region["start"], region["end"])
        if key in seen:
            continue
        seen.add(key)
        unique.append(region)
    regions = unique
    regions.sort(key=lambda item: (-float(item["priority"]), item["path"], item["start"]))

    eligible = [region for region in regions if float(region["priority"]) >= min_priority] or regions
    limit = max(1, max_regions)
    cap = max(1, max_regions_per_file)
    selected: list[dict[str, Any]] = []
    overflow: list[dict[str, Any]] = []
    per_file: Counter[str] = Counter()
    for region in eligible:
        if per_file[region["path"]] >= cap:
            overflow.append(region)
            continue
        selected.append(region)
        per_file[region["path"]] += 1
        if len(selected) >= limit:
            break
    if len(selected) < limit:
        for region in overflow:
            if len(selected) >= limit:
                break
            selected.append(region)
    selected.sort(key=lambda item: (-float(item["priority"]), item["path"], item["start"]))

    for index, region in enumerate(selected, start=1):
        region["key"] = f"r{index:03d}"
        region["runs"] = min(max(1, max_investigators), 2 if float(region["priority"]) >= 8 else 1)
        if context_refs > 0:
            region["context"] = _caller_context(
                repo,
                rev,
                region["path"],
                region,
                max_refs=context_refs,
                context_lines=max(0, context_lines),
                max_chars=max(1000, max_context_chars),
            )

    selected_files = Counter(region["path"] for region in selected)
    return {
        "head": rev,
        "scannedFiles": len(files),
        "candidateRegions": len(regions),
        "regions": selected,
        "omittedRegions": max(0, len(eligible) - len(selected)),
        "fileSummary": [
            {"path": path, "regions": count}
            for path, count in selected_files.most_common()
        ],
    }
