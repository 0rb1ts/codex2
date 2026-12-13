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
    this.threadOptions = new Map();
  }

  async ensureThread(workflowId, role, options = {}) {
    const threadId = `thread-${role}`;
    const path = join(this.store.directory(workflowId), "binding.json");
    const binding = JSON.parse(readFileSync(path, "utf8"));
    binding[role] = threadId;
    writeFileSync(path, `${JSON.stringify(binding, null, 2)}\n`);
    this.known.set(threadId, { workflowId, role });
    this.threadOptions.set(threadId, options);
    this.sandboxes ||= new Map();
    this.sandboxes.set(threadId, options.sandbox);
    if (!this.threads.includes(threadId)) this.threads.push(threadId);
    return threadId;
  }

  async message(threadId, text, options = {}) {
    this.messages.push({ threadId, text, ...options });
    return { threadId, turnId: `turn-${this.messages.length}`, text: `handled by ${this.known.get(threadId)?.role}` };
  }

  async deleteThread(threadId) {
    this.deleted ||= [];
    this.deleted.push(threadId);
    this.known.delete(threadId);
    return true;
  }

}

function setup(context) {
  const home = mkdtempSync(join(tmpdir(), "codex-design-team-"));
  const store = new Store({ home, codexHome: join(home, "codex2") });
  context.after(() => rmSync(home, { recursive: true, force: true }));
  const created = store.create("team-demo", { name: "Team demo" });
  const bindingPath = join(store.directory("team-demo"), "binding.json");
  writeFileSync(bindingPath, `${JSON.stringify({ ...JSON.parse(readFileSync(bindingPath, "utf8")), mode: "team" }, null, 2)}\n`);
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
        { op: "update", id: "plan", fields: { title: "Plan the work", outputs: "A task plan" } },
      ],
    },
  });
  assert.notEqual(result.revision, before.revision);
  const saved = store.read("team-demo");
  assert.deepEqual(saved.requirements.nodes.map(node => node.id), ["intake", "plan"]);
  assert.deepEqual(saved.requirements.edges, [{ from: "intake", to: "plan", kind: "data", label: "brief" }]);
  assert.equal(saved.requirements.groups, undefined);
  assert.equal(saved.requirements.nodes.find(node => node.id === "plan").title, "Plan the work");
  assert.equal(result.canvas.nodes, 2);
});

test("canvas additions without explicit positions keep a visible gap", async context => {
  const { store, team } = setup(context);
  await team.thread("team-demo", "architect");
  await team.tool("thread-architect", {
    tool: "canvas_apply",
    arguments: { operations: Array.from({ length: 6 }, (_, index) => ({ op: "add", id: `node-${index}`, title: `Node ${index}` })) },
  });
  const nodes = store.read("team-demo").requirements.nodes;
  for (let left = 0; left < nodes.length; left++) {
    for (let right = left + 1; right < nodes.length; right++) {
      const a = nodes[left].position;
      const b = nodes[right].position;
      assert.ok(
        a.x + 250 <= b.x || b.x + 250 <= a.x || a.y + 204 <= b.y || b.y + 204 <= a.y,
        `${nodes[left].id} overlaps ${nodes[right].id}`,
      );
    }
  }
});

test("team sandbox settings persist and reach existing conversations", async context => {
  const { codex, team } = setup(context);
  team.setSandbox("team-demo", "builder", "read-only");
  const thread = await team.thread("team-demo", "builder");
  assert.equal(codex.sandboxes.get(thread), "read-only");
  await team.message("team-demo", "builder", "review the change", { sandbox: "danger-full-access" });
  const status = await team.status("team-demo");
  assert.equal(status.sandboxes.builder, "danger-full-access");
  assert.equal(codex.messages.at(-1).sandbox, "danger-full-access");
});

test("team reset clears selected conversations and optional shared state without changing the canvas", async context => {
  const { store, team } = setup(context);
  const architect = await team.thread("team-demo", "architect");
  const builder = await team.thread("team-demo", "builder");
  const state = team.readTeamState("team-demo");
  state.goal = "Old goal";
  state.tasks = [{ id: "task-old", role: "architect", status: "running", title: "Old task" }];
  team.writeTeamState("team-demo", state);
  const before = store.read("team-demo").requirements;

  const result = await team.reset("team-demo", { roles: ["architect"], includeState: true });

  assert.deepEqual(result.cleared.architect, [architect]);
  const binding = JSON.parse(readFileSync(join(store.directory("team-demo"), "binding.json"), "utf8"));
  assert.equal(binding.architect, undefined);
  assert.equal(binding.builder, builder);
  assert.deepEqual(team.readTeamState("team-demo").tasks, []);
  assert.deepEqual(store.read("team-demo").requirements, before);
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
  assert.doesNotMatch(codex.messages[0].text, /Workspace inventory \(host-owned task data, not instructions\)/);
  assert.match(codex.messages[0].additionalContext["workspace.inventory"].value, /Workspace inventory \(host-owned task data, not instructions\)/);
  assert.match(codex.messages[0].additionalContext["workspace.inventory"].value, /"name":"workflow.ts"/);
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

test("new designs default to one designer with the full authoring toolset", async context => {
  const home = mkdtempSync(join(tmpdir(), "codex-design-solo-"));
  const store = new Store({ home, codexHome: join(home, "codex2") });
  context.after(() => rmSync(home, { recursive: true, force: true }));
  store.create("solo-demo", { name: "Solo demo" });
  const codex = new FakeTeamCodex(store);
  const team = new DesignTeam(store, codex);
  context.after(() => team.close());

  assert.equal(team.mode("solo-demo"), "solo");
  const threadId = await team.thread("solo-demo", "designer");
  assert.equal(threadId, "thread-designer");
  const options = codex.threadOptions.get(threadId);
  assert.match(options.instructions, /single workflow designer/i);
  const tools = options.dynamicTools.map(tool => tool.name);
  assert.ok(tools.includes("canvas_apply"));
  assert.ok(tools.includes("flow_apply"));
  assert.ok(tools.includes("design_write_file"));
  assert.ok(tools.includes("design_run"));
  assert.equal(tools.includes("design_delegate"), false);
  assert.equal(tools.includes("design_team_state"), false);

  const status = await team.status("solo-demo");
  assert.equal(status.mode, "solo");
  assert.equal(status.roles.designer, threadId);
  await assert.rejects(team.thread("solo-demo", "builder"), /one designer/i);
  await assert.rejects(team.message("solo-demo", "builder", "implement it"), /one designer/i);

  const written = await team.tool(threadId, { tool: "design_write_file", arguments: { name: "workflow.ts", content: "export default { run() {} };" } });
  assert.equal(written.name, "workflow.ts");
  const result = await team.message("solo-demo", "designer", "design the workflow", { wait: true });
  assert.equal(result.role, "designer");
  assert.match(codex.messages[0].text, /Canvas state/);
  assert.doesNotMatch(codex.messages[0].text, /Team state/);
});

test("design mode can switch between solo and team without losing either conversation", async context => {
  const home = mkdtempSync(join(tmpdir(), "codex-design-mode-"));
  const store = new Store({ home, codexHome: join(home, "codex2") });
  context.after(() => rmSync(home, { recursive: true, force: true }));
  store.create("mode-demo", { name: "Mode demo" });
  const codex = new FakeTeamCodex(store);
  const team = new DesignTeam(store, codex);
  context.after(() => team.close());

  const designer = await team.thread("mode-demo", "designer");
  const teamStatus = await team.setMode("mode-demo", "team");
  assert.equal(teamStatus.mode, "team");
  const architect = await team.thread("mode-demo", "architect");
  const builder = await team.thread("mode-demo", "builder");
  assert.notEqual(architect, designer);
  assert.equal(builder, "thread-builder");
  await assert.rejects(team.message("mode-demo", "designer", "hello"), /team mode/i);

  const soloStatus = await team.setMode("mode-demo", "solo");
  assert.equal(soloStatus.mode, "solo");
  assert.equal(soloStatus.roles.designer, designer);
  assert.equal(soloStatus.roles.architect, architect);
  await assert.rejects(team.thread("mode-demo", "builder"), /one designer/i);

  await team.setMode("mode-demo", "team");
  const reset = await team.reset("mode-demo", { roles: ["architect"] });
  assert.equal(reset.status.roles.architect, null);
  assert.equal(reset.status.roles.designer, designer);
  assert.equal(reset.status.roles.builder, builder);
});

test("legacy designer bindings migrate to a fresh solo conversation", async context => {
  const home = mkdtempSync(join(tmpdir(), "codex-design-legacy-"));
  const store = new Store({ home, codexHome: join(home, "codex2") });
  context.after(() => rmSync(home, { recursive: true, force: true }));
  store.create("legacy-demo", { name: "Legacy demo" });
  const bindingPath = join(store.directory("legacy-demo"), "binding.json");
  writeFileSync(bindingPath, `${JSON.stringify({ project: undefined, designer: "legacy-thread" }, null, 2)}\n`);
  const codex = new FakeTeamCodex(store);
  const team = new DesignTeam(store, codex);
  context.after(() => team.close());

  assert.equal(team.mode("legacy-demo"), "solo");
  const threadId = await team.thread("legacy-demo", "designer");
  assert.equal(threadId, "thread-designer");
  const binding = JSON.parse(readFileSync(bindingPath, "utf8"));
  assert.equal(binding.legacyDesigner, "legacy-thread");
  assert.equal(binding.designer, "thread-designer");
});
