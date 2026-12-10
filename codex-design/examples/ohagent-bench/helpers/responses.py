"""Responses API transport for ohagent's bounded investigator."""

from __future__ import annotations

import time
from typing import Any

import openai

from ohagent.config import ProviderConfig
from ohagent.errors import LLMError, LLMTransientError
from ohagent.llm.types import ChatRequest, ChatResult, Usage


FINDINGS_SCHEMA = {
    "type": "object",
    "properties": {
        "findings": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "line": {"type": "integer"},
                    "code": {"type": "string"},
                    "cwe": {"type": "array", "items": {"type": "string"}},
                    "confidence": {"type": "number"},
                    "reason": {"type": "string"},
                },
                "required": ["path", "line", "code", "cwe", "confidence", "reason"],
                "additionalProperties": False,
            },
        }
    },
    "required": ["findings"],
    "additionalProperties": False,
}

VERDICT_SCHEMA = {
    "type": "object",
    "properties": {
        "verdict": {"type": "string", "enum": ["confirmed", "false_positive", "needs_context"]},
        "reason": {"type": "string"},
        "corrected_line": {"type": ["integer", "null"]},
        "corrected_code": {"type": "string"},
        "cwe": {"type": "array", "items": {"type": "string"}},
        "confidence": {"type": "number"},
    },
    "required": ["verdict", "reason", "cwe", "confidence"],
    "additionalProperties": False,
}


def _schema_for(tag: str) -> dict[str, Any] | None:
    if tag.startswith(("saturn.audit", "saturn.survey", "saturn.lens")):
        return {"type": "json_schema", "name": "findings", "strict": True, "schema": FINDINGS_SCHEMA}
    if tag.startswith("saturn.verify"):
        return {"type": "json_schema", "name": "verdict", "strict": True, "schema": VERDICT_SCHEMA}
    return None


class ResponsesTransport:
    def __init__(self, timeout_s: float) -> None:
        self.timeout_s = timeout_s
        self.clients: dict[str, openai.AsyncOpenAI] = {}
        self.last_error: str | None = None

    def client(self, provider: ProviderConfig) -> openai.AsyncOpenAI:
        if provider.name not in self.clients:
            self.clients[provider.name] = openai.AsyncOpenAI(
                api_key=provider.api_key,
                base_url=provider.base_url,
                timeout=self.timeout_s,
                max_retries=0,
            )
        return self.clients[provider.name]

    async def complete(self, provider: ProviderConfig, request: ChatRequest) -> ChatResult:
        options: dict[str, Any] = {
            "model": provider.model,
            "input": [{"role": message.role, "content": message.content} for message in request.messages],
            "max_output_tokens": request.max_tokens,
            "reasoning": {"effort": "high" if request.thinking else "none"},
        }
        if request.json_mode:
            options["text"] = {"format": _schema_for(request.tag) or {"type": "json_object"}}
        if request.temperature is not None:
            options["temperature"] = request.temperature
        started = time.perf_counter()
        try:
            try:
                response = await self.client(provider).responses.create(**options)
            except openai.BadRequestError:
                if options.get("text", {}).get("format", {}).get("type") != "json_schema":
                    raise
                options["text"] = {"format": {"type": "json_object"}}
                response = await self.client(provider).responses.create(**options)
        except (openai.RateLimitError, openai.APITimeoutError, openai.APIConnectionError,
                openai.InternalServerError) as error:
            self.last_error = str(error)
            raise LLMTransientError(f"{provider.name} temporary failure: {error}") from error
        except openai.APIStatusError as error:
            self.last_error = f"HTTP {error.status_code}: {error.message}"
            raise LLMError(f"{provider.name} returned HTTP {error.status_code}: {error.message}") from error
        except openai.OpenAIError as error:
            self.last_error = str(error)
            raise LLMError(f"{provider.name} request failed: {error}") from error
        self.last_error = None
        content = response.output_text or ""
        usage = response.usage
        input_tokens = getattr(usage, "input_tokens", 0) or 0
        input_details = getattr(usage, "input_tokens_details", None)
        cached_tokens = min(getattr(input_details, "cached_tokens", 0) or 0, input_tokens)
        output_details = getattr(usage, "output_tokens_details", None)
        reason = getattr(getattr(response, "incomplete_details", None), "reason", None)
        if response.status not in ("completed", "incomplete"):
            raise LLMTransientError(f"{provider.name} returned response status {response.status}")
        return ChatResult(
            content=content,
            reasoning="",
            usage=Usage(
                prompt_cache_hit=cached_tokens,
                prompt_cache_miss=input_tokens - cached_tokens,
                completion=getattr(usage, "output_tokens", 0) or 0,
                reasoning=getattr(output_details, "reasoning_tokens", 0) or 0,
            ),
            model=response.model or provider.model,
            provider=provider.name,
            finish_reason="length" if reason == "max_output_tokens" else "stop",
            latency_s=time.perf_counter() - started,
        )

    async def aclose(self) -> None:
        for client in self.clients.values():
            await client.close()
        self.clients.clear()
