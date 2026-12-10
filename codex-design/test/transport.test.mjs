import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setImmediate as nextTick } from "node:timers/promises";
import { test } from "node:test";
import WebSocket from "../vendor/websocket.cjs";
import { CodexClient } from "../src/codex.mjs";
import { Store } from "../src/store.mjs";

async function harness(context, launch) {
  const root = mkdtempSync(join(tmpdir(), "cdx-wire-"));
  const store = new Store({ home: join(root, "data"), codexHome: join(root, "codex2") });
  const socket = join(store.codexHome, "app-server-control", "app-server-control.sock");
  mkdirSync(join(socket, ".."), { recursive: true });
  const server = createServer();
  const websocket = new WebSocket.WebSocketServer({ server, path: "/rpc", perMessageDeflate: false });
  const methods = [];
  const responses = [];
  let fail = false;
  let pongs = 0;
  let activeConnection = null;
  websocket.on("connection", connection => {
    activeConnection = connection;
    connection.on("pong", () => { pongs++; });
    connection.on("error", () => {});
    connection.on("message", data => {
      const request = JSON.parse(data.toString());
      if (!request.method) { responses.push(request); return; }
      methods.push(request.method);
      if (request.id === undefined) return;
      if (fail && request.method !== "initialize") { connection.terminate(); return; }
      const result = request.method === "config/read" ? { config: { model: "wire-model", model_reasoning_effort: "high" } }
        : request.method === "model/list" ? { data: [{ model: "wire-model", displayName: "模型目录", isDefault: true, defaultReasoningEffort: "medium" }] } : {};
      const response = JSON.stringify({ id: request.id, result });
      const split = Math.floor(response.length / 2);
      connection.send(response.slice(0, split), { fin: false });
      connection.send(response.slice(split), { fin: true });
      connection.ping("native-metadata");
    });
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
  const starter = join(root, "env.sh");
  writeFileSync(starter, "codex2_ensure_backend() { return 0; }\n");
  const clients = [];
  context.after(async () => {
    for (const client of clients) await client.close();
    for (const connection of websocket.clients) connection.terminate();
    await new Promise(resolve => websocket.close(resolve));
    await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  return { store, server, starter, methods, responses, connection: () => activeConnection, fail: value => { fail = value; }, pongs: () => pongs, client: () => { const client = new CodexClient(store, { launch, starter, socketPath: socket, transport: "websocket" }); clients.push(client); return client; } };
}

function command(code = 0, diagnostic = "") {
  const child = new EventEmitter();
  child.stderr = new PassThrough(); child.kill = () => {};
  queueMicrotask(() => { if (diagnostic) child.stderr.write(diagnostic); child.emit("exit", code); });
  return child;
}

test("native Unix WebSocket handshake supports fragmented JSON, keepalives and reconnect without inference or a proxy process", { skip: process.platform === "win32" }, async context => {
  const launches = [];
  const fixture = await harness(context, (binary, args) => { launches.push({ binary, args }); return command(); });
  const client = fixture.client();
  const result = await client.modelSettings();
  assert.deepEqual(result.defaults, { model: "wire-model", effort: "high", source: "configuration" });
  assert.equal(result.data[0].displayName, "模型目录");
  await nextTick();
  assert.ok(fixture.pongs() > 0);
  assert.ok(!fixture.methods.includes("turn/start"));
  assert.ok(!launches.some(item => item.args.includes("proxy")));
  fixture.fail(true);
  await assert.rejects(client.modelSettings(), /Could not load model settings/);
  assert.equal(client.pending.size, 0);
  fixture.fail(false);
  assert.equal((await client.modelSettings()).defaults.model, "wire-model");
  await client.close();
  assert.equal(fixture.server.listening, true);
});

test("bare Codex2 builds reuse the installed shared-backend starter only for packaging failures", { skip: process.platform === "win32" }, async context => {
  const calls = [];
  const fixture = await harness(context, (binary, args, options) => {
    calls.push({ binary, args, home: options.env.CODEX_HOME });
    return binary === "bash" ? command() : command(1, "this CLI has no complete local package");
  });
  const result = await fixture.client().modelSettings();
  assert.equal(result.defaults.model, "wire-model");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].binary, "bash");
  assert.equal(calls[1].args.at(-1), fixture.starter);
  assert.ok(calls.every(call => call.home === fixture.store.codexHome));
  let attempts = 0;
  const denied = new CodexClient(fixture.store, { starter: fixture.starter, launch: () => { attempts++; return command(1, "permission denied"); } });
  await assert.rejects(denied.connect(), /permission denied/);
  assert.equal(attempts, 1);
});

test("dynamic tool failures are returned over websocket instead of leaving the agent waiting", { skip: process.platform === "win32" }, async context => {
  const fixture = await harness(context, () => command());
  const client = fixture.client();
  client.known.set("thread-architect", { role: "architect", workflowId: "wire-workflow" });
  client.dynamicHandlers.set("architect", async () => { throw new Error("interface read failed"); });
  await client.modelSettings();
  fixture.connection().send(JSON.stringify({ id: 42, method: "item/tool/call", params: { threadId: "thread-architect", tool: "design_read_file", arguments: { name: "interfaces/index.md" } } }));
  await new Promise(resolve => setTimeout(resolve, 50));
  const response = fixture.responses.find(item => item.id === 42);
  assert.deepEqual(response?.result, { success: false, contentItems: [{ type: "inputText", text: "interface read failed" }] });
});
