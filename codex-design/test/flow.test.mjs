import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { Store } from "../src/store.mjs";
import { Runtime } from "../src/runtime.mjs";
import { Supervisor } from "../src/supervisor.mjs";
import { createFlow, putFlowNode, connectFlow, validateFlow, projectFlowEvent, legacyFlow } from "../src/flow.mjs";
import { applyFlowOperations } from "../src/canvas.mjs";

function fixture(context) {
  const root = mkdtempSync(join(tmpdir(), "codex-design-flow-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new Store({ home: join(root, "design"), codexHome: join(root, "codex2") });
  store.create("demo", { project: root });
  const codex = new EventEmitter(); codex.known = new Map(); codex.active = new Map(); codex.stop = async () => {};
  const runtime = new Runtime(store, codex);
  context.after(() => runtime.close());
  return { store, runtime, codex };
}

function save(store, file, content) { store.updateFile("demo", file, typeof content === "string" ? content : JSON.stringify(content), store.read("demo").revision); }
async function until(runtime, id, predicate) {
  for (let attempt = 0; attempt < 160; attempt++) { const run = runtime.read(id); if (predicate(run)) return run; if (run.status === "failed") assert.fail(run.error); await delay(25); }
  assert.fail("Run did not reach expected state");
}

test("workflow graph validation, portable import and invalid saves preserve the current graph", context => {
  const { store } = fixture(context);
  const graph = { nodes: [{ id: "stage", kind: "group", title: "Stage" }, { id: "read", title: "Read", kind: "task", parent: "stage" }], edges: [{ from: "stage", to: "read", kind: "contains" }] };
  save(store, "flow.json", graph);
  assert.throws(() => save(store, "flow.json", { nodes: graph.nodes, edges: [{ from: "missing", to: "read" }] }), /missing node/);
  assert.deepEqual(store.read("demo").flow, graph);
  const bundle = store.export("demo");
  assert.deepEqual(JSON.parse(bundle.files["flow.json"]), graph);
  const copy = store.import(bundle, { id: "copied", project: store.read("demo").binding.project });
  assert.deepEqual(copy.flow, graph);
  delete bundle.files["flow.json"];
  const legacy = store.import(bundle, { id: "older", project: copy.binding.project });
  assert.deepEqual(legacy.flow, { nodes: [], edges: [] });
  assert.throws(() => validateFlow({ nodes: [{ id: "a", title: "A", parent: "b" }, { id: "b", title: "B", parent: "a" }], edges: [] }), /parent cycle/);
});

test("graph nodes declare validated live controls and flow operations preserve them", () => {
  const controls = [
    { key: "parallelism", label: "Parallel workers", type: "range", min: 1, max: 16, step: 1, value: 4 },
    { key: "mode", label: "Mode", type: "select", options: ["fast", { value: "careful", label: "Careful" }], value: "fast" },
    { key: "notify", label: "Notify", type: "checkbox", value: true },
  ];
  const graph = createFlow({ nodes: [{ id: "summaries", kind: "parallel", title: "Summarize", controls }], edges: [] });
  assert.deepEqual(graph.nodes[0].controls, controls);
  assert.throws(() => validateFlow({ nodes: [{ id: "bad", title: "Bad", controls: [{ key: "x", type: "range", min: 5, max: 1 }] }], edges: [] }), /min must not exceed max/);
  assert.throws(() => validateFlow({ nodes: [{ id: "bad", title: "Bad", controls: [{ key: "x", type: "select", options: ["a", "a"] }] }], edges: [] }), /unique string values/);
  assert.throws(() => validateFlow({ nodes: [{ id: "bad", title: "Bad", controls: [{ key: "x" }, { key: "x" }] }], edges: [] }), /Duplicate runtime control/);
  const next = applyFlowOperations({ nodes: [], edges: [] }, [{ op: "add", id: "reader", title: "Reader", fields: { controls } }]);
  assert.deepEqual(next.nodes[0].controls, controls);
});

test("execution events preserve explicitly authored task group ownership", () => {
  const flow = createFlow({ nodes: [{ id: "cases", kind: "parallel", title: "Cases" }], edges: [] });
  putFlowNode(flow, "case-c001", { kind: "group", title: "Case c001", parent: "cases" });
  for (const [id, kind] of [["locate-c001", "agent"], ["check-c001", "task"], ["review-c001", "review"]]) {
    putFlowNode(flow, id, { kind, title: id, parent: "case-c001" });
  }
  const run = {
    flow,
    checkpoints: { check: { nodeId: "check-c001", startedAt: new Date().toISOString() } },
    agents: { "locate:1": { key: "locate", attempt: 1, nodeId: "locate-c001", threadId: "thread", status: "running", startedAt: new Date().toISOString() } },
    reviews: { review: { nodeId: "review-c001", question: "Accept?" } },
    outputs: {},
  };
  projectFlowEvent(run, { type: "step.started", key: "check", parent: "cases" });
  projectFlowEvent(run, { type: "agent.started", key: "locate", threadId: "thread", parent: "cases" });
  projectFlowEvent(run, { type: "review.requested", key: "review", parent: "cases" });
  for (const id of ["locate-c001", "check-c001", "review-c001"]) {
    assert.equal(flow.nodes.find(node => node.id === id).parent, "case-c001");
    assert.ok(flow.edges.some(edge => edge.from === "case-c001" && edge.to === id && edge.kind === "contains"));
    assert.ok(!flow.edges.some(edge => edge.from === "cases" && edge.to === id && edge.kind === "contains"));
  }
  run.checkpoints.observed = { startedAt: new Date().toISOString() };
  projectFlowEvent(run, { type: "step.started", key: "observed", parent: "cases" });
  assert.equal(flow.nodes.find(node => node.id === "step/observed").parent, "cases");
});

test("interface upgrades preserve business helpers and instructions and never follow symlinks", context => {
  const { store } = fixture(context);
  const directory = store.directory("demo");
  writeFileSync(join(directory, "sdk.mjs"), "export const customHelper = true;\n");
  writeFileSync(join(directory, "AGENTS.md"), "Project instructions remain unchanged.\n");
  store.syncInterfaces(directory);
  assert.equal(readFileSync(join(directory, "sdk.mjs"), "utf8"), "export const customHelper = true;\n");
  assert.equal(readFileSync(join(directory, "AGENTS.md"), "utf8"), "Project instructions remain unchanged.\n");
  assert.match(readFileSync(join(directory, "interfaces", "graph.md"), "utf8"), /ctx.graph.node/);
  const target = join(directory, "canary.txt");
  writeFileSync(target, "Must not be overwritten");
  rmSync(join(directory, "interfaces", "graph.md"));
  symlinkSync(target, join(directory, "interfaces", "graph.md"));
  assert.throws(() => store.syncInterfaces(directory), /symlinks/);
  assert.equal(readFileSync(target, "utf8"), "Must not be overwritten");
});

test("dynamic graph upserts preserve identity, validate parents and deduplicate connections", () => {
  const graph = createFlow();
  putFlowNode(graph, "stage", { kind: "group", title: "Stage" });
  putFlowNode(graph, "a", { parent: "stage", title: "First" });
  putFlowNode(graph, "b", { after: "a", title: "Second" });
  putFlowNode(graph, "b", { status: "completed", data: { count: 3 } });
  connectFlow(graph, "a", "b", { label: "next" });
  assert.equal(graph.nodes.length, 3);
  assert.equal(graph.edges.filter(edge => edge.from === "a" && edge.to === "b").length, 1);
  assert.equal(graph.nodes.find(node => node.id === "b").status, "completed");
  assert.throws(() => putFlowNode(graph, "stage", { parent: "a" }), /parent cycle/);
  assert.throws(() => connectFlow(graph, "missing", "a"), /both graph nodes/);
});

test("live graph records parallel branches, loop iterations, artifacts and human review without replaying finished work", async context => {
  const { store, runtime } = fixture(context);
  save(store, "flow.json", { nodes: [{ id: "discover", title: "Discover", kind: "task" }, { id: "readers", title: "Read in parallel", kind: "parallel" }], edges: [{ from: "discover", to: "readers" }] });
  save(store, "workflow.ts", `import {defineWorkflow} from './sdk.mjs'; export default defineWorkflow({async run(ctx){
    const items=await ctx.step('discover',()=>[1,2]);
    const results=await ctx.parallel(items,item=>ctx.step('read-'+item,async()=>{await ctx.publish('article-'+item,{summary:'Article '+item});return item*2;}),{key:'readers',concurrency:2});
    await ctx.repeat('refine',{maxIterations:3},async iteration=>{await ctx.graph.node('choice-'+iteration,{kind:'decision',title:'Choice '+iteration,status:'completed',data:{iteration}});return {done:iteration===1,value:iteration};});
    const decision=await ctx.review('accept','Accept the report?'); if(!decision.approved)throw Error('Rejected');
    await ctx.publish('report',results,{from:'readers'});return results;
  }});`);
  const run = runtime.start("demo");
  const waiting = await until(runtime, run.id, value => value.status === "waiting_review");
  const nodes = new Map(waiting.flow.nodes.map(node => [node.id, node]));
  assert.equal(nodes.get("discover").status, "completed");
  assert.equal(nodes.get("step/read-1").parent, "readers");
  assert.equal(nodes.get("step/read-2").parent, "readers");
  assert.equal(nodes.get("loop/refine").data.iterations, 2);
  assert.equal(nodes.get("choice-1").parent, "step/refine:1");
  assert.equal(nodes.get("review/accept").status, "waiting_review");
  assert.ok(waiting.flow.edges.some(edge => edge.from === "step/read-1" && edge.to === "output/article-1"));
  assert.ok(!waiting.flow.edges.some(edge => edge.from === "step/read-1" && edge.to === "step/read-2"));
  const ids = waiting.flow.nodes.map(node => node.id).sort();
  runtime.stop(run.id);
  await until(runtime, run.id, value => value.status === "cancelled");
  runtime.resume(run.id);
  const resumed = await until(runtime, run.id, value => value.status === "waiting_review");
  assert.deepEqual(resumed.flow.nodes.map(node => node.id).sort(), ids);
  assert.equal(resumed.flow.nodes.find(node => node.id === "output/article-1").updates, 1);
  save(store, "flow.json", { nodes: [{ id: "unrelated", title: "A new design" }], edges: [] });
  runtime.review(run.id, { key: "accept", approved: true });
  const completed = await until(runtime, run.id, value => value.status === "completed");
  assert.deepEqual(completed.result, [2, 4]);
  assert.ok(!completed.flow.nodes.some(node => node.id === "unrelated"));
  assert.equal(completed.flow.nodes.find(node => node.id === "output/report").refs.output, "report");
  assert.equal(runtime.events(run.id).events.filter(event => event.type === "step.started").length, 5);
});

test("runtime can add task nodes as work is discovered and link each successor", async context => {
  const { store, runtime } = fixture(context);
  save(store, "workflow.ts", `import {defineWorkflow} from './sdk.mjs';export default defineWorkflow({async run(ctx){let previous=null;for(let index=1;index<=3;index++){const id='item-'+index;await ctx.graph.node(id,{title:'Item '+index,...(previous?{after:previous}:{})});await ctx.step('process-'+index,()=>({index}),{node:id});await ctx.publish('result-'+index,{index},{from:id});previous=id;}return {count:3};}});`);
  const run = runtime.start("demo");
  const completed = await until(runtime, run.id, value => value.status === "completed");
  for (let index = 1; index <= 3; index++) assert.equal(completed.flow.nodes.find(node => node.id === `item-${index}`).status, "completed");
  assert.ok(completed.flow.edges.some(edge => edge.from === "item-1" && edge.to === "item-2"));
  assert.ok(completed.flow.edges.some(edge => edge.from === "item-2" && edge.to === "item-3"));
});

test("mixed case output, review and action keys work through the real runtime", async context => {
  const { store, runtime } = fixture(context);
  save(store, "workflow.ts", `import {defineWorkflow} from './sdk.mjs';export default defineWorkflow({async run(){throw Error('Use action');},actions:{'review/Accept':async ctx=>{await ctx.publish('source-S1',{valid:true});await ctx.review('HumanReview','Check the result');return {accepted:true};}}});`);
  const run = runtime.start("demo", { action: "review/Accept" });
  const waiting = await until(runtime, run.id, value => value.status === "waiting_review");
  assert.deepEqual(waiting.outputs["source-S1"], { valid: true });
  assert.equal(waiting.reviews.HumanReview.question, "Check the result");
  runtime.review(run.id, { key: "HumanReview", approved: true });
  const completed = await until(runtime, run.id, value => value.status === "completed");
  assert.deepEqual(completed.result, { accepted: true });
});

test("older records remain viewable and automatic graph overflow does not discard saved results", () => {
  const run = { checkpoints: { read: { status: "done", value: 42 } }, agents: {}, reviews: {}, outputs: { report: "Saved report" } };
  const old = legacyFlow(run);
  assert.equal(old.legacy, true);
  assert.equal(old.nodes.find(node => node.id === "step/read").status, "completed");
  assert.equal(old.nodes.find(node => node.id === "output/report").refs.output, "report");
  run.flow = old;
  old.nodes.find(node => node.id === "step/read").refs.worker = "reader:1";
  projectFlowEvent(run, { type: "step.reused", key: "read" });
  assert.equal(old.nodes.find(node => node.id === "step/read").refs.worker, "reader:1");
  run.flow = createFlow({ nodes: Array.from({ length: 5000 }, (_, index) => ({ id: `n-${index}`, title: `Node ${index}` })), edges: [] });
  assert.doesNotThrow(() => projectFlowEvent(run, { type: "step.started", key: "read" }));
  assert.equal(run.flow.nodes.length, 5000);
  assert.equal(run.flow.omittedUpdates, 1);
  assert.equal(run.checkpoints.read.value, 42);
});

test("Supervisor graph inspection stays scoped and preserves declared group titles", async context => {
  const { store, runtime, codex } = fixture(context);
  save(store, "flow.json", { nodes: [{ id: "readers", title: "Independent readers", kind: "parallel" }], edges: [] });
  save(store, "workflow.ts", `import {defineWorkflow} from './sdk.mjs';export default defineWorkflow({async run(ctx){return ctx.parallel([1,2],item=>ctx.step('read-'+item,()=>item),{key:'readers'});}});`);
  const run = runtime.start("demo");
  await until(runtime, run.id, value => value.status === "completed");
  const supervisor = new Supervisor(runtime, codex);
  context.after(() => supervisor.close());
  const current = runtime.current(run.id);
  supervisor.state(current).threadId = "supervisor-test";
  runtime.save(current);
  codex.known.set("supervisor-test", { role: "supervisor", runId: run.id });
  const result = await supervisor.tool("supervisor-test", { tool: "design_inspect", arguments: { section: "graph", node: "readers" } });
  assert.equal(result.node.title, "Independent readers");
  assert.equal(result.node.status, "completed");
  assert.equal(result.outgoing.filter(edge => edge.kind === "contains").length, 2);
  await assert.rejects(supervisor.tool("unknown", { tool: "design_inspect", arguments: { section: "graph" } }), /assigned Supervisor/);
});
