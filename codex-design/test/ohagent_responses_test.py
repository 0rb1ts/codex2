"""Unit checks for the portable ohagent Responses transport."""

import asyncio
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

sys.path.insert(0, str(Path(__file__).parents[1] / "examples/ohagent-bench/helpers"))

from ohagent.config import ProviderConfig
from ohagent.llm.types import ChatRequest, Message
from responses import ResponsesTransport
from native import anchored_suspects, source_evidence, source_was_read, synthesize


class ResponsesTransportTests(unittest.TestCase):
    def test_short_synthesis_accepts_only_anchored_json(self):
        class HistoricalRepo:
            def read_file(self, revision, path):
                return "int safe;\nint unsafe_value;\n"

        ledger = SimpleNamespace(stages=lambda: {})
        answer = '{"findings":[{"path":"src/example.cpp","line":2,"code":"int unsafe_value;","reason":"unsafe use","cwe":["CWE-476"],"confidence":0.7}]}'
        client = SimpleNamespace(chat=AsyncMock(return_value=SimpleNamespace(content=answer)), ledger=ledger)
        found = {"toolTrace": [{"action": "read_file", "args": {"path": "src/example.cpp", "start": 1, "end": 2}}], "suspects": []}
        result = asyncio.run(synthesize(client, HistoricalRepo(), "head", "src/example.cpp", found))
        self.assertEqual(result["suspects"][0]["line"], 2)
        self.assertEqual(result["sourceRead"], [True])
        self.assertEqual(client.chat.call_count, 1)
        client.chat = AsyncMock(return_value=SimpleNamespace(content="thinking without JSON"))
        self.assertEqual(asyncio.run(synthesize(client, HistoricalRepo(), "head", "src/example.cpp", found))["suspects"], [])

    def test_synthesis_evidence_is_historical_and_candidate_is_source_anchored(self):
        class HistoricalRepo:
            def read_file(self, revision, path):
                self_revision = revision
                self_path = path
                assert self_revision == "head" and self_path == "src/example.cpp"
                return "int first;\nint unsafe_value;\nint last;\n"

        repo = HistoricalRepo()
        found = {"toolTrace": [{"action": "read_file", "args": {"path": "src/example.cpp", "start": 1, "end": 3}}], "suspects": []}
        evidence = source_evidence(repo, "head", "src/example.cpp", found)
        self.assertIn("int unsafe_value;", evidence)
        candidates = anchored_suspects(repo, "head", "src/example.cpp", [{"path": "src/example.cpp", "line": 2, "code": "int unsafe_value;", "cwe": ["CWE-476"], "confidence": 0.7}], evidence)
        self.assertEqual(candidates[0]["line"], 2)
        self.assertTrue(candidates[0]["sourceRead"])
        self.assertEqual(anchored_suspects(repo, "head", "src/example.cpp", [{"path": "src/example.cpp", "line": 2, "code": "not in file"}], evidence), [])

    def test_source_read_requires_matching_file_and_line(self):
        suspect = {"path": "src/example.cpp", "line": 42}
        self.assertFalse(source_was_read(suspect, [{"action": "read_file", "args": {"path": "src/other.cpp", "start": 40, "end": 50}}]))
        self.assertFalse(source_was_read(suspect, [{"action": "read_file", "args": {"path": "src/example.cpp", "start": 1, "end": 40}}]))
        self.assertTrue(source_was_read(suspect, [{"action": "read_file", "args": {"path": "src/example.cpp", "start": 40, "end": 50}}]))

    def test_json_request_and_usage(self):
        provider = ProviderConfig("test", "secret", "http://localhost/v1", "example")
        output = SimpleNamespace(
            output_text='{"action":"answer"}',
            usage=SimpleNamespace(
                input_tokens=300,
                input_tokens_details=SimpleNamespace(cached_tokens=200),
                output_tokens=40,
                output_tokens_details=SimpleNamespace(reasoning_tokens=10),
            ),
            model="example",
            status="completed",
            incomplete_details=None,
        )
        fake = SimpleNamespace(responses=SimpleNamespace(create=AsyncMock(return_value=output)), close=AsyncMock())
        transport = ResponsesTransport(30)
        transport.clients["test"] = fake
        request = ChatRequest((Message("system", "Return JSON"), Message("user", "Find it")), "discover", json_mode=True)
        result = asyncio.run(transport.complete(provider, request))
        arguments = fake.responses.create.call_args.kwargs
        self.assertEqual(arguments["text"], {"format": {"type": "json_object"}})
        self.assertEqual(arguments["reasoning"], {"effort": "none"})
        self.assertEqual(arguments["input"][0], {"role": "system", "content": "Return JSON"})
        self.assertEqual(result.usage.prompt_cache_hit, 200)
        self.assertEqual(result.usage.prompt_cache_miss, 100)
        self.assertEqual(result.usage.completion, 40)
        self.assertEqual(result.usage.reasoning, 10)
        self.assertEqual(result.content, '{"action":"answer"}')

    def test_incomplete_output_requests_a_length_retry(self):
        provider = ProviderConfig("test", "secret", "http://localhost/v1", "example")
        output = SimpleNamespace(
            output_text="", usage=None, model="example", status="incomplete",
            incomplete_details=SimpleNamespace(reason="max_output_tokens"),
        )
        transport = ResponsesTransport(30)
        transport.clients["test"] = SimpleNamespace(responses=SimpleNamespace(create=AsyncMock(return_value=output)))
        request = ChatRequest((Message("user", "Return JSON"),), "discover", thinking=True)
        result = asyncio.run(transport.complete(provider, request))
        self.assertEqual(result.finish_reason, "length")
        self.assertEqual(transport.clients["test"].responses.create.call_args.kwargs["reasoning"], {"effort": "high"})


if __name__ == "__main__":
    unittest.main()
