import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { Store } from "../src/store.mjs";
import { Runtime } from "../src/runtime.mjs";
import { listRunFiles, readRunFile, writeRunFile } from "../src/run-files.mjs";
import { serve } from "../src/server.mjs";

class NoModels extends EventEmitter {
  known = new Map();
  active = new Map();
  async stop() {}
  async close() {}
}

async function waitFor(read, predicate) {
  for (let index = 0; index < 240; index++) {
    const value = read();
    if (predicate(value)) return value;
    await delay(25);
  }
  throw new Error(`Timed out: ${JSON.stringify(read())}`);
}

function fixture(context) {
  const root = mkdtempSync(join(tmpdir(), "codex-design-instances-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store({ home: join(root, "design"), codexHome: join(root, "codex2") });
  const project = join(root, "project");
  mkdirSync(project);
  return { root, store, project };
}

function source(version) {
  return `import {defineWorkflow} from "./sdk.mjs";\nexport default defineWorkflow({async run(ctx){await ctx.step("a",async()=>1);await ctx.step("b",async()=>2);await ctx.publish("result",{version:"${version}"});return {version:"${version}"};}});\n`;
}

test("instances can be replayed from a node, rerun from their pinned source and deleted", async context => {
  const { store, project } = fixture(context);
  const created = store.create("instance-demo");
  store.updateFile("instance-demo", "workflow.ts", source("old"), created.revision);
  const runtime = new Runtime(store, new NoModels());
  context.after(() => runtime.close());

  const first = runtime.start("instance-demo", { project });
  await waitFor(() => runtime.read(first.id), run => run.status === "completed");
  assert.deepEqual(Object.keys(runtime.read(first.id).checkpoints).sort(), ["a", "b"]);

  const replayed = runtime.replayNode(first.id, "step/a");
  assert.equal(replayed.status, "running");
  const afterReplay = await waitFor(() => runtime.read(first.id), run => run.status === "completed");
  const starts = runtime.events(first.id).events.filter(event => event.type === "step.started").map(event => event.key);
  assert.deepEqual(starts, ["a", "b", "a", "b"]);
  assert.ok(runtime.events(first.id).events.some(event => event.type === "run.replayed"));
  assert.equal(afterReplay.outputs.result.version, "old");

  store.updateFile("instance-demo", "workflow.ts", source("new"), store.read("instance-demo").revision);
  const rerun = runtime.rerun(first.id);
  assert.equal(rerun.rerunOf, first.id);
  const afterRerun = await waitFor(() => runtime.read(rerun.id), run => run.status === "completed");
  assert.equal(afterRerun.outputs.result.version, "old");
  const fresh = runtime.start("instance-demo", { project });
  const afterFresh = await waitFor(() => runtime.read(fresh.id), run => run.status === "completed");
  assert.equal(afterFresh.outputs.result.version, "new");

  const directory = runtime.directory(rerun.id);
  runtime.delete(rerun.id);
  assert.equal(existsSync(directory), false);

  const current = store.read("instance-demo");
  store.updateFile("instance-demo", "workflow.ts", 'import {defineWorkflow} from "./sdk.mjs";export default defineWorkflow({async run(ctx){await ctx.review("gate","Continue?");return true;}});', current.revision);
  const waiting = runtime.start("instance-demo", { project });
  await waitFor(() => runtime.read(waiting.id), run => run.status === "waiting_review");
  assert.throws(() => runtime.delete(waiting.id), /Stop/);
  runtime.stop(waiting.id);
  await waitFor(() => runtime.read(waiting.id), run => ["cancelled", "interrupted"].includes(run.status));
});

test("instance files stay inside the selected root and use optimistic revisions", context => {
  const { store, project } = fixture(context);
  store.create("files-demo");
  const runtime = new Runtime(store, new NoModels());
  context.after(() => runtime.close());
  const run = runtime.start("files-demo", { project });
  writeFileSync(join(project, "notes.md"), "# Notes\n");

  const listing = listRunFiles(runtime, run.id, { root: "project" });
  assert.ok(listing.entries.some(entry => entry.name === "notes.md"));
  const file = readRunFile(runtime, run.id, { root: "project", path: "notes.md" });
  assert.equal(file.content, "# Notes\n");
  const saved = writeRunFile(runtime, run.id, { root: "project", path: "notes.md", content: "# Updated\n", revision: file.revision });
  assert.notEqual(saved.revision, file.revision);
  assert.throws(() => writeRunFile(runtime, run.id, { root: "project", path: "notes.md", content: "# Stale\n", revision: file.revision }), /changed/);
  assert.throws(() => readRunFile(runtime, run.id, { root: "project", path: "../outside.txt" }), /leaves/);
});

test("HTTP instance routes expose listing, files, replay, rerun and delete", async context => {
  const { store, project } = fixture(context);
  store.create("http-instance");
  const host = await serve(store, { port: 0, codex: new NoModels() });
  context.after(() => host.close());
  const bootstrap = await (await fetch(`${host.url}/api/bootstrap`)).json();
  const headers = { origin: host.url, "x-design-token": bootstrap.token, "content-type": "application/json" };
  const started = await fetch(`${host.url}/api/workflows/http-instance/runs`, { method: "POST", headers, body: JSON.stringify({ project }) });
  assert.equal(started.status, 201);
  const run = await started.json();
  await waitFor(() => host.runtime.read(run.id), value => value.status === "completed");
  const instances = await (await fetch(`${host.url}/api/instances`)).json();
  assert.ok(instances.some(item => item.id === run.id && item.workflowName === "http-instance"));
  const listing = await (await fetch(`${host.url}/api/runs/${run.id}/files?root=project&dir=`, { headers })).json();
  assert.ok(Array.isArray(listing.entries));
  writeFileSync(join(project, "readme.txt"), "hello");
  const read = await (await fetch(`${host.url}/api/runs/${run.id}/files?root=project&path=readme.txt`, { headers })).json();
  assert.equal(read.content, "hello");
  const saved = await fetch(`${host.url}/api/runs/${run.id}/files`, { method: "PUT", headers, body: JSON.stringify({ root: "project", path: "readme.txt", content: "updated", revision: read.revision }) });
  assert.equal(saved.status, 200);
  const replayed = await fetch(`${host.url}/api/runs/${run.id}/replay`, { method: "POST", headers, body: JSON.stringify({ node: "welcome" }) });
  assert.equal(replayed.status, 200);
  await waitFor(() => host.runtime.read(run.id), value => value.status === "completed");
  const rerun = await fetch(`${host.url}/api/runs/${run.id}/rerun`, { method: "POST", headers, body: "{}" });
  assert.equal(rerun.status, 201);
  const copy = await rerun.json();
  await waitFor(() => host.runtime.read(copy.id), value => value.status === "completed");
  const deleted = await fetch(`${host.url}/api/runs/${copy.id}`, { method: "DELETE", headers });
  assert.equal(deleted.status, 200);
  assert.equal((await deleted.json()).deleted, true);
});

test("a completed worker node accepts a saved follow-up input", async context => {
  const { store, project } = fixture(context);
  const created = store.create("worker-demo");
  store.updateFile("worker-demo", "workflow.ts", 'import {defineWorkflow} from "./sdk.mjs";export default defineWorkflow({async run(ctx){const answer=await ctx.agent({key:"worker",prompt:"Do the task"});return answer.text;}});', created.revision);
  const codex = new NoModels();
  const messages = [];
  codex.newThread = async (workflowId, options) => {
    const threadId = "worker-thread";
    codex.known.set(threadId, { workflowId, runId: options.runId, role: "worker" });
    return threadId;
  };
  codex.message = async (threadId, text, options) => {
    messages.push({ threadId, text, options });
    return { threadId, turnId: "turn", text: "followed up", usage: null };
  };
  const runtime = new Runtime(store, codex);
  context.after(() => runtime.close());
  const run = runtime.start("worker-demo", { project });
  await waitFor(() => runtime.read(run.id), value => value.status === "completed");
  const worker = Object.values(runtime.read(run.id).agents)[0];
  const result = await runtime.messageNode(run.id, worker.nodeId, "Please refine the result");
  assert.equal(result.worker, "worker");
  assert.equal(messages.at(-1).text, "Please refine the result");
  assert.ok(runtime.events(run.id).events.some(event => event.type === "node.message"));
});

test("replaying a step can supply custom input through ctx.input", async context => {
  const { store, project } = fixture(context);
  const created = store.create("input-demo");
  store.updateFile("input-demo", "workflow.ts", 'import {defineWorkflow} from "./sdk.mjs";export default defineWorkflow({async run(ctx){const value=await ctx.step("a",async()=>ctx.input("a","initial"));await ctx.publish("result",value);return value;}});', created.revision);
  const runtime = new Runtime(store, new NoModels());
  context.after(() => runtime.close());
  const run = runtime.start("input-demo", { project });
  await waitFor(() => runtime.read(run.id), value => value.status === "completed");
  assert.equal(runtime.read(run.id).outputs.result, "initial");
  runtime.replayNode(run.id, "step/a", { input: "custom" });
  const replayed = await waitFor(() => runtime.read(run.id), value => value.status === "completed");
  assert.equal(replayed.outputs.result, "custom");
});
