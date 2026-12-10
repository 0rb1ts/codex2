"""Run one blind ohagent benchmark stage from a Codex Design step."""

from __future__ import annotations

import asyncio
import json
import os
import sys
import tomllib
from dataclasses import asdict
from pathlib import Path

from ohagent.config import ProviderConfig, Settings
from ohagent.cwe import normalize_cwe
from ohagent.discover.agent import AgentOptions, investigate
from ohagent.discover.outline import render_outline
from ohagent.discover.tools import MAX_READ_LINES, Toolbox, ToolError
from ohagent.gitx import GitRepo
from ohagent.llm import ChatRequest, LLMClient, Message
from ohagent.llm.jsonx import parse_json_object
from ohagent.models import LineRange, Origin
from ohagent.source import find_line
from ohagent.trace.introducer import TraceOptions, trace_introducer

from responses import ResponsesTransport
from kb import build_fix_kb, build_history_kb, build_oracle_kb
from regions import build_regions
from saturn import audit_functions, investigate_with_hints, rank_surface, survey_functions, survey_lenses, verify_suspects


def source_was_read(suspect: dict, trace: list[dict]) -> bool:
    for step in trace:
        if step.get("action") != "read_file":
            continue
        args = step.get("args") or {}
        if str(args.get("path") or "").strip("/") != suspect["path"]:
            continue
        try:
            start = max(int(args.get("start", 1)), 1)
            end = min(int(args.get("end", start + MAX_READ_LINES - 1)), start + MAX_READ_LINES - 1)
        except (TypeError, ValueError):
            continue
        if start <= suspect["line"] <= end:
            return True
    return False


def source_evidence(repo: GitRepo, head: str, path: str, found: dict) -> str:
    toolbox = Toolbox(repo, head)
    passages = []
    seen = set()
    for step in reversed(found.get("toolTrace", [])):
        if step.get("action") != "read_file":
            continue
        args = step.get("args") or {}
        if str(args.get("path") or "").strip("/") != path:
            continue
        identity = json.dumps(args, sort_keys=True, ensure_ascii=False)
        if identity in seen:
            continue
        seen.add(identity)
        try:
            passages.append(toolbox.run("read_file", args)[:4000])
        except ToolError:
            continue
        if len(passages) == 4:
            break
    for suspect in found.get("suspects", [])[:2]:
        if not any(f"{suspect['line']:>6}| {suspect['text']}" in passage for passage in passages):
            start = max(1, suspect["line"] - 22)
            passages.append(toolbox.run("read_file", {"path": path, "start": start, "end": suspect["line"] + 22})[:4000])
    if not passages:
        passages.append(toolbox.run("read_file", {"path": path, "start": 1, "end": 120})[:4000])
    outline = render_outline(path, (repo.read_file(head, path) or "").splitlines())[:5000]
    return f"Function index:\n{outline}\n\nSource observations:\n" + "\n\n".join(reversed(passages))


def anchored_suspects(repo: GitRepo, head: str, path: str, raw: object, evidence: str) -> list[dict]:
    lines = (repo.read_file(head, path) or "").splitlines()
    suspects = []
    for item in raw[:2] if isinstance(raw, list) else []:
        if not isinstance(item, dict) or item.get("path", path) != path:
            continue
        code = item.get("code")
        if not isinstance(code, str) or not code.strip():
            continue
        hint = item.get("line")
        anchor = find_line(lines, code, hint=hint if isinstance(hint, int) else None)
        if anchor is None:
            continue
        cwes = []
        for value in item.get("cwe", []) if isinstance(item.get("cwe"), list) else [item.get("cwe")]:
            normalized = normalize_cwe(value) if isinstance(value, (str, int)) else None
            if normalized and normalized not in cwes:
                cwes.append(normalized)
        confidence = item.get("confidence", 0.5)
        suspects.append({
            "path": path, "line": anchor.line, "text": lines[anchor.line - 1],
            "cwes": cwes[:2], "confidence": max(0.0, min(float(confidence), 1.0)) if isinstance(confidence, (int, float)) else 0.5,
            "reason": str(item.get("reason") or "").strip(), "reviewed": True,
            "sourceRead": f"{anchor.line:>6}| {lines[anchor.line - 1]}" in evidence,
        })
    return suspects


async def synthesize(client: LLMClient, repo: GitRepo, head: str, path: str, found: dict) -> dict:
    evidence = source_evidence(repo, head, path, found)
    proposals = [{"line": item["line"], "reason": item["reason"]} for item in found.get("suspects", [])[:2]]
    request = ChatRequest(
        messages=(
            Message("system", "You audit a historical C/C++ source file. The evidence below ends at the given revision. Do not infer future fixes or use external information. Decide now from the provided source; do not request tools or write analysis. Return only JSON: {\"findings\":[{\"path\":\"file\",\"line\":1,\"code\":\"exact single source line\",\"reason\":\"concrete reachable failure\",\"cwe\":[\"CWE-123\"],\"confidence\":0.5}]}. Give at most two ranked findings; use an empty array if the evidence is insufficient."),
            Message("user", f"Target: {path}\nEarlier proposals (unverified): {json.dumps(proposals, ensure_ascii=False)}\n\n{evidence}"),
        ),
        tag="discover.synthesis",
        json_mode=True,
        thinking=False,
        max_tokens=3500,
    )
    response = await client.chat(request)
    try:
        answer = parse_json_object(response.content)
    except ValueError:
        answer = {"findings": []}
    suspects = anchored_suspects(repo, head, path, answer.get("findings"), evidence)
    return {"suspects": suspects, "sourceRead": [item.pop("sourceRead") for item in suspects], "finished": ["synthesized" if suspects else "failed"], "usage": usage_of(client), "evidenceChars": len(evidence)}


def client_for(data: dict) -> tuple[LLMClient, ResponsesTransport]:
    config_path = Path(os.environ.get("CODEX2_CONFIG", "~/.codex2/config.toml")).expanduser()
    config = tomllib.loads(config_path.read_text(encoding="utf-8"))
    provider_name = data.get("provider", config.get("model_provider", "SELF"))
    entry = config["model_providers"][provider_name]
    if entry.get("wire_api") != "responses":
        raise ValueError("The selected provider must support the Responses API")
    provider = ProviderConfig(
        name=provider_name,
        api_key=entry["experimental_bearer_token"],
        base_url=entry["base_url"],
        model=data.get("model") or config["model"],
    )
    settings = Settings(
        primary=provider,
        fallback=None,
        data_dir=Path(data["data_dir"]),
        repos_dir=Path(data["directory"]).parent,
        max_concurrency=3,
        request_timeout_s=120,
        max_retries=2,
    )
    transport = ResponsesTransport(settings.request_timeout_s)
    return LLMClient(settings, transport=transport), transport


def usage_of(client: LLMClient) -> dict:
    stages = [stage.to_dict() for stage in client.ledger.stages().values()]
    return {
        "calls": sum(stage["calls"] for stage in stages),
        "cacheHits": sum(stage["cache_hits"] for stage in stages),
        "inputTokens": sum(stage["prompt_tokens"] for stage in stages),
        "cachedInputTokens": sum(stage["prompt_cache_hit_tokens"] for stage in stages),
        "outputTokens": sum(stage["completion_tokens"] for stage in stages),
        "reasoningTokens": sum(stage["reasoning_tokens"] for stage in stages),
    }


async def execute(data: dict) -> dict:
    repo = GitRepo(data["directory"])
    if data.get("scan") or data["stage"] == "scan-regions":
        head = repo.rev_parse(data["head"])
    else:
        head = repo.rev_parse("HEAD")
        if head != repo.rev_parse(data["head"]):
            raise ValueError("Historical repository changed")
    if repo.is_shallow():
        raise ValueError("Historical repository has incomplete ancestry")
    if data["stage"] == "scan-regions":
        return build_regions(
            repo,
            head,
            max_regions=int(data.get("maxRegions") or 24),
            max_files=int(data.get("maxFiles") or 200),
            max_investigators=int(data.get("maxInvestigators") or 2),
            max_region_lines=int(data.get("maxRegionLines") or 500),
            max_functions=int(data.get("maxFunctions") or 8),
            max_regions_per_file=int(data.get("maxRegionsPerFile") or 3),
            min_priority=float(data.get("minPriority") or 0.0),
            context_refs=int(data.get("contextRefs") if data.get("contextRefs") is not None else 3),
            context_lines=int(data.get("contextLines") if data.get("contextLines") is not None else 10),
            max_context_chars=int(data.get("maxContextChars") or 8000),
            only_paths=data.get("paths") if isinstance(data.get("paths"), list) else None,
        )
    if repo.read_file(head, data["path"]) is None:
        raise ValueError("Target source file is unavailable")
    if data["stage"] == "rank":
        return rank_surface(repo, head, data["path"], region=data.get("region"))
    if data["stage"] == "kb":
        since = str(data.get("since") or "").strip() or None
        if data.get("kbMode") == "oracle":
            return build_oracle_kb(
                repo,
                head,
                data["path"],
                control=data.get("control"),
                task_key=data.get("taskKey"),
            )
        if data.get("kbMode") == "fix":
            return build_fix_kb(
                repo,
                head,
                data["path"],
                fix_commit=data.get("fixCommit"),
                control=data.get("control"),
                task_key=data.get("taskKey"),
                max_hints=int(data.get("maxHints") or 8),
            )
        return build_history_kb(
            repo,
            head,
            data["path"],
            since=since,
            max_commits=int(data.get("maxCommits") or 3000),
            min_score=float(data.get("minScore") or 1.5),
            max_hints=int(data.get("maxHints") or 8),
        )
    client, transport = client_for(data)
    try:
        if data["stage"] == "investigate":
            if data.get("saturn"):
                result = await investigate_with_hints(
                    client,
                    repo,
                    head,
                    data["path"],
                    data.get("rank"),
                    max_steps=data.get("max_steps", 14),
                    runs=data.get("runs", 1),
                    thinking=data.get("thinking", False),
                    avoid=data.get("avoid"),
                    kb=data.get("kb"),
                    kb_entries=data.get("kbEntries"),
                    region=data.get("region"),
                    context=data.get("context"),
                )
                result["usage"] = usage_of(client)
                if (
                    result.get("steps", 0) == 0
                    and result.get("finished") == ["failed"]
                    and transport.last_error
                ):
                    raise RuntimeError(transport.last_error)
                return result
            options = AgentOptions(
                max_steps=data.get("max_steps", 24),
                runs=data.get("runs", 1),
                max_findings=2,
                history_limit=2,
            )
            found = await investigate(client, repo, head, data["path"], options)
            if found.finished == "failed" and transport.last_error:
                raise RuntimeError(transport.last_error)
            suspects = [asdict(item) for item in found.suspects[:2]]
            return {
                "suspects": suspects,
                "sourceRead": [source_was_read(item, found.transcript) for item in suspects],
                "votes": found.votes[:2],
                "steps": found.steps,
                "finished": found.finishes,
                "tools": dict(found.tools),
                "toolTrace": found.transcript[:80],
                "repeats": found.repeats,
                "formatFailures": found.format_failures,
                "usage": usage_of(client),
            }
        if data["stage"] == "synthesize":
            result = await synthesize(client, repo, head, data["path"], data["found"])
            if transport.last_error:
                raise RuntimeError(transport.last_error)
            return result
        if data["stage"] == "survey":
            result = await survey_functions(client, repo, head, data["path"], data.get("rank") or {})
            result["usage"] = usage_of(client)
            return result
        if data["stage"] == "lens-survey":
            result = await survey_lenses(
                client,
                repo,
                head,
                data["path"],
                data.get("rank") or {},
                tuple(data.get("lenses") or ("bounds", "authz", "lifetime")),
            )
            result["usage"] = usage_of(client)
            return result
        if data["stage"] == "audit-functions":
            result = await audit_functions(client, repo, head, data["path"], data.get("rank") or {})
            result["usage"] = usage_of(client)
            return result
        if data["stage"] == "verify":
            suspects = data.get("suspects") or []
            try:
                result = await verify_suspects(
                    client,
                    repo,
                    head,
                    data["path"],
                    suspects,
                    data.get("rank"),
                )
            except Exception as error:
                result = {
                    "suspects": suspects[:2],
                    "alternates": [],
                    "verdicts": [],
                    "sourceRead": [True for _ in suspects[:2]],
                    "needsSecondPass": False,
                    "summary": [
                        {
                            "line": item.get("line"),
                            "verdict": "needs_context",
                            "reason": f"verifier failed: {str(error)[:200]}",
                            "falsePositiveKind": None,
                        }
                        for item in suspects[:2]
                    ],
                    "error": str(error)[:400],
                }
            result["usage"] = usage_of(client)
            return result
        if data["stage"] == "trace":
            source = repo.read_file(head, data["path"]).splitlines()
            guesses = []
            evidence = []
            for suspect in data["suspects"][:2]:
                line = suspect["line"]
                if suspect["path"] != data["path"] or not isinstance(line, int) or not 1 <= line <= len(source):
                    raise ValueError("Investigator returned an invalid source location")
                if source[line - 1].strip() != suspect["text"].strip():
                    raise ValueError("Investigator quote no longer matches source")
                traced = await trace_introducer(
                    client,
                    repo,
                    Origin(head, data["path"], LineRange(line, line)),
                    summary=suspect["reason"],
                    options=TraceOptions(thinking=False),
                )
                guesses.append({
                    "path": data["path"],
                    "line": line,
                    "commits": [candidate.sha for candidate in traced.candidates[:3] if repo.is_ancestor(candidate.sha, head)],
                    "cwes": list(suspect["cwes"][:2]),
                })
                evidence.append({"line": line, "chainLength": traced.chain_length, "adjudicated": traced.adjudicated, "reason": traced.reason})
            if transport.last_error:
                raise RuntimeError(transport.last_error)
            return {"guesses": guesses, "evidence": evidence, "usage": usage_of(client)}
        raise ValueError("Unknown benchmark stage")
    finally:
        await client.aclose()


if __name__ == "__main__":
    try:
        print(json.dumps(asyncio.run(execute(json.load(sys.stdin))), ensure_ascii=False))
    except Exception as error:
        print(f"{type(error).__name__}: {error}", file=sys.stderr)
        sys.exit(1)
