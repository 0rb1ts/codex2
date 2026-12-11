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

test("blueprint phases and intent fields survive portable export and reject dangling membership", context => {
  const { root, store } = fixture(context);
  const workflow = store.create("ideas", { project: root });
  const requirements = { nodes: [{ id: "read", title: "Read", description: "Collect sources", inputs: "Article URLs", outputs: "Verified notes", constraints: "Keep source citations" }, { id: "write", title: "Write", description: "Create report" }], edges: [{ from: "read", to: "write", kind: "data", label: "Verified notes" }], groups: [{ id: "phase-1", title: "Research", members: ["read", "write"] }] };
  const saved = store.updateFile("ideas", "requirements.json", JSON.stringify(requirements), workflow.revision);
  const imported = store.import(store.export("ideas"), { id: "ideas-copy", project: root });
  assert.deepEqual(imported.requirements, requirements);
  for (const members of [["missing"], ["read", "read"]]) {
    const invalid = { ...requirements, groups: [{ id: "phase-1", title: "Research", members }] };
    assert.throws(() => store.updateFile("ideas", "requirements.json", JSON.stringify(invalid), saved.revision), /phase member/);
  }
  const duplicated = { ...requirements, groups: [...requirements.groups, { id: "phase-2", title: "Draft", members: ["read"] }] };
  assert.throws(() => store.updateFile("ideas", "requirements.json", JSON.stringify(duplicated), saved.revision), /phase member/);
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
