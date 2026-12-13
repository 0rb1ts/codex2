import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Store, atomicJson } from "../src/store.mjs";
import { CodexClient, approvalForSandbox, sandboxPolicy } from "../src/codex.mjs";

function fixture(context) {
  const root = mkdtempSync(join(tmpdir(), "codex-design-models-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store({ home: join(root, "design"), codexHome: join(root, "codex2") });
  store.create("demo", { project: root });
  const client = new CodexClient(store);
  client.connect = async () => {};
  return { root, store, client };
}

test("sandbox modes use the app-server policy shape for existing conversations", () => {
  assert.deepEqual(sandboxPolicy("read-only"), { type: "readOnly" });
  assert.deepEqual(sandboxPolicy("workspace-write"), { type: "workspaceWrite" });
  assert.deepEqual(sandboxPolicy("danger-full-access"), { type: "dangerFullAccess" });
  assert.equal(sandboxPolicy(""), undefined);
  assert.equal(approvalForSandbox("read-only"), "on-request");
  assert.equal(approvalForSandbox("workspace-write"), "on-request");
  assert.equal(approvalForSandbox("danger-full-access"), "never");
  assert.throws(() => sandboxPolicy("unknown"), /Unknown sandbox mode/);
});

test("full access workers disable approvals on new threads and resumed turns", async context => {
  const { root, client } = fixture(context);
  const calls = [];
  client.request = async (method, params) => {
    calls.push({ method, params });
    if (method === "thread/start") return { thread: { id: "thread-full" }, model: "fixture-model", reasoningEffort: "high" };
    return { turn: { id: "turn-full" } };
  };
  const threadId = await client.newThread("demo", { cwd: root, sandbox: "danger-full-access" });
  await client.message(threadId, "work outside the workspace", { sandbox: "danger-full-access" });
  assert.deepEqual(calls.map(call => call.method), ["thread/start", "turn/start"]);
  assert.equal(calls[0].params.sandbox, "danger-full-access");
  assert.equal(calls[0].params.approvalPolicy, "never");
  assert.deepEqual(calls[1].params.sandboxPolicy, { type: "dangerFullAccess" });
  assert.equal(calls[1].params.approvalPolicy, "never");
});

test("host context is sent as additional context rather than user message text", async context => {
  const { client } = fixture(context);
  client.loaded.add("thread-context");
  client.known.set("thread-context", { workflowId: "demo", role: "architect" });
  const calls = [];
  client.request = async (method, params) => {
    calls.push({ method, params });
    return { turn: { id: "turn-context" } };
  };
  const additionalContext = {
    "workspace.inventory": { value: "inventory", kind: "untrusted", name: "workspace_inventory" },
  };
  await client.message("thread-context", "hello", { additionalContext });
  assert.deepEqual(calls, [{
    method: "turn/start",
    params: {
      threadId: "thread-context",
      input: [{ type: "text", text: "hello", text_elements: [] }],
      additionalContext,
    },
  }]);
});

test("effective model settings use the correct directory, expose custom defaults and omit unrelated configuration", async context => {
  const { root, store, client } = fixture(context);
  let cwd;
  client.request = async (method, params) => {
    if (method === "config/read") { cwd = params.cwd; return { config: { model: "custom-default", model_reasoning_effort: "xhigh", api_key: "private-canary" } }; }
    assert.equal(method, "model/list");
    return { data: [{ id: "catalog-default", model: "catalog-default", isDefault: true, defaultReasoningEffort: "medium" }] };
  };
  const designer = await client.modelSettings({ workflowId: "demo" });
  assert.equal(cwd, store.directory("demo"));
  assert.deepEqual(designer.defaults, { model: "custom-default", effort: "xhigh", source: "configuration" });
  assert.ok(designer.data.some(model => model.model === "custom-default"));
  assert.ok(!JSON.stringify(designer).includes("private-canary"));
  await client.modelSettings({ workflowId: "demo", role: "supervisor" });
  assert.equal(cwd, root);
  await assert.rejects(client.modelSettings({ workflowId: "demo", threadId: "unknown" }), /Unknown workbench/);
});

test("conversation start and resume settings take precedence over current global defaults without a model turn", async context => {
  const { root, client } = fixture(context);
  const calls = [];
  client.request = async method => {
    calls.push(method);
    if (method === "thread/start") return { thread: { id: "thread-model" }, model: "chosen-model", reasoningEffort: "low" };
    if (method === "thread/resume") return { thread: { id: "thread-model", turns: [] }, model: "saved-model", reasoningEffort: "high" };
    if (method === "model/list") return { data: [{ model: "catalog-model", isDefault: true, defaultReasoningEffort: "medium" }] };
    if (method === "config/read") return { config: { model: "configured-model", model_reasoning_effort: "medium" } };
    assert.fail(`Unexpected native request ${method}`);
  };
  const threadId = await client.newThread("demo", { cwd: root, model: "chosen-model" });
  const current = await client.modelSettings({ workflowId: "demo", threadId });
  assert.deepEqual(current.defaults, { model: "chosen-model", effort: "low", source: "conversation" });
  client.loaded.delete(threadId);
  await client.load(threadId);
  const resumed = await client.modelSettings({ workflowId: "demo", threadId });
  assert.deepEqual(resumed.defaults, { model: "saved-model", effort: "high", source: "conversation" });
  assert.ok(!calls.includes("turn/start"));
});

test("worker and supervisor model configuration follows the selected run directory", async context => {
  const { root, store, client } = fixture(context);
  store.create("portable");
  const project = join(root, "selected-project");
  mkdirSync(project);
  const workerProject = join(project, "worker");
  mkdirSync(workerProject);
  const runDirectory = join(store.home, "runs", "run-models");
  mkdirSync(runDirectory);
  atomicJson(join(runDirectory, "state.json"), { project, agents: { worker: { threadId: "worker-thread", cwd: workerProject } } });
  let cwd;
  client.request = async (method, params) => {
    if (method === "config/read") { cwd = params.cwd; return { config: { model: "project-model" } }; }
    assert.equal(method, "model/list");
    return { data: [] };
  };
  for (const role of ["worker", "supervisor"]) {
    const threadId = `${role}-thread`;
    client.known.set(threadId, { workflowId: "portable", runId: "run-models", role });
    await client.modelSettings({ workflowId: "portable", threadId, role });
    assert.equal(cwd, role === "worker" ? workerProject : project);
  }
  await client.modelSettings({ workflowId: "portable", role: "designer" });
  assert.equal(cwd, store.directory("portable"));
});

test("saved team roles and token usage remain available without resuming a thread", context => {
  const { store } = fixture(context);
  const bindingPath = join(store.directory("demo"), "binding.json");
  atomicJson(bindingPath, { architect: "lead-thread", benchmark: "benchmark-thread", regression: "regression-thread" });
  const resumed = new CodexClient(store);
  for (const role of ["architect", "benchmark", "regression"]) {
    assert.equal(resumed.known.get(role === "architect" ? "lead-thread" : `${role}-thread`)?.role, role);
  }
  assert.equal(resumed.usageFor("benchmark-thread"), null);
  const usage = { total: { totalTokens: 125, inputTokens: 100, outputTokens: 25 }, last: { totalTokens: 50 }, modelContextWindow: 200 };
  atomicJson(join(store.home, "agents", "benchmark-thread.usage.json"), usage);
  assert.deepEqual(resumed.usageFor("benchmark-thread"), usage);
  const updated = { ...usage, total: { ...usage.total, totalTokens: 140 } };
  resumed.receive({ method: "thread/tokenUsage/updated", params: { threadId: "benchmark-thread", tokenUsage: updated } });
  assert.deepEqual(resumed.usageFor("benchmark-thread"), updated);
  assert.throws(() => resumed.usageFor("other-thread"), /Unknown workbench conversation/);
});

test("budget steering never starts a new turn after the active worker finishes", async context => {
  const { client } = fixture(context);
  const calls = [];
  client.request = async (method, params) => { calls.push({ method, params }); return {}; };
  assert.equal(await client.steerActive("worker", "Finish now"), false);
  client.active.set("worker", { turnId: "turn-active" });
  assert.equal(await client.steerActive("worker", "Finish now"), true);
  assert.deepEqual(calls, [{ method: "turn/steer", params: { threadId: "worker", expectedTurnId: "turn-active", input: [{ type: "text", text: "Finish now", text_elements: [] }] } }]);
  client.active.delete("worker");
  assert.equal(await client.steerActive("worker", "Finish now"), false);
  assert.equal(calls.length, 1);
});

test("catalog pagination and partial failures retain usable defaults without guessing the first model", async context => {
  const { client } = fixture(context);
  client.request = async (method, params) => {
    if (method === "config/read") throw new Error("Configuration unavailable");
    if (params.cursor) return { data: [{ model: "real-default", isDefault: true, defaultReasoningEffort: "low" }] };
    return { data: [{ model: "first-model", isDefault: false }], nextCursor: "second" };
  };
  const result = await client.modelSettings();
  assert.equal(result.data.length, 2);
  assert.equal(result.defaults.model, "real-default");
  assert.equal(result.defaults.effort, "low");
  assert.equal(result.warnings.length, 1);
  client.request = async method => {
    if (method === "model/list") throw new Error("Catalog unavailable");
    return { config: { model: "manual-model", model_reasoning_effort: "high" } };
  };
  assert.equal((await client.modelSettings()).defaults.model, "manual-model");
  client.request = async method => { if (method === "config/read") return { config: {} }; return { data: [{ model: "not-the-default", isDefault: false }] }; };
  assert.equal((await client.modelSettings()).defaults.model, null);
});
