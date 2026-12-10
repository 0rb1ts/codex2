import asyncio
import gzip
import json
import time
import zlib

from aiohttp import ClientSession, ClientTimeout, web


HOP_HEADERS = {"connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length"}


class ResponseObservation:
    def __init__(self, encoding):
        self.decoder = zlib.decompressobj(16 + zlib.MAX_WBITS) if encoding == "gzip" else None
        self.buffer = b""
        self.response_id = None
        self.usage = None
        self.completed = False
        self.parse_error = None

    def feed(self, chunk):
        if self.parse_error:
            return
        try:
            self.buffer += self.decoder.decompress(chunk) if self.decoder else chunk
            while b"\n" in self.buffer:
                line, self.buffer = self.buffer.split(b"\n", 1)
                if not line.startswith(b"data:"):
                    continue
                data = line[5:].strip()
                if data == b"[DONE]":
                    continue
                event = json.loads(data)
                response = event.get("response", {})
                if response.get("id"):
                    self.response_id = response["id"]
                if event.get("type") == "response.completed":
                    self.usage = response.get("usage")
                    self.completed = True
            if len(self.buffer) > 8 << 20:
                self.parse_error = "event_line_limit_exceeded"
                self.buffer = b""
        except (ValueError, zlib.error):
            self.parse_error = "response_observation_parse_failed"
            self.buffer = b""


class NativeResponsesRelay:
    def __init__(self, upstream, log_path, phase=lambda: "unknown"):
        self.upstream = upstream.rstrip("/")
        self.log_path = log_path
        self.phase = phase
        self.identifier = 0
        self.runner = None
        self.session = None

    def record(self, value):
        with self.log_path.open("a") as stream:
            stream.write(json.dumps(value, ensure_ascii=False) + "\n")

    async def start(self):
        self.session = ClientSession(timeout=ClientTimeout(total=None, sock_connect=30), auto_decompress=False, trust_env=True)
        app = web.Application(client_max_size=128 << 20)
        app.router.add_route("*", "/v1/{tail:.*}", self.forward)
        self.runner = web.AppRunner(app, auto_decompress=False, handler_cancellation=True, shutdown_timeout=5)
        await self.runner.setup()
        site = web.TCPSite(self.runner, "127.0.0.1", 0)
        await site.start()
        self.base_url = "http://127.0.0.1:" + str(site._server.sockets[0].getsockname()[1]) + "/v1"
        return self

    async def close(self):
        if self.session:
            await self.session.close()
        if self.runner:
            await self.runner.cleanup()

    async def forward(self, request):
        body = await request.read()
        tracked = request.method == "POST" and request.path == "/v1/responses"
        self.identifier += 1
        identifier = self.identifier
        started = time.monotonic()
        observation = ResponseObservation("")
        first_byte = None
        headers_seconds = None
        status = None
        error = None
        metadata = {}
        phase = self.phase()
        if tracked:
            try:
                decoded = gzip.decompress(body) if request.headers.get("Content-Encoding") == "gzip" else body
                payload = json.loads(decoded)
                metadata = {"model": payload.get("model"), "effort": payload.get("reasoning", {}).get("effort"), "request_body_bytes": len(body), "tool_names": [tool.get("name", tool.get("type")) for tool in payload.get("tools", [])]}
            except (ValueError, OSError):
                metadata = {"request_body_bytes": len(body), "metadata_parse_failed": True}
            self.record({"event": "start", "request_id": identifier, "phase": phase, "started_monotonic": started, **metadata})
        headers = {name: value for name, value in request.headers.items() if name.lower() not in HOP_HEADERS}
        url = self.upstream + request.raw_path[len("/v1"):]
        downstream = None
        try:
            async with self.session.request(request.method, url, data=body, headers=headers, allow_redirects=False, skip_auto_headers={"Accept-Encoding", "Content-Type"}) as upstream:
                status = upstream.status
                headers_seconds = time.monotonic() - started
                observation = ResponseObservation(upstream.headers.get("Content-Encoding", ""))
                downstream = web.StreamResponse(status=status, reason=upstream.reason, headers={name: value for name, value in upstream.headers.items() if name.lower() not in HOP_HEADERS})
                await downstream.prepare(request)
                async for chunk in upstream.content.iter_any():
                    if first_byte is None:
                        first_byte = time.monotonic() - started
                    if tracked and status == 200:
                        observation.feed(chunk)
                    await downstream.write(chunk)
                await downstream.write_eof()
                return downstream
        except asyncio.CancelledError:
            error = None if observation.completed else "cancelled"
            raise
        except Exception as failure:
            error = type(failure).__name__
            if downstream is not None:
                if request.transport:
                    request.transport.close()
                return downstream
            return web.Response(status=502, text="Native benchmark relay connection failed")
        finally:
            if tracked:
                ended = time.monotonic()
                self.record({"event": "finish", "request_id": identifier, "phase": phase, "started_monotonic": started, "ended_monotonic": ended, "seconds": ended - started, "headers_seconds": headers_seconds, "first_byte_seconds": first_byte, "http_status": status, "response_id": observation.response_id, "usage": observation.usage, "completed": observation.completed, "error": error or observation.parse_error, **metadata})
