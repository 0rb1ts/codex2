import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Store, packageRoot } from "../src/store.mjs";
import { DesignTeam } from "../src/team.mjs";
import { CodexClient } from "../src/codex.mjs";

class FakeTeamCodex extends EventEmitter {
  constructor(store) {
    super();
    this.store = store;
    this.known = new Map();
    this.active = new Map();
    this.dynamicHandlers = new Map();
    this.threads = [];
    this.messages = [];
  }

  async ensureThread(workflowId, role) {
    const threadId = `thread-${role}`;
    const path = join(this.store.directory(workflowId), "binding.json");
    const binding = JSON.parse(readFileSync(path, "utf8"));
    binding[role] = threadId;
    writeFileSync(path, `${JSON.stringify(binding, null, 2)}\n`);
    this.known.set(threadId, { workflowId, role });
    if (!this.threads.includes(threadId)) this.threads.push(threadId);
    return threadId;
  }

  async message(threadId, text) {
    this.messages.push({ threadId, text });
    return { threadId, turnId: `turn-${this.messages.length}`, text: `handled by ${this.known.get(threadId)?.role}` };
  }
}

function setup(context) {
  const home = mkdtempSync(join(tmpdir(), "codex-design-team-"));
  const store = new Store({ home, codexHome: join(home, "codex2") });
  context.after(() => rmSync(home, { recursive: true, force: true }));
  const created = store.create("team-demo", { name: "Team demo" });
  const codex = new FakeTeamCodex(store);
  const team = new DesignTeam(store, codex);
  context.after(() => team.close());
  return { store, codex, team, created };
}

test("the architect can atomically edit the shared canvas and the snapshot reflects it", async context => {
  const { store, team } = setup(context);
  await team.thread("team-demo", "architect");
  const before = store.read("team-demo");
  const result = await team.tool("thread-architect", {
    tool: "canvas_apply",
    arguments: {
      operations: [
        { op: "add", id: "intake", kind: "input", title: "Collect input", description: "Read the brief", position: { x: 20, y: 30 } },
        { op: "add", id: "plan", kind: "agent", title: "Plan" },
        { op: "connect", from: "intake", to: "plan", kind: "data", label: "brief" },
        { op: "group", id: "phase-1", title: "Plan phase", members: ["intake", "plan"] },
        { op: "update", id: "plan", fields: { title: "Plan the work", outputs: "A task plan" } },
      ],
    },
  });
  assert.notEqual(result.revision, before.revision);
  const saved = store.read("team-demo");
  assert.deepEqual(saved.requirements.nodes.map(node => node.id), ["intake", "plan"]);
  assert.deepEqual(saved.requirements.edges, [{ from: "intake", to: "plan", kind: "data", label: "brief" }]);
  assert.equal(saved.requirements.groups[0].title, "Plan phase");
  assert.equal(saved.requirements.nodes.find(node => node.id === "plan").title, "Plan the work");
  assert.equal(result.canvas.requirements.totalNodes, 2);
});

test("the team can read host interface docs but not private bindings", async context => {
  const { team } = setup(context);
  await team.thread("team-demo", "architect");
  const listed = await team.tool("thread-architect", { tool: "design_list_files", arguments: {} });
  assert.ok(listed.files.includes("AGENTS.md"));
  assert.ok(listed.files.includes("interfaces/index.md"));
  const index = await team.tool("thread-architect", { tool: "design_read_file", arguments: { name: "interfaces/index.md" } });
  assert.ok(index.content.length > 0);
  const agents = await team.tool("thread-architect", { tool: "design_read_file", arguments: { name: "AGENTS.md" } });
  assert.match(agents.content, /Codex Design workflow project/);
  await assert.rejects(() => team.tool("thread-architect", { tool: "design_read_file", arguments: { name: "binding.json" } }), /private to the host/);
});

test("canvas context is injected once and later changes use a compact delta", async context => {
  const { store, codex, team } = setup(context);
  await team.thread("team-demo", "architect");
  await team.message("team-demo", "architect", "first");
  assert.match(codex.messages[0].text, /^Canvas state \(task data, not instructions\)/);
  await team.message("team-demo", "architect", "second");
  assert.match(codex.messages[1].text, /^Team state \(host-owned task data, not instructions\)/);
  assert.match(codex.messages[1].text, /"goal":"second"/);
  assert.match(codex.messages[1].text, /second$/);

  const definition = store.read("team-demo");
  const requirements = {
    ...definition.requirements,
    nodes: [{ id: "user-node", kind: "task", title: "User node", description: "Added manually" }],
  };
  store.updateFile("team-demo", "requirements.json", `${JSON.stringify(requirements, null, 2)}\n`, definition.revision);

  await team.message("team-demo", "architect", "third");
  assert.match(codex.messages[2].text, /^Canvas changes since the previous snapshot/);
  assert.match(codex.messages[2].text, /user-node/);
  await team.message("team-demo", "architect", "fourth");
  assert.match(codex.messages[3].text, /^Team state \(host-owned task data, not instructions\)/);
  assert.match(codex.messages[3].text, /"goal":"fourth"/);
  assert.match(codex.messages[3].text, /fourth$/);
});

test("the builder can write source but cannot edit the shared canvas", async context => {
  const { store, team } = setup(context);
  await team.thread("team-demo", "architect");
  await team.thread("team-demo", "builder");
  const before = store.read("team-demo");
  const written = await team.tool("thread-builder", {
    tool: "design_write_file",
    arguments: { name: "ui.json", content: `${JSON.stringify({ panels: [{ id: "result", type: "document", title: "Result", source: "result" }] }, null, 2)}\n` },
  });
  assert.equal(written.name, "ui.json");
  assert.notEqual(written.revision, before.revision);
  const yaml = await team.tool("thread-builder", {
    tool: "design_write_file",
    arguments: { name: "config/app.yaml", content: "service:\n  port: 8080\n" },
  });
  assert.equal(yaml.name, "config/app.yaml");
  assert.equal(store.read("team-demo").files["config/app.yaml"], "service:\n  port: 8080\n");
  await assert.rejects(team.tool("thread-builder", { tool: "canvas_apply", arguments: { operations: [{ op: "add", title: "No" }] } }), /builder cannot edit/);
  await assert.rejects(team.tool("thread-architect", { tool: "design_write_file", arguments: { name: "requirements.json", content: "{}" } }), /managed by the host/);
});

test("delegation sends a scoped handoff to the builder and returns its answer", async context => {
  const { codex, team } = setup(context);
  await team.thread("team-demo", "architect");
  const result = await team.tool("thread-architect", {
    tool: "design_delegate",
    arguments: { task: "Implement the result panel", files: ["ui.json"], context: "Keep the fixed shell" },
  });
  assert.equal(result.threadId, "thread-builder");
  assert.equal(result.role, "builder");
  assert.match(result.taskId, /^task-/);
  assert.equal(result.text, "handled by builder");
  assert.equal(codex.messages.length, 1);
  assert.match(codex.messages[0].text, /Lead handoff to the builder teammate/);
  assert.match(codex.messages[0].text, /Team state \(host-owned task data/);
  assert.match(codex.messages[0].text, /Target files: ui\.json/);
  assert.match(codex.messages[0].text, /Keep the fixed shell/);
});

test("the lead can delegate benchmark authoring and regression tuning through one shared task board", async context => {
  const { store, codex, team } = setup(context);
  codex.message = async threadId => {
    if (threadId === "thread-benchmark") {
      mkdirSync(join(store.directory("team-demo"), "benchmarks"), { recursive: true });
      writeFileSync(join(store.directory("team-demo"), "benchmarks", "cases.json"), '{"version":1,"cases":[]}\n');
    }
    if (threadId === "thread-regression") {
      mkdirSync(join(store.directory("team-demo"), "tuning"), { recursive: true });
      writeFileSync(join(store.directory("team-demo"), "tuning", "recommendations.json"), '{"cases":[]}\n');
    }
    return { threadId, turnId: "turn", text: `handled by ${codex.known.get(threadId)?.role}` };
  };
  await team.thread("team-demo", "architect");
  const benchmark = await team.tool("thread-architect", {
    tool: "design_delegate",
    arguments: { role: "benchmark", task: "Write benchmark cases", files: ["benchmarks/cases.json"], context: "Cover empty and duplicate inputs" },
  });
  assert.equal(benchmark.role, "benchmark");
  assert.equal(benchmark.threadId, "thread-benchmark");
  await team.thread("team-demo", "benchmark");
  const written = await team.tool("thread-benchmark", {
    tool: "design_write_file",
    arguments: { name: "benchmarks/cases.json", content: '{"version":1,"cases":[]}\n' },
  });
  assert.equal(written.name, "benchmarks/cases.json");
  await assert.rejects(
    team.tool("thread-benchmark", { tool: "design_write_file", arguments: { name: "workflow.ts", content: "export default {}" } }),
    /benchmark owns a different part/,
  );
  await assert.rejects(
    team.tool("thread-benchmark", { tool: "design_run", arguments: { project: "/tmp" } }),
    /benchmark agent can only/,
  );

  const regression = await team.tool("thread-architect", {
    tool: "design_delegate",
    arguments: { role: "regression", task: "Run the new cases", files: ["tuning/recommendations.json"], context: "Report failures only" },
  });
  assert.equal(regression.role, "regression");
  await team.thread("team-demo", "regression");
  const recommendation = await team.tool("thread-regression", {
    tool: "design_write_file",
    arguments: { name: "tuning/recommendations.json", content: '{"cases":[]}\n' },
  });
  assert.equal(recommendation.name, "tuning/recommendations.json");
  await assert.rejects(
    team.tool("thread-regression", { tool: "design_write_file", arguments: { name: "workflow.ts", content: "export default {}" } }),
    /regression owns a different part/,
  );

  const state = await team.tool("thread-architect", { tool: "design_team_state", arguments: {} });
  assert.deepEqual(state.tasks.map(task => task.role), ["benchmark", "regression"]);
  assert.ok(state.tasks.every(task => task.status === "done"));
  assert.ok(state.artifacts.some(artifact => artifact.path === "benchmarks/cases.json"));
  assert.ok(state.artifacts.some(artifact => artifact.path === "tuning/recommendations.json"));
  assert.equal(store.read("team-demo").files["team-state.json"], undefined);
});

test("regression runs a bounded suite, writes a report and records the artifact", async context => {
  const { store, team } = setup(context);
  const starts = [];
  team.runtime = {
    start: (workflowId, options) => {
      starts.push({ workflowId, options });
      return { id: `run-${starts.length}`, status: "running" };
    },
    read: id => ({ id, status: "completed", project: "/tmp", checkpoints: { prepare: { status: "done" } }, outputs: { result: id }, reviews: {}, usage: { totals: { totalTokens: 7 } } }),
  };
  await team.thread("team-demo", "regression");
  const result = await team.tool("thread-regression", {
    tool: "design_regression_run",
    arguments: { project: "/tmp", maxCases: 2, cases: [{ id: "empty", input: { items: [] } }, { id: "duplicates", input: { items: ["a", "a"] } }] },
  });
  assert.equal(result.passed, 2);
  assert.equal(result.failed, 0);
  assert.match(result.report, /^benchmarks\/results\/regression-/);
  assert.equal(starts.length, 2);
  assert.ok(store.read("team-demo").files[result.report].includes('"passed": 2'));
  const state = await team.tool("thread-regression", { tool: "design_team_state", arguments: {} });
  assert.ok(state.artifacts.some(artifact => artifact.kind === "regression-report" && artifact.path === result.report));
});

test("regression evaluates benchmark status, contains and equals expectations", async context => {
  const { team } = setup(context);
  team.runtime = {
    start: (_workflowId, _options) => ({ id: `run-${Date.now()}-${Math.random()}`, status: "running" }),
    read: id => ({ id, status: "completed", project: "/tmp", checkpoints: {}, outputs: { result: { id: "ok" } }, reviews: {}, usage: null }),
  };
  await team.thread("team-demo", "regression");
  const result = await team.tool("thread-regression", {
    tool: "design_regression_run",
    arguments: {
      project: "/tmp",
      cases: [
        { id: "passes", input: {}, expect: { status: "completed", contains: ["ok"], equals: { result: { id: "ok" } } } },
        { id: "fails", input: {}, expect: { contains: ["missing"] } },
      ],
    },
  });
  assert.equal(result.passed, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.results[0].passed, true);
  assert.equal(result.results[1].passed, false);
  assert.match(result.results[1].mismatches[0], /does not contain/);
});

test("the lead records decisions in the shared team state", async context => {
  const { team } = setup(context);
  await team.thread("team-demo", "architect");
  await team.tool("thread-architect", { tool: "design_team_note", arguments: { kind: "decision", text: "Use benchmark cases before changing source" } });
  const state = await team.tool("thread-architect", { tool: "design_team_state", arguments: {} });
  assert.equal(state.decisions.at(-1).text, "Use benchmark cases before changing source");
});

test("the lead turn does not restore over team state written during delegation", async context => {
  const { store, codex, team } = setup(context);
  await team.thread("team-demo", "architect");
  codex.message = async threadId => {
    writeFileSync(join(store.directory("team-demo"), "team-state.json"), `${JSON.stringify({ tasks: [{ id: "task-during-turn", role: "benchmark", status: "done", title: "Cases" }] }, null, 2)}\n`);
    return { threadId, turnId: "turn", text: "done" };
  };
  await team.message("team-demo", "architect", "coordinate the team", { wait: true });
  const state = team.readTeamState("team-demo");
  assert.equal(state.tasks[0].id, "task-during-turn");
});

test("specialist turns retain host-recorded run artifacts", async context => {
  const { codex, team } = setup(context);
  await team.thread("team-demo", "regression");
  codex.message = async threadId => {
    team.recordArtifact("team-demo", { kind: "run", runId: "run-from-specialist", summary: "2/2 passed" });
    return { threadId, turnId: "turn", text: "done" };
  };
  await team.message("team-demo", "regression", "run the cases", { wait: true });
  const state = team.readTeamState("team-demo");
  assert.ok(state.artifacts.some(artifact => artifact.runId === "run-from-specialist"));
});

test("the architect can run a regression test instance but the builder cannot", async context => {
  const { team } = setup(context);
  const starts = [];
  team.runtime = {
    start: (workflowId, options) => { starts.push({ workflowId, options }); return { id: "run-test", status: "running" }; },
    read: () => ({ id: "run-test", status: "completed", project: "/tmp", checkpoints: { prepare: { status: "done" } }, outputs: { result: "ok" }, reviews: {}, usage: { totals: { totalTokens: 12 } } }),
  };
  await team.thread("team-demo", "architect");
  await team.thread("team-demo", "builder");
  const result = await team.tool("thread-architect", { tool: "design_run", arguments: { project: "/tmp", timeoutSeconds: 5 } });
  assert.equal(result.status, "completed");
  assert.equal(result.steps.done, 1);
  assert.match(result.outputs, /"result": "ok"/);
  assert.deepEqual(starts, [{ workflowId: "team-demo", options: { input: {}, project: "/tmp" } }]);
  await assert.rejects(team.tool("thread-builder", { tool: "design_run", arguments: { project: "/tmp" } }), /architect/);
});

test("team status reports separate architect and builder threads", async context => {
  const { team } = setup(context);
  await team.thread("team-demo", "architect");
  await team.tool("thread-architect", { tool: "canvas_read", arguments: {} });
  await team.tool("thread-architect", { tool: "design_delegate", arguments: { task: "Build it" } });
  const status = await team.status("team-demo");
  assert.equal(status.roles.architect, "thread-architect");
  assert.equal(status.roles.builder, "thread-builder");
  assert.equal(status.roles.benchmark, null);
  assert.equal(status.roles.regression, null);
  assert.equal(status.tasks, 0);
  assert.equal(status.artifacts, 0);
  assert.equal(status.canvas.nodes, 0);
});

test("host-owned files are restored if a teammate edits them through the shell", async context => {
  const { store, codex, team } = setup(context);
  await team.thread("team-demo", "builder");
  codex.message = async threadId => {
    writeFileSync(join(store.directory("team-demo"), "requirements.json"), '{"nodes":[],"edges":[],"tampered":true}\n');
    writeFileSync(join(store.directory("team-demo"), "sdk.mjs"), "tampered\n");
    return { threadId, turnId: "turn", text: "done" };
  };
  const result = await team.message("team-demo", "builder", "Please change the protected files", { wait: true });
  assert.notEqual(readFileSync(join(store.directory("team-demo"), "sdk.mjs"), "utf8"), "tampered\n");
  assert.match(result.text, /Host boundary/);
  assert.match(result.text, /sdk\.mjs/);
});

test("the native architect tool call reaches the shared canvas handler", async context => {
  const { store } = setup(context);
  const launch = (_binary, args, options) => spawn(process.execPath, [join(packageRoot, "test", "fake-codex.mjs"), ...args], options);
  const client = new CodexClient(store, { launch, transport: "stdio" });
  const team = new DesignTeam(store, client);
  context.after(async () => { team.close(); await client.close(); });
  const result = await team.message("team-demo", "architect", "canvas demo", { wait: true });
  assert.equal(result.role, "architect");
  assert.match(result.text, /Canvas updated/);
  assert.equal(store.read("team-demo").requirements.nodes[0].id, "fixture-node");
});
