import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { Store, atomicJson, contentKey, identifier, packageRoot } from "../src/store.mjs";
import { appendEvent, readEvents, readPreviousEvents } from "../src/events.mjs";
import { CodexClient } from "../src/codex.mjs";
import { Runtime } from "../src/runtime.mjs";
import { existingHost, serve } from "../src/server.mjs";
import { parallel } from "../sdk.mjs";
import { listDirectories } from "../src/directories.mjs";
import { buildCustomDocument } from "../src/custom.mjs";

function fixture(context) {
  const root = mkdtempSync(join(tmpdir(), "codex-design-test-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store({ home: join(root, "design"), codexHome: join(root, "codex2") });
  return { root, store };
}

class NoModels extends EventEmitter {
  known = new Map();
  active = new Map();
  async stop() {}
  async close() {}
}

async function waitFor(read, predicate) {
  for (let index = 0; index < 160; index++) {
    const value = read();
    if (predicate(value)) return value;
    await delay(25);
  }
  throw new Error(`Timed out: ${JSON.stringify(read())}`);
}

test("portable exports exclude local bindings and import never executes source", context => {
  const { root, store } = fixture(context);
  store.create("research", { project: root });
  writeFileSync(join(store.directory("research"), "workflow.ts"), `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(join(root, "executed"))}, 'bad'); export default {};`);
  atomicJson(join(store.directory("research"), "binding.json"), { project: root, designer: "private-thread" });
  atomicJson(join(store.directory("research"), "team-state.json"), { goal: "private goal", tasks: [] });
  const bundle = store.export("research");
  assert.equal(JSON.stringify(bundle).includes("private-thread"), false);
  assert.equal(JSON.stringify(bundle).includes("private goal"), false);
  assert.equal(bundle.files["binding.json"], undefined);
  assert.equal(bundle.files["team-state.json"], undefined);
  assert.equal(bundle.files["sdk.mjs"], undefined);
  store.updateFile("research", "helpers/stage.py", "print('ready')\n", store.read("research").revision);
  const withPython = store.export("research");
  assert.equal(withPython.files["helpers/stage.py"], "print('ready')\n");
  store.import(withPython, { id: "research-copy", project: root });
  assert.equal(existsSync(join(root, "executed")), false);
  assert.equal(store.read("research-copy").binding.designer, undefined);
  assert.equal(store.read("research-copy").files["helpers/stage.py"], "print('ready')\n");
  assert.equal(store.list().length, 2);
});

test("workflow source supports common config and code file types", context => {
  const { root, store } = fixture(context);
  store.create("config-demo", { project: root });
  store.updateFile("config-demo", "config/app.yaml", "service:\n  port: 8080\n", store.read("config-demo").revision);
  store.updateFile("config-demo", "Cargo.toml", "[package]\nname = \"demo\"\n", store.read("config-demo").revision);
  store.updateFile("config-demo", "Dockerfile", "FROM node:24\n", store.read("config-demo").revision);
  store.updateFile("config-demo", ".env.example", "API_KEY=replace-me\n", store.read("config-demo").revision);
  const files = store.files("config-demo");
  assert.equal(files["config/app.yaml"], "service:\n  port: 8080\n");
  assert.equal(files["Cargo.toml"], "[package]\nname = \"demo\"\n");
  assert.equal(files["Dockerfile"], "FROM node:24\n");
  assert.equal(files[".env.example"], "API_KEY=replace-me\n");
  const bundle = store.export("config-demo");
  assert.equal(bundle.files["config/app.yaml"], "service:\n  port: 8080\n");
  store.import(bundle, { id: "config-copy", project: root });
  assert.equal(store.read("config-copy").files["config/app.yaml"], "service:\n  port: 8080\n");
});

test("templates can be renamed without changing their ID, binding or source", context => {
  const { root, store } = fixture(context);
  const created = store.create("rename-demo", { project: root });
  const renamed = store.rename("rename-demo", "  Better research name  ");
  assert.equal(renamed.manifest.name, "Better research name");
  assert.equal(renamed.manifest.id, "rename-demo");
  assert.equal(renamed.binding.project, root);
  assert.equal(renamed.files["workflow.ts"], created.files["workflow.ts"]);
  assert.equal(store.list().find(workflow => workflow.id === "rename-demo").name, "Better research name");
  assert.throws(() => store.rename("rename-demo", "   "), /1–120 characters/);
  assert.throws(() => store.rename("rename-demo", "x".repeat(121)), /1–120 characters/);
});

test("custom UI documents inline local assets and reject missing entries", () => {
  const files = {
    "ui/index.html": '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><main>Custom app</main><script src="app.js"></script></body></html>',
    "ui/styles.css": "main { color: red; }",
    "ui/app.js": "document.querySelector('main').dataset.ready = 'yes';",
  };
  const html = buildCustomDocument(files, { mode: "custom", custom: { entry: "ui/index.html" } });
  assert.match(html, /<style>main \{ color: red; \}<\/style>/);
  assert.match(html, /<script[^>]*>document\.querySelector\('main'\)\.dataset\.ready = 'yes';<\/script>/);
  assert.match(html, /Content-Security-Policy/);
  assert.throws(() => buildCustomDocument({}, { mode: "custom", custom: { entry: "ui/missing.html" } }), /entry is missing/);
});

test("custom UI templates persist their entry and expose rendered HTML over HTTP", async context => {
  const { root, store } = fixture(context);
  const created = store.create("custom-ui", { project: root });
  const next = store.updateFile("custom-ui", "ui/index.html", "<!doctype html><html><body><h1>Custom page</h1></body></html>", created.revision);
  store.updateFile("custom-ui", "ui.json", JSON.stringify({
    mode: "custom",
    custom: { entry: "ui/index.html" },
    panels: [],
  }), next.revision);
  assert.match(store.read("custom-ui").files["ui/index.html"], /Custom page/);
  const host = await serve(store, { port: 0, codex: new NoModels() });
  context.after(() => host.close());
  const bootstrap = await (await fetch(`${host.url}/api/bootstrap`)).json();
  const response = await fetch(`${host.url}/api/workflows/custom-ui`, { headers: { "x-design-token": bootstrap.token } });
  assert.equal(response.status, 200);
  const customUrl = (await response.json()).customUrl;
  assert.match(customUrl, /^http:\/\/127\.0\.0\.1:\d+\/custom\/[a-f0-9]{32}$/);
  assert.match(await (await fetch(customUrl)).text(), /Custom page/);
});

test("unbound designs run in independently selected directories and resume with their original directory", async context => {
  const { root, store } = fixture(context);
  const definition = store.create("reusable");
  assert.equal(definition.binding.project, undefined);
  const imported = store.import(store.export("reusable"), { id: "imported" });
  assert.equal(imported.binding.project, undefined);
  assert.equal(store.list().find(workflow => workflow.id === "reusable").project, undefined);
  const firstProject = join(root, "first");
  const secondProject = join(root, "second");
  mkdirSync(firstProject);
  mkdirSync(secondProject);
  store.updateFile("reusable", "workflow.ts", 'import {defineWorkflow} from "./sdk.mjs"; export default defineWorkflow({async run(ctx){const location=await ctx.step("location",()=>({cwd:process.cwd(),project:ctx.project}));await ctx.review("finish","Review location");await ctx.publish("result",location);return location;}});', definition.revision);
  const runtime = new Runtime(store, new NoModels());
  context.after(() => runtime.close());
  assert.throws(() => runtime.start("reusable"), /absolute execution directory/);
  assert.throws(() => runtime.start("reusable", { project: "relative" }), /absolute execution directory/);
  assert.throws(() => runtime.start("reusable", { project: join(root, "absent") }), /ENOENT/);
  assert.equal(readdirSync(join(store.home, "runs")).length, 0);
  const first = runtime.start("reusable", { project: `${firstProject}/` });
  const second = runtime.start("reusable", { project: secondProject });
  await waitFor(() => runtime.read(first.id), run => run.status === "waiting_review");
  await waitFor(() => runtime.read(second.id), run => run.status === "waiting_review");
  runtime.stop(first.id);
  await waitFor(() => runtime.read(first.id), run => run.status === "cancelled");
  atomicJson(join(store.directory("reusable"), "binding.json"), { project: secondProject });
  assert.equal(runtime.resume(first.id).project, firstProject);
  await waitFor(() => runtime.read(first.id), run => run.status === "waiting_review");
  runtime.review(first.id, { key: "finish", approved: true });
  runtime.review(second.id, { key: "finish", approved: true });
  const firstResult = await waitFor(() => runtime.read(first.id), run => run.status === "completed");
  const secondResult = await waitFor(() => runtime.read(second.id), run => run.status === "completed");
  assert.deepEqual(firstResult.outputs.result, { cwd: firstProject, project: firstProject });
  assert.deepEqual(secondResult.outputs.result, { cwd: secondProject, project: secondProject });
});

test("template deletion rejects active instances and cascades settled run history", async context => {
  const { root, store } = fixture(context);
  store.create("doomed", { project: root });
  store.create("keep");
  const runtime = new Runtime(store, new NoModels());
  context.after(() => runtime.close());
  const definition = store.read("doomed");
  store.updateFile("doomed", "workflow.ts", 'import {defineWorkflow} from "./sdk.mjs"; export default defineWorkflow({async run(ctx){await ctx.review("finish","Review before delete");return "done";}});', definition.revision);
  const run = runtime.start("doomed", { project: root });
  await waitFor(() => runtime.read(run.id), value => value.status === "waiting_review");
  assert.throws(() => runtime.deleteWorkflow("doomed"), /Stop 1 active or paused instance/);
  runtime.stop(run.id);
  await waitFor(() => runtime.read(run.id), value => value.status === "cancelled");
  const result = runtime.deleteWorkflow("doomed");
  assert.equal(result.deletedRuns, 1);
  assert.equal(existsSync(store.directory("doomed")), false);
  assert.equal(existsSync(runtime.directory(run.id)), false);
  assert.deepEqual(store.list().map(workflow => workflow.id), ["keep"]);
  assert.throws(() => runtime.deleteWorkflow("doomed"), /does not exist/);
});

test("settled instances can be deleted in one batch", async context => {
  const { root, store } = fixture(context);
  store.create("batch", { project: root });
  const definition = store.read("batch");
  store.updateFile("batch", "workflow.ts", 'import {defineWorkflow} from "./sdk.mjs"; export default defineWorkflow({async run(ctx){return ctx.step("fast",()=>1);}});', definition.revision);
  const runtime = new Runtime(store, new NoModels());
  context.after(() => runtime.close());
  const first = runtime.start("batch", { project: root });
  const second = runtime.start("batch", { project: root });
  await waitFor(() => runtime.read(first.id), run => run.status === "completed");
  await waitFor(() => runtime.read(second.id), run => run.status === "completed");
  const result = runtime.deleteMany([first.id, second.id]);
  assert.equal(result.deleted.length, 2);
  assert.deepEqual(runtime.list("batch"), []);
});

test("persistent workflows stay active, queue typed events, pause and resume, and emit internal triggers", async context => {
  const { root, store } = fixture(context);
  const created = store.create("persistent", { project: root });
  store.updateFile("persistent", "workflow.ts", `import { defineWorkflow } from "./sdk.mjs";
export default defineWorkflow({
  persistent: true,
  async run(ctx) {
    await ctx.state.set("seen", 0);
    await ctx.publish("status", { active: true });
  },
  async handle(ctx, event) {
    const seen = Number(ctx.state.get("seen", 0)) + 1;
    await ctx.state.set("seen", seen);
    await ctx.publish("controls", { parallelism: ctx.control("parallelism", 0) });
    await ctx.step("event-" + event.id, async () => ({ name: event.name, node: event.node, data: event.data }));
    await ctx.publish("last", { name: event.name, node: event.node, data: event.data, seen });
    if (event.name === "news" && seen === 1) await ctx.emit("analyze", { seen }, { node: "input/analysis" });
  },
});`, created.revision);
  const runtime = new Runtime(store, new NoModels());
  context.after(() => runtime.close());
  const run = runtime.start("persistent", { project: root });
  await waitFor(() => runtime.read(run.id), value => value.persistent && value.phase === "waiting");
  assert.deepEqual(runtime.read(run.id).outputs.status, { active: true });
  runtime.setControls(run.id, { parallelism: 3 });
  runtime.pause(run.id);
  runtime.injectEvent(run.id, { event: "news", node: "input/news", data: { headline: "A" } });
  await delay(80);
  assert.equal(runtime.read(run.id).outputs.last, undefined);
  assert.equal(runtime.read(run.id).pendingEvents, 1);
  runtime.continue(run.id);
  const processed = await waitFor(() => runtime.read(run.id), value => value.state.seen === 2 && value.outputs.last?.name === "analyze" && value.pendingEvents === 0);
  assert.equal(processed.state.seen, 2);
  assert.deepEqual(processed.outputs.controls, { parallelism: 3 });
  assert.equal(processed.outputs.last.node, "input/analysis");
  assert.ok(Object.values(processed.checkpoints).some(checkpoint => checkpoint.value?.data?.headline === "A"));
  assert.ok(processed.flow.nodes.some(node => node.id === "input/news"));
  assert.ok(processed.flow.nodes.some(node => node.id === "input/analysis"));
  runtime.stop(run.id);
  await waitFor(() => runtime.read(run.id), value => value.status === "cancelled");
  runtime.setControls(run.id, { parallelism: 5 });
  runtime.injectEvent(run.id, { event: "news", node: "input/news", data: { headline: "B" } });
  const staged = runtime.queueSnapshot(run.id);
  assert.equal(staged.pending, 1);
  assert.equal(staged.controls.parallelism, 5);
  runtime.resume(run.id);
  await waitFor(() => runtime.read(run.id), value => value.status === "running" && value.phase === "waiting");
  const resumed = await waitFor(() => runtime.read(run.id), value => value.state.seen === 3);
  assert.equal(resumed.initialized, true);
  assert.deepEqual(resumed.outputs.controls, { parallelism: 5 });
  assert.ok(Object.values(resumed.checkpoints).some(checkpoint => checkpoint.value?.data?.headline === "B"));
  runtime.stop(run.id);
  await waitFor(() => runtime.read(run.id), value => value.status === "cancelled");
  const bulk = runtime.read(run.id);
  bulk.eventQueue = Array.from({ length: 1000 }, (_, index) => ({ id: `bulk-${index}`, name: "bulk", node: null, data: null, receivedAt: new Date().toISOString(), internal: false }));
  runtime.save(bulk);
  runtime.injectEvent(run.id, { event: "spilled", node: "input/news", data: { index: 1000 } });
  const spilled = runtime.queueSnapshot(run.id, { limit: 1001 });
  assert.equal(spilled.inline, 1000);
  assert.equal(spilled.disk, 1);
  assert.equal(spilled.pending, 1001);
  assert.equal(spilled.events[0].id, "bulk-0");
  assert.equal(spilled.events.at(-1).name, "spilled");
  assert.equal(spilled.events.at(-1).storage, "disk");
  assert.deepEqual(runtime.clearEventQueue(run.id), { pending: 0, cleared: 1001 });
  assert.equal(runtime.queueSnapshot(run.id).pending, 0);
});

test("persistent workflows can register durable scheduled events", async context => {
  const { root, store } = fixture(context);
  store.create("scheduled", { project: root });
  const definition = store.read("scheduled");
  store.updateFile("scheduled", "workflow.ts", `import {defineWorkflow} from "./sdk.mjs";
export default defineWorkflow({
  persistent: true,
  async run(ctx) {
    await ctx.schedule.upsert({
      id: "heartbeat",
      title: "Heartbeat",
      event: "schedule.tick",
      node: "schedule/heartbeat",
      delayMs: 0,
      data: { source: "built-in" },
    });
    await ctx.publish("status", { active: true });
  },
  async handle(ctx, event) {
    const ticks = Number(ctx.state.get("ticks", 0)) + 1;
    await ctx.state.set("ticks", ticks);
    await ctx.publish("last", { name: event.name, data: event.data, ticks });
  },
});`, definition.revision);
  const runtime = new Runtime(store, new NoModels());
  context.after(() => runtime.close());
  const run = runtime.start("scheduled", { project: root });
  await waitFor(() => runtime.read(run.id), value => value.persistent && value.phase === "waiting" && value.schedules?.heartbeat);
  assert.equal(runtime.listSchedules(run.id).length, 1);
  runtime.tickSchedules();
  const processed = await waitFor(() => runtime.read(run.id), value => value.state.ticks === 1 && value.outputs.last?.ticks === 1);
  assert.equal(processed.schedules.heartbeat.enabled, false);
  assert.equal(processed.schedules.heartbeat.fires, 1);
  assert.equal(processed.outputs.last.data.taskId, "heartbeat");
  assert.ok(processed.flow.nodes.some(node => node.id === "schedule/heartbeat" && node.kind === "schedule"));
  assert.deepEqual(runtime.removeSchedule(run.id, "heartbeat"), { id: "heartbeat", removed: true });
  assert.deepEqual(runtime.listSchedules(run.id), []);
  runtime.stop(run.id);
  await waitFor(() => runtime.read(run.id), value => value.status === "cancelled");
});

test("directory traversal filters prefixes, follows directory links and rejects invalid paths", async context => {
  const { root } = fixture(context);
  mkdirSync(join(root, "t"));
  mkdirSync(join(root, "tmp"));
  mkdirSync(join(root, "t", "child"));
  writeFileSync(join(root, "text.txt"), "file");
  symlinkSync(join(root, "t"), join(root, "t-link"));
  symlinkSync(join(root, "text.txt"), join(root, "text-link"));
  symlinkSync(join(root, "missing"), join(root, "t-broken"));
  assert.deepEqual((await listDirectories(root, "t")).directories, ["t", "t-link", "tmp"]);
  assert.deepEqual((await listDirectories(`${root}/t/`)).directories, ["child"]);
  await assert.rejects(listDirectories("relative"), /absolute directory/);
  await assert.rejects(listDirectories(root, "t/"), /single path prefix/);
  await assert.rejects(listDirectories(join(root, "text.txt")), /ENOTDIR/);
});

test("workers select scoped directories and saved conversations cannot move or escape through symlinks", async context => {
  const { root, store } = fixture(context);
  store.create("scoped");
  const project = join(root, "execution");
  const outside = join(root, "execution-other");
  mkdirSync(join(project, "left"), { recursive: true });
  mkdirSync(join(project, "right"));
  mkdirSync(outside);
  symlinkSync(outside, join(project, "escape"));
  const codex = new NoModels();
  const calls = [];
  codex.newThread = async (workflowId, options) => {
    const threadId = `worker-${calls.length}`;
    calls.push(options);
    codex.known.set(threadId, { workflowId, runId: options.runId, role: "worker" });
    return threadId;
  };
  codex.message = async threadId => ({ threadId, turnId: "turn", text: "done", usage: null });
  const definition = store.read("scoped");
  store.updateFile("scoped", "workflow.ts", 'import {defineWorkflow} from "./sdk.mjs";export default defineWorkflow({async run(ctx,input){const first=await ctx.agent({key:"left",cwd:"left",prompt:"Check left"});await ctx.agent({key:"follow",threadId:first.threadId,prompt:"Continue left"});await ctx.agent({key:"right",cwd:input.right,prompt:"Check right"});const errors=[];for(const cwd of [input.outside,"escape"]){try{await ctx.agent({key:"invalid",cwd,prompt:"Invalid scope"});}catch(error){errors.push(error.message);}}try{await ctx.agent({key:"move",threadId:first.threadId,cwd:"right",prompt:"Move conversation"});}catch(error){errors.push(error.message);}await ctx.publish("checks",errors);return errors;}});', definition.revision);
  const runtime = new Runtime(store, codex);
  context.after(() => runtime.close());
  const run = runtime.start("scoped", { project, input: { outside, right: join(project, "right") } });
  const completed = await waitFor(() => runtime.read(run.id), run => run.status === "completed");
  assert.deepEqual(calls.map(call => call.cwd), [join(project, "left"), join(project, "right")]);
  assert.deepEqual(Object.values(completed.agents).map(worker => worker.cwd), [join(project, "left"), join(project, "left"), join(project, "right")]);
  assert.equal(completed.outputs.checks.length, 3);
  assert.match(completed.outputs.checks[0], /within the run/);
  assert.match(completed.outputs.checks[1], /within the run/);
  assert.match(completed.outputs.checks[2], /cannot change its working directory/);
});

test("ctx.agent accepts a full access worker", async context => {
  const { root, store } = fixture(context);
  store.create("full-access");
  const codex = new NoModels();
  const calls = [];
  const messages = [];
  codex.newThread = async (workflowId, options) => {
    const threadId = "worker-full";
    calls.push(options);
    codex.known.set(threadId, { workflowId, runId: options.runId, role: "worker" });
    return threadId;
  };
  codex.message = async (threadId, text, options) => {
    messages.push({ threadId, text, options });
    return { threadId, turnId: "turn", text: "done", usage: null };
  };
  const definition = store.read("full-access");
  store.updateFile("full-access", "workflow.ts", 'import {defineWorkflow} from "./sdk.mjs";export default defineWorkflow({async run(ctx){const first=await ctx.agent({key:"outside",prompt:"Inspect the host",sandbox:"danger-full-access"});const second=await ctx.agent({key:"follow",threadId:first.threadId,prompt:"Continue with full access",sandbox:"danger-full-access"});return second.text;}});', definition.revision);
  const runtime = new Runtime(store, codex);
  context.after(() => runtime.close());
  const run = runtime.start("full-access", { project: root });
  const completed = await waitFor(() => runtime.read(run.id), value => value.status === "completed");
  assert.equal(completed.result, "done");
  assert.equal(calls[0].sandbox, "danger-full-access");
  assert.deepEqual(messages.map(message => message.options.sandbox), ["danger-full-access", "danger-full-access"]);
});

test("a worker tool budget steers once and interrupts after a bounded grace period", async context => {
  const { store } = fixture(context);
  const codex = new NoModels();
  const calls = [];
  codex.steerActive = async (...args) => { calls.push({ type: "steer", args }); };
  codex.stop = async (...args) => { calls.push({ type: "stop", args }); };
  const runtime = new Runtime(store, codex);
  context.after(() => runtime.close());
  const run = { id: "run-budget", agents: { "worker:1": { key: "worker", threadId: "thread", status: "running", toolCalls: 0 } } };
  const events = [];
  runtime.save = () => {};
  runtime.event = (...args) => events.push(args[1]);
  runtime.workerBudgets.set("thread", { run, recordKey: "worker:1", limit: 2, stopped: false });
  const tool = { method: "item/completed", params: { item: { type: "commandExecution" } } };
  runtime.recordWorkerTool("thread", { method: "item/completed", params: { item: { type: "agentMessage" } } });
  for (let index = 0; index < 7; index++) runtime.recordWorkerTool("thread", tool);
  await Promise.resolve();
  assert.equal(run.agents["worker:1"].toolCalls, 7);
  assert.equal(run.agents["worker:1"].budgetExceeded, true);
  assert.deepEqual(calls.map(call => call.type), ["steer", "stop"]);
  assert.match(calls[0].args[1], /return your best final answer/);
  assert.equal(events.filter(event => event.type === "agent.tool_budget_reached").length, 1);
  assert.equal(events.filter(event => event.type === "agent.tool_budget_exceeded").length, 1);
});

test("imports reject traversal, unsupported schema and existing IDs", context => {
  const { root, store } = fixture(context);
  store.create("demo", { project: root });
  const bundle = store.export("demo");
  assert.throws(() => store.import({ ...bundle, files: { ...bundle.files, "../outside.ts": "" } }, { id: "bad", project: root }), /Unsupported bundled/);
  assert.throws(() => store.import(bundle, { project: root }), /EEXIST/);
  assert.throws(() => store.import({ ...bundle, version: 5 }, { project: root }), /Unsupported/);
  assert.equal(existsSync(join(store.home, "outside.ts")), false);
});

test("file edits detect stale revisions and reject invalid UI without losing saved files", context => {
  const { root, store } = fixture(context);
  const previous = store.create("demo", { project: root });
  const changed = store.updateFile("demo", "workflow.ts", `${previous.files["workflow.ts"]}\n`, previous.revision);
  assert.throws(() => store.updateFile("demo", "workflow.ts", "lost", previous.revision), /changed/);
  assert.throws(() => store.updateFile("demo", "ui.json", '{"panels":[{"id":"bad","type":"html","title":"unsafe"}]}', changed.revision), /Unknown component/);
  assert.equal(store.read("demo").revision, changed.revision);
});

test("source collection rejects symlinks", context => {
  const { root, store } = fixture(context);
  store.create("demo", { project: root });
  symlinkSync(join(root, "outside"), join(store.directory("demo"), "external"));
  assert.throws(() => store.export("demo"), /symlinks/);
});

test("blueprint intent fields survive portable export", context => {
  const { root, store } = fixture(context);
  const workflow = store.create("ideas", { project: root });
  const requirements = {
    nodes: [
      { id: "read", title: "Read", description: "Collect sources", inputs: "Article URLs", outputs: "Verified notes", constraints: "Keep source citations" },
      { id: "write", title: "Write", description: "Create report" },
      { id: "fan", kind: "parallel", title: "Fan out", description: "", workers: 8, queueCapacity: 32 },
      { id: "join", kind: "merge", title: "Join", description: "", workers: 2, batchSize: 5, flushAfterMs: 15000 },
    ],
    edges: [{ from: "read", to: "write", kind: "data", label: "Verified notes" }],
  };
  const saved = store.updateFile("ideas", "requirements.json", JSON.stringify(requirements), workflow.revision);
  const imported = store.import(store.export("ideas"), { id: "ideas-copy", project: root });
  assert.deepEqual(imported.requirements, requirements);
  assert.throws(() => store.updateFile("ideas", "requirements.json", JSON.stringify({ ...requirements, nodes: requirements.nodes.map(node => node.id === "join" ? { ...node, batchSize: 0 } : node) }), saved.revision), /batchSize/);
  assert.equal(store.read("ideas").revision, saved.revision);
});

test("workflow directory IDs remain safe while content keys accept mixed case and namespaces", context => {
  const { root, store } = fixture(context);
  const workflow = store.create("demo", { project: root });
  const ui = { panels: [{ id: "reviewNotes", type: "document", title: "Review", source: "source-S1" }, { id: "candidates", type: "cards", title: "Candidates", source: "candidates", titleKey: "name", statusKey: "state" }, { id: "runSettings", type: "form", title: "Run", action: "review/Accept", fields: [] }] };
  const updated = store.updateFile("demo", "ui.json", JSON.stringify(ui), workflow.revision);
  assert.equal(updated.ui.panels[0].id, "reviewNotes");
  assert.equal(contentKey("source-S1"), "source-S1");
  assert.equal(contentKey("review/Accept"), "review/Accept");
  assert.throws(() => contentKey("constructor"), /Content key "constructor"/);
  assert.throws(() => identifier("../demo"), /Workflow ID "\.\.\/demo"/);
  assert.throws(() => store.updateFile("demo", "ui.json", JSON.stringify({ panels: [{ ...ui.panels[0], source: "bad key" }] }), updated.revision), /Source key for panel reviewNotes "bad key"/);
  assert.equal(store.read("demo").revision, updated.revision);
});

test("event pages preserve large Unicode records and opaque byte cursors", context => {
  const { root } = fixture(context);
  const path = join(root, "events.jsonl");
  const large = "测试".repeat(70000);
  appendEvent(path, { text: large });
  for (let index = 0; index < 400; index++) appendEvent(path, { index, text: "x".repeat(1500) });
  let cursor = 0;
  const events = [];
  do {
    const page = readEvents(path, cursor);
    events.push(...page.events);
    assert.ok(page.next > cursor);
    cursor = page.next;
    if (!page.more) break;
  } while (true);
  assert.equal(events.length, 401);
  assert.equal(events[0].text, large);
  assert.equal(readEvents(path, cursor).events.length, 0);
  assert.throws(() => readEvents(path, -1), /cursor/);
  const backwards = [];
  let before;
  do {
    const page = readPreviousEvents(path, before);
    backwards.unshift(...page.events);
    before = page.start;
  } while (before > 0);
  assert.deepEqual(backwards, events);
});

test("parallel actually overlaps work, preserves order and waits for active work on failure", async () => {
  let active = 0;
  let peak = 0;
  const result = await parallel([1, 2, 3, 4], async value => { peak = Math.max(peak, ++active); await delay(15); active--; return value * 2; }, { concurrency: 2 });
  assert.equal(peak, 2);
  assert.deepEqual(result, [2, 4, 6, 8]);
  await assert.rejects(parallel([1, 2, 3], async value => { active++; await delay(10); active--; if (value === 1) throw new Error("failed"); }, { concurrency: 2 }), /failed/);
  assert.equal(active, 0);
});

test("runtime pins source, checkpoints completed steps, reviews and resumes without replaying them", async context => {
  const { root, store } = fixture(context);
  const created = store.create("demo", { project: root });
  const source = 'import {defineWorkflow} from "./sdk.mjs";\nexport default defineWorkflow({async run(ctx){const values=await ctx.parallel([1,2],value=>ctx.step(`part-${value}`,async()=>value*2));await ctx.publish("parts",values);const decision=await ctx.review("accept","Accept these results?");if(!decision.approved)throw Error("Rejected");return values;}});';
  store.updateFile("demo", "workflow.ts", source, created.revision);
  const runtime = new Runtime(store, new NoModels());
  context.after(() => runtime.close());
  const run = runtime.start("demo");
  const waiting = await waitFor(() => runtime.read(run.id), value => value.status === "waiting_review");
  assert.deepEqual(waiting.outputs.parts, [2, 4]);
  const changed = store.read("demo");
  store.updateFile("demo", "workflow.ts", "throw Error('NEW SOURCE MUST NOT RUN');", changed.revision);
  runtime.stop(run.id);
  await waitFor(() => runtime.read(run.id), value => value.status === "cancelled");
  runtime.resume(run.id);
  await waitFor(() => runtime.read(run.id), value => value.status === "waiting_review");
  runtime.review(run.id, { key: "accept", approved: true, note: "Verified" });
  const completed = await waitFor(() => runtime.read(run.id), value => value.status === "completed");
  assert.deepEqual(completed.result, [2, 4]);
  const events = runtime.events(run.id).events;
  assert.equal(events.filter(event => event.type === "step.started").length, 2);
});

test("interrupted effects require explicit retry acknowledgement", async context => {
  const { root, store } = fixture(context);
  const created = store.create("demo", { project: root });
  store.updateFile("demo", "workflow.ts", 'import {defineWorkflow} from "./sdk.mjs"; export default defineWorkflow({async run(ctx){return ctx.step("uncertain",()=>ctx.review("gate","Wait"));}});', created.revision);
  const runtime = new Runtime(store, new NoModels());
  context.after(() => runtime.close());
  const run = runtime.start("demo");
  await waitFor(() => runtime.read(run.id), value => value.status === "waiting_review");
  runtime.stop(run.id);
  await waitFor(() => runtime.read(run.id), value => value.status === "cancelled");
  assert.throws(() => runtime.resume(run.id), /unfinished|Unfinished/);
  runtime.resume(run.id, { retryInterrupted: true });
  await waitFor(() => runtime.read(run.id), value => value.status === "waiting_review");
  runtime.review(run.id, { key: "gate", approved: true });
  await waitFor(() => runtime.read(run.id), value => value.status === "completed");
});

test("native adapter handles notifications before RPC replies, approvals and interruption", async context => {
  const { root, store } = fixture(context);
  store.create("demo", { project: root });
  const launch = (_binary, args, options) => spawn(process.execPath, [join(packageRoot, "test", "fake-codex.mjs"), ...args], options);
  const client = new CodexClient(store, { launch, transport: "stdio" });
  context.after(() => client.close());
  const threadId = await client.newThread("demo", { cwd: root });
  const result = await client.message(threadId, "test", { wait: true });
  assert.equal(result.text, "Ready as designed.");
  assert.equal(result.usage.total.totalTokens, 30);
  const pending = client.message(threadId, "needs approval", { wait: true });
  await waitFor(() => [...client.approvals.values()], value => value.length === 1);
  client.approve("900001", "accept");
  assert.equal((await pending).text, "Ready as designed.");
  const interrupted = client.message(threadId, "long-running", { wait: true });
  const rejected = assert.rejects(interrupted, /interrupted/);
  await waitFor(() => client.active.get(threadId), value => Boolean(value?.turnId));
  await client.stop(threadId);
  await rejected;
  assert.ok(client.events(threadId, 0).events.some(event => event.method === "item/completed"));
});

test("native adapter rewinds a conversation and clears its local event cache", async context => {
  const { root, store } = fixture(context);
  store.create("demo", { project: root });
  const launch = (_binary, args, options) => spawn(process.execPath, [join(packageRoot, "test", "fake-codex.mjs"), ...args], options);
  const client = new CodexClient(store, { launch, transport: "stdio" });
  context.after(() => client.close());
  const threadId = await client.newThread("demo", { cwd: root });
  const first = await client.message(threadId, "first prompt", { wait: true });
  const second = await client.message(threadId, "second prompt", { wait: true });
  assert.equal(existsSync(client.eventPath(threadId)), true);
  await client.revert(threadId, second.turnId);
  assert.equal(existsSync(client.eventPath(threadId)), false);
  const page = await client.turns(threadId, null, { limit: 40 });
  assert.deepEqual(page.data.map(turn => turn.id), [first.turnId]);
});

test("HTTP host protects mutations, previews without executing, and reuses its identity", async context => {
  const { root, store } = fixture(context);
  const host = await serve(store, { port: 0, codex: new NoModels() });
  context.after(() => host.close());
  const bootstrap = await (await fetch(`${host.url}/api/bootstrap`)).json();
  const directoryUrl = `${host.url}/api/directories?${new URLSearchParams({ path: root })}`;
  assert.equal((await fetch(directoryUrl)).status, 403);
  const directories = await fetch(directoryUrl, { headers: { "x-design-token": bootstrap.token } });
  assert.equal(directories.status, 200);
  assert.ok((await directories.json()).directories.includes("design"));
  assert.equal((await fetch(directoryUrl, { headers: { origin: "https://foreign.example", "x-design-token": bootstrap.token } })).status, 403);
  assert.equal((await fetch(`${host.url}/api/workflows`, { method: "POST", body: "{}" })).status, 403);
  const create = await fetch(`${host.url}/api/workflows`, { method: "POST", headers: { origin: host.url, "x-design-token": bootstrap.token }, body: JSON.stringify({ id: "demo", project: root }) });
  assert.equal(create.status, 201);
  const rename = await fetch(`${host.url}/api/workflows/demo`, { method: "PATCH", headers: { origin: host.url, "x-design-token": bootstrap.token }, body: JSON.stringify({ name: "Renamed demo" }) });
  assert.equal(rename.status, 200);
  assert.equal((await rename.json()).manifest.name, "Renamed demo");
  assert.equal(store.list().find(workflow => workflow.id === "demo").name, "Renamed demo");
  const temporary = await fetch(`${host.url}/api/workflows`, { method: "POST", headers: { origin: host.url, "x-design-token": bootstrap.token }, body: JSON.stringify({ id: "temporary", project: root }) });
  assert.equal(temporary.status, 201);
  assert.equal((await existingHost(store)).url, host.url);
  const app = await fetch(`${host.url}/apps/demo`);
  assert.equal(app.status, 200);
  assert.match(await app.text(), /app-view/);
  assert.deepEqual(host.runtime.list("demo"), []);
  assert.equal((await fetch(`${host.url}/api/workflows/demo`, { headers: { origin: "https://foreign.example" } })).status, 403);
  assert.equal((await fetch(`${host.url}/api/workflows/delete`, { method: "POST", body: JSON.stringify({ ids: ["temporary"] }) })).status, 403);
  const removal = await fetch(`${host.url}/api/workflows/delete`, { method: "POST", headers: { origin: host.url, "x-design-token": bootstrap.token }, body: JSON.stringify({ ids: ["temporary"] }) });
  assert.equal(removal.status, 200);
  assert.deepEqual((await removal.json()).deleted, [{ id: "temporary", deleted: true, deletedRuns: 0 }]);
  assert.equal(store.list().some(workflow => workflow.id === "temporary"), false);
  await assert.rejects(serve(store, { port: 0, codex: new NoModels() }), /already owns/);
});

test("HTTP event endpoint delivers typed input to an active persistent instance", async context => {
  const { root, store } = fixture(context);
  const created = store.create("live", { project: root });
  store.updateFile("live", "workflow.ts", `import { defineWorkflow } from "./sdk.mjs";
export default defineWorkflow({
  persistent: true,
  async run(ctx) { await ctx.publish("ready", { active: true }); },
  async handle(ctx, event) { await ctx.publish("last", { name: event.name, node: event.node, data: event.data, parallelism: ctx.control("parallelism", 0) }); },
});`, created.revision);
  const host = await serve(store, { port: 0, codex: new NoModels() });
  context.after(() => host.close());
  const bootstrap = await (await fetch(`${host.url}/api/bootstrap`)).json();
  const headers = { origin: host.url, "x-design-token": bootstrap.token, "content-type": "application/json" };
  const started = await fetch(`${host.url}/api/workflows/live/runs`, { method: "POST", headers, body: JSON.stringify({ project: root }) });
  assert.equal(started.status, 201);
  const run = await started.json();
  await waitFor(() => host.runtime.read(run.id), value => value.persistent && value.phase === "waiting");
  const controls = await fetch(`${host.url}/api/runs/${run.id}/controls`, { method: "POST", headers, body: JSON.stringify({ values: { parallelism: 4 } }) });
  assert.equal(controls.status, 200);
  assert.equal((await controls.json()).parallelism, 4);
  const response = await fetch(`${host.url}/api/runs/${run.id}/events`, { method: "POST", headers, body: JSON.stringify({ event: "news", node: "input/news", data: { headline: "H" } }) });
  assert.equal(response.status, 200);
  const queued = await response.json();
  assert.equal(queued.event, "news");
  assert.equal(queued.node, "input/news");
  const processed = await waitFor(() => host.runtime.read(run.id), value => value.outputs.last?.data?.headline === "H");
  assert.equal(processed.outputs.last.node, "input/news");
  assert.equal(processed.outputs.last.parallelism, 4);
  host.runtime.stop(run.id);
  await waitFor(() => host.runtime.read(run.id), value => value.status === "cancelled");
  const stagedControls = await fetch(`${host.url}/api/runs/${run.id}/controls`, { method: "POST", headers, body: JSON.stringify({ values: { parallelism: 9 } }) });
  assert.equal(stagedControls.status, 200);
  const stagedEvent = await fetch(`${host.url}/api/runs/${run.id}/events`, { method: "POST", headers, body: JSON.stringify({ event: "news", node: "input/news", data: { headline: "Later" } }) });
  assert.equal(stagedEvent.status, 200);
  const queue = await (await fetch(`${host.url}/api/runs/${run.id}/queue`, { headers })).json();
  assert.equal(queue.pending, 1);
  assert.equal(queue.controls.parallelism, 9);
  assert.equal(queue.events[0].data.headline, "Later");
  const controlView = await (await fetch(`${host.url}/api/runs/${run.id}/controls`, { headers })).json();
  assert.equal(controlView.controls.parallelism, 9);
  assert.ok(controlView.history.some(entry => entry.values.parallelism === 9));
  const cleared = await fetch(`${host.url}/api/runs/${run.id}/queue`, { method: "DELETE", headers });
  assert.equal(cleared.status, 200);
  assert.equal((await cleared.json()).pending, 0);
  assert.equal((await (await fetch(`${host.url}/api/runs/${run.id}/queue`, { headers })).json()).pending, 0);
});

test("HTTP schedules are durable, visible and removable", async context => {
  const { root, store } = fixture(context);
  const created = store.create("scheduled-live", { project: root });
  store.updateFile("scheduled-live", "workflow.ts", `import { defineWorkflow } from "./sdk.mjs";
export default defineWorkflow({
  persistent: true,
  async run(ctx) { await ctx.publish("ready", { active: true }); },
  async handle(ctx, event) { await ctx.publish("last", { name: event.name, data: event.data }); },
});`, created.revision);
  const host = await serve(store, { port: 0, codex: new NoModels() });
  context.after(() => host.close());
  const bootstrap = await (await fetch(`${host.url}/api/bootstrap`)).json();
  const headers = { origin: host.url, "x-design-token": bootstrap.token, "content-type": "application/json" };
  const started = await fetch(`${host.url}/api/workflows/scheduled-live/runs`, { method: "POST", headers, body: JSON.stringify({ project: root }) });
  assert.equal(started.status, 201);
  const run = await started.json();
  await waitFor(() => host.runtime.read(run.id), value => value.persistent && value.phase === "waiting");

  const createdSchedule = await fetch(`${host.url}/api/runs/${run.id}/schedules`, {
    method: "POST",
    headers,
    body: JSON.stringify({ id: "heartbeat", title: "Heartbeat", delayMs: 100, event: "schedule.tick", data: { source: "http" } }),
  });
  assert.equal(createdSchedule.status, 201);
  const schedule = await createdSchedule.json();
  assert.equal(schedule.id, "heartbeat");
  assert.equal(schedule.event, "schedule.tick");
  assert.ok(schedule.nextAt);
  const listed = await (await fetch(`${host.url}/api/runs/${run.id}/schedules`, { headers })).json();
  assert.deepEqual(listed.map(task => task.id), ["heartbeat"]);
  await delay(150);
  host.runtime.tickSchedules();
  const fired = await waitFor(() => host.runtime.read(run.id), value => value.outputs.last?.data?.source === "http");
  assert.equal(fired.schedules.heartbeat.fires >= 1, true);
  assert.ok(fired.flow.nodes.some(node => node.id === "schedule/heartbeat" && ["running", "completed", "planned"].includes(node.status)));
  host.runtime.stop(run.id);
  await waitFor(() => host.runtime.read(run.id), value => value.status === "cancelled");
  const removed = await fetch(`${host.url}/api/runs/${run.id}/schedules/heartbeat`, { method: "DELETE", headers });
  assert.equal(removed.status, 200);
  assert.equal((await removed.json()).removed, true);
  assert.deepEqual(await (await fetch(`${host.url}/api/runs/${run.id}/schedules`, { headers })).json(), []);
});

test("HTTP design mode starts solo and can switch to team", async context => {
  const { root, store } = fixture(context);
  store.create("mode-http", { project: root });
  const host = await serve(store, { port: 0, codex: new NoModels() });
  context.after(() => host.close());
  const bootstrap = await (await fetch(`${host.url}/api/bootstrap`)).json();
  const headers = { origin: host.url, "x-design-token": bootstrap.token, "content-type": "application/json" };
  const initial = await (await fetch(`${host.url}/api/workflows/mode-http/team`, { headers })).json();
  assert.equal(initial.mode, "solo");
  assert.equal(initial.roles.designer, null);
  const switched = await fetch(`${host.url}/api/workflows/mode-http/team/mode`, { method: "POST", headers, body: JSON.stringify({ mode: "team" }) });
  assert.equal(switched.status, 200);
  const team = await switched.json();
  assert.equal(team.mode, "team");
  const back = await fetch(`${host.url}/api/workflows/mode-http/team/mode`, { method: "POST", headers, body: JSON.stringify({ mode: "solo" }) });
  assert.equal(back.status, 200);
  assert.equal((await back.json()).mode, "solo");
});

test("CLI new, list, syntax check and portable migration require no backend", context => {
  const { root } = fixture(context);
  const invoke = args => {
    const result = spawnSync(process.execPath, [join(packageRoot, "bin", "codex-design.mjs"), "--home", join(root, "cli"), ...args], { encoding: "utf8", env: { ...process.env, CODEX_DESIGN_CODEX_BIN: "/no-backend" } });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  invoke(["new", "cli-demo"]);
  assert.equal(JSON.parse(invoke(["list", "--json"]))[0].id, "cli-demo");
  assert.equal(JSON.parse(readFileSync(join(root, "cli/workflows/cli-demo/binding.json"))).project, undefined);
  assert.match(invoke(["check", "cli-demo"]), /syntax valid/);
  const bundle = join(root, "portable.json");
  invoke(["export", "cli-demo", bundle]);
  invoke(["import", bundle, "--id", "cli-copy"]);
  assert.equal(JSON.parse(invoke(["list", "--json"])).length, 2);
});

test("managed workflow agents really overlap, retain prompts and accept user steering", async context => {
  const { root, store } = fixture(context);
  const created = store.create("demo", { project: root });
  store.updateFile("demo", "workflow.ts", 'import {defineWorkflow} from "./sdk.mjs"; export default defineWorkflow({async run(ctx){const result=await ctx.parallel(["first","second"],key=>ctx.step(key,()=>ctx.agent({key,prompt:"long-running task "+key})),{concurrency:2});await ctx.publish("answers",result.map(item=>item.text));return result.length;}});', created.revision);
  const launch = (_binary, args, options) => spawn(process.execPath, [join(packageRoot, "test", "fake-codex.mjs"), ...args], options);
  const client = new CodexClient(store, { launch, transport: "stdio" });
  const runtime = new Runtime(store, client);
  context.after(async () => { await runtime.close(); await client.close(); });
  const run = runtime.start("demo");
  await waitFor(() => [...client.active.values()], value => value.length === 2 && value.every(turn => turn.turnId));
  assert.equal(runtime.agentCount, 2);
  const workers = Object.values(runtime.read(run.id).agents);
  assert.equal(workers.length, 2);
  for (const worker of workers) await client.message(worker.threadId, "Finish after this intervention");
  const completed = await waitFor(() => runtime.read(run.id), value => value.status === "completed");
  assert.equal(completed.result, 2);
  assert.deepEqual(completed.outputs.answers, ["Ready as designed.", "Ready as designed."]);
  assert.equal(runtime.events(run.id).events.filter(event => event.type === "agent.started" && event.prompt.includes("long-running task")).length, 2);
});
