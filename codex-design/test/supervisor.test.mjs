import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { Store, packageRoot } from "../src/store.mjs";
import { CodexClient } from "../src/codex.mjs";
import { Runtime } from "../src/runtime.mjs";
import { Supervisor } from "../src/supervisor.mjs";

async function until(read, predicate) {
  for (let index = 0; index < 160; index++) {
    const result = read();
    if (predicate(result)) return result;
    await delay(25);
  }
  throw new Error(`Timed out: ${JSON.stringify(read())}`);
}

function harness(context, code, env = {}) {
  const root = mkdtempSync(join(tmpdir(), "codex-design-supervisor-"));
  const store = new Store({ home: join(root, "design"), codexHome: join(root, "codex2") });
  const definition = store.create("example", { project: root });
  if (code) store.updateFile("example", "workflow.ts", code, definition.revision);
  const launch = (_binary, args, options) => spawn(process.execPath, [join(packageRoot, "test", "fake-codex.mjs"), ...args], { ...options, env: { ...options.env, ...env } });
  const client = new CodexClient(store, { launch, transport: "stdio" });
  const runtime = new Runtime(store, client);
  const supervisor = new Supervisor(runtime, client);
  context.after(async () => { supervisor.close(); await runtime.close(); await client.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, store, client, runtime, supervisor };
}

const reviewedFlow = 'import {defineWorkflow} from "./sdk.mjs"; export default defineWorkflow({async run(ctx){await ctx.step("first",()=>ctx.review("accept","Inspect the result"));return ctx.step("second",()=>42);}});';

test("pause holds future dispatch, preserves review drafts and resumes the same process", async context => {
  const { runtime } = harness(context, reviewedFlow);
  const run = runtime.start("example");
  await until(() => runtime.current(run.id), value => value.status === "waiting_review");
  const pid = runtime.children.get(run.id).child.pid;
  runtime.pause(run.id);
  runtime.review(run.id, { key: "accept", approved: true });
  await until(() => runtime.current(run.id).checkpoints.first, value => value.status === "done");
  assert.equal(runtime.current(run.id).checkpoints.second, undefined);
  assert.equal(runtime.current(run.id).status, "paused");
  runtime.continue(run.id);
  await until(() => runtime.current(run.id), value => value.status === "completed");
  assert.equal(runtime.current(run.id).result, 42);
  assert.ok(pid > 0);
  assert.equal(runtime.events(run.id).events.filter(event => event.type === "step.started" && event.key === "first").length, 1);
});

test("native Supervisor tools pause, continue and inspect only their assigned run", async context => {
  const { client, runtime, supervisor } = harness(context, reviewedFlow);
  const run = runtime.start("example");
  const other = runtime.start("example");
  await until(() => runtime.current(run.id), value => value.status === "waiting_review");
  await until(() => runtime.current(other.id), value => value.status === "waiting_review");
  const paused = await supervisor.message(run.id, "pause current run", { wait: true });
  assert.equal(paused.text, "Managed action applied.");
  assert.equal(runtime.current(run.id).control.pauseRequested, true);
  assert.equal(runtime.current(other.id).control.pauseRequested, false);
  const continued = await supervisor.message(run.id, "continue current run", { wait: true });
  assert.equal(continued.threadId, paused.threadId);
  assert.equal(runtime.current(run.id).control.pauseRequested, false);
  const inspected = await supervisor.message(run.id, "inspect current run", { wait: true });
  assert.equal(inspected.text, "Managed action applied.");
  assert.equal(client.approvals.size, 0);
  await assert.rejects(supervisor.tool(paused.threadId, { tool: "design_control", arguments: { action: "stop", runId: other.id } }), /documented fields/);
  const worker = await client.newThread("example", { cwd: runtime.current(run.id).project, runId: run.id });
  await assert.rejects(supervisor.tool(worker, { tool: "design_inspect", arguments: {} }), /assigned Supervisor/);
  await assert.rejects(supervisor.tool(paused.threadId, { tool: "design_control", arguments: { action: "approve" } }), /Human decisions/);
  const usage = runtime.current(run.id).usage.totals;
  assert.equal(usage.totalTokens, 90);
  assert.equal(usage.supervisorTokens, 90);
  assert.equal(usage.workerTokens, 0);
  assert.equal(usage.unknownTurns, 0);
});

test("automatic supervision is opt-in, coalesced, bounded and deduplicated across reopening", async context => {
  const { client, runtime, supervisor } = harness(context, reviewedFlow);
  const run = runtime.start("example");
  await until(() => runtime.current(run.id), value => value.status === "waiting_review");
  assert.equal(Boolean(runtime.current(run.id).supervision?.threadId), false);
  assert.equal(client.child, undefined);
  supervisor.configure(run.id, { enabled: true, maxActivations: 1 });
  runtime.event(run.id, { id: "notice-one", type: "review.requested", key: "accept" });
  runtime.event(run.id, { id: "notice-one", type: "review.requested", key: "accept" });
  await until(() => runtime.current(run.id).supervision, value => value.activations === 1 && !value.inFlight);
  const threadId = runtime.current(run.id).supervision.threadId;
  assert.equal(client.events(threadId, 0).events.filter(event => event.method === "turn/completed").length, 1);
  runtime.event(run.id, { id: "notice-two", type: "review.requested", key: "accept" });
  supervisor.close();
  const reopened = new Supervisor(runtime, client);
  context.after(() => reopened.close());
  await reopened.activate(run.id);
  assert.equal(runtime.current(run.id).supervision.activations, 1);
  reopened.configure(run.id, { enabled: true, maxActivations: 2 });
  await until(() => runtime.current(run.id).supervision, value => value.activations === 2 && !value.inFlight);
  assert.equal(runtime.current(run.id).supervision.threadId, threadId);
  assert.equal(runtime.current(run.id).usage.totals.supervisorTokens, 60);
  runtime.event(run.id, { id: "notice-one", type: "review.requested", key: "accept" });
  assert.equal(runtime.current(run.id).supervision.pending.length, 0);
});

test("Supervisor can steer a live worker and usage is counted once for each turn", async context => {
  const { runtime, supervisor, client } = harness(context, 'import {defineWorkflow} from "./sdk.mjs"; export default defineWorkflow({async run(ctx){return ctx.step("work",()=>ctx.agent({key:"first",prompt:"long-running worker task"}));}});');
  const run = runtime.start("example");
  await until(() => Object.values(runtime.current(run.id).agents), value => value.length === 1 && client.active.get(value[0].threadId)?.turnId);
  await supervisor.message(run.id, "message first worker", { wait: true });
  await until(() => runtime.current(run.id), value => value.status === "completed");
  const usage = runtime.current(run.id).usage.totals;
  assert.equal(usage.totalTokens, 60);
  assert.equal(usage.workerTokens, 30);
  assert.equal(usage.supervisorTokens, 30);
  assert.equal(runtime.current(run.id).supervision.latestAnswer, "Managed action applied.");
});

test("missing provider usage remains unknown and resumed conversation usage is a delta", async context => {
  const { root, client, runtime } = harness(context);
  const run = runtime.start("example");
  await until(() => runtime.current(run.id), value => value.status === "completed");
  const threadId = await client.newThread("example", { cwd: root, runId: run.id });
  const first = await client.message(threadId, "first", { wait: true });
  const second = await client.message(threadId, "second", { wait: true });
  assert.equal(first.usageDelta.totalTokens, 30);
  assert.equal(second.usageDelta.totalTokens, 30);
  assert.equal(runtime.current(run.id).usage.totals.totalTokens, 60);
  const third = await client.message(threadId, "no-usage", { wait: true });
  assert.equal(third.usageDelta, null);
  assert.equal(runtime.current(run.id).usage.totals.unknownTurns, 1);
  assert.equal(runtime.current(run.id).usage.totals.totalTokens, 60);
});

test("late worker interruption cannot overwrite newer supervision settings or usage", async context => {
  const { runtime, supervisor, client } = harness(context, 'import {defineWorkflow} from "./sdk.mjs"; export default defineWorkflow({async run(ctx){return ctx.agent({key:"first",prompt:"long-running worker"});}});', { CODEX_DESIGN_FIXTURE_SLOW_INTERRUPT: "180" });
  const run = runtime.start("example");
  await until(() => Object.values(runtime.current(run.id).agents), workers => workers.length === 1 && client.active.get(workers[0].threadId)?.turnId);
  await supervisor.message(run.id, "inspect current run", { wait: true });
  runtime.stop(run.id);
  await until(() => runtime.current(run.id), value => value.status === "cancelled");
  supervisor.configure(run.id, { enabled: false, maxActivations: 7 });
  await until(() => client.active.size, value => value === 0);
  await until(() => Object.values(runtime.current(run.id).agents)[0], value => value.status === "interrupted");
  assert.equal(runtime.current(run.id).supervision.maxActivations, 7);
  assert.equal(runtime.current(run.id).usage.totals.supervisorTokens, 30);
  assert.equal(runtime.current(run.id).usage.totals.unknownTurns, 1);
});

test("automatic supervision limits actual host concurrency and drains waiting runs", async context => {
  const { runtime, supervisor } = harness(context, reviewedFlow, { CODEX_DESIGN_FIXTURE_SLOW_AUTO: "350" });
  const runs = [runtime.start("example"), runtime.start("example"), runtime.start("example")];
  for (const run of runs) await until(() => runtime.current(run.id), value => value.status === "waiting_review");
  for (const run of runs) {
    supervisor.configure(run.id, { enabled: true, maxActivations: 1 });
    runtime.event(run.id, { type: "review.requested", key: "accept" });
  }
  await until(() => supervisor.waiting.size, value => value === 1);
  assert.equal(supervisor.busy.size, 2);
  assert.equal(runs.reduce((sum, run) => sum + runtime.current(run.id).supervision.activations, 0), 2);
  await until(() => runs.map(run => runtime.current(run.id).supervision), values => values.every(value => value.activations === 1 && !value.inFlight));
  assert.equal(supervisor.waiting.size, 0);
  assert.equal(runs.reduce((sum, run) => sum + runtime.current(run.id).usage.totals.supervisorTokens, 0), 90);
});

test("a cold live thread can be observed, steered and interrupted without starting a duplicate turn", async context => {
  const { root, client } = harness(context);
  const threadId = await client.newThread("example", { cwd: root });
  await client.message(threadId, "long-running task");
  const originalTurn = client.active.get(threadId).turnId;
  client.active.delete(threadId);
  client.loaded.delete(threadId);
  let resumeRequests = 0;
  const request = client.request.bind(client);
  client.request = (method, params) => { if (method === "thread/resume") resumeRequests++; return request(method, params); };
  await Promise.all([client.load(threadId), client.load(threadId), client.load(threadId)]);
  assert.equal(resumeRequests, 1);
  assert.equal(client.active.get(threadId).turnId, originalTurn);
  assert.equal(client.active.get(threadId).inherited, true);
  const steered = await client.message(threadId, "Finish after observing");
  assert.equal(steered.steered, true);
  assert.equal(steered.turnId, originalTurn);
  await client.message(threadId, "long-running again");
  client.active.delete(threadId);
  client.loaded.delete(threadId);
  await client.stop(threadId);
  await until(() => client.active.has(threadId), value => value === false);
});
