import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { atomicJson, contentKey, digest, identifier, maxBytes, packageRoot, readJson } from "./store.mjs";
import { appendEvent, readEvents, readPreviousEvents } from "./events.mjs";
import { createFlow, legacyFlow, projectFlowEvent, putFlowNode, connectFlow, graphNodeId } from "./flow.mjs";

const meteredTools = new Set(["commandExecution", "mcpToolCall", "dynamicToolCall", "webSearch"]);
const terminalRunStatuses = new Set(["completed", "failed", "cancelled", "interrupted"]);

export class Runtime extends EventEmitter {
  constructor(store, codex) {
    super();
    this.store = store;
    this.codex = codex;
    this.children = new Map();
    this.reviews = new Map();
    this.agentCount = 0;
    this.workerBudgets = new Map();
    for (const entry of readdirSync(join(store.home, "runs"), { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^run-[a-z0-9-]+$/.test(entry.name)) continue;
      try {
        const run = this.read(entry.name);
        if (["running", "stopping", "waiting_review", "pausing", "paused"].includes(run.status)) {
          run.status = "interrupted";
          run.error = "The host stopped. Inspect unfinished effects before resuming.";
          projectFlowEvent(run, { type: "run.interrupted", error: run.error });
          this.save(run);
        }
        for (const agent of Object.values(run.agents)) this.codex.known.set(agent.threadId, { workflowId: run.workflowId, runId: run.id, role: "worker" });
      } catch (error) {
        this.emit("change", { kind: "storage", error: error.message });
      }
    }
    this.onAgentRecord = ({ threadId, event }) => {
      const binding = this.codex.known.get(threadId);
      if (!binding?.runId) return;
      this.event(binding.runId, { type: "agent.event", threadId, event });
      if (["thread/tokenUsage/updated", "turn/completed"].includes(event.method)) this.recordUsage(binding.runId, threadId, binding.role, event);
      this.recordWorkerTool(threadId, event);
    };
    codex.on("record", this.onAgentRecord);
  }

  recordWorkerTool(threadId, event) {
    const budget = this.workerBudgets.get(threadId);
    if (!budget || event.method !== "item/completed" || !meteredTools.has(event.params?.item?.type)) return;
    const worker = budget.run.agents[budget.recordKey];
    if (!worker || worker.status !== "running") return;
    worker.toolCalls = (worker.toolCalls || 0) + 1;
    if (worker.toolCalls % 5 === 0 && worker.toolCalls < budget.limit) this.save(budget.run);
    if (worker.toolCalls === budget.limit) {
      this.save(budget.run);
      this.event(budget.run.id, { type: "agent.tool_budget_reached", key: worker.key, threadId, toolCalls: worker.toolCalls, limit: budget.limit });
      this.codex.steerActive(threadId, `Automated tool-budget notice: ${budget.limit} completed calls reached. Do not use more tools; return your best final answer in the required format now.`).catch(error => this.event(budget.run.id, { type: "agent.tool_budget_notice_failed", key: worker.key, error: error.message }));
    } else if (worker.toolCalls === budget.limit + 5 && !budget.stopped) {
      budget.stopped = true;
      worker.budgetExceeded = true;
      this.save(budget.run);
      this.event(budget.run.id, { type: "agent.tool_budget_exceeded", key: worker.key, threadId, toolCalls: worker.toolCalls, limit: budget.limit });
      this.codex.stop(threadId).catch(error => this.event(budget.run.id, { type: "agent.tool_budget_stop_failed", key: worker.key, error: error.message }));
    }
  }

  directory(id) {
    if (!/^run-[a-z0-9-]{1,64}$/.test(id)) throw new Error("Invalid run ID");
    return join(this.store.home, "runs", id);
  }

  read(id) {
    const run = readJson(join(this.directory(id), "state.json"));
    run.flow ||= legacyFlow(run);
    return run;
  }

  save(run) {
    run.updatedAt = new Date().toISOString();
    atomicJson(join(this.directory(run.id), "state.json"), run);
    const { id, workflowId, status, createdAt, updatedAt, error, revision, action } = run;
    atomicJson(join(this.directory(run.id), "summary.json"), { id, workflowId, status, createdAt, updatedAt, error, revision, action });
    this.emit("change", { kind: "run", workflowId: run.workflowId, runId: run.id });
  }

  event(id, event) {
    if (/^(step\.|agent\.(started|completed|failed|interrupted)|data\.updated|review\.|run\.(failed|interrupted|cancelled|completed))/.test(event.type)) {
      const run = this.current(id);
      const next = { ...run, flow: structuredClone(run.flow) };
      try {
        if (projectFlowEvent(next, event)) {
          this.ensurePayload(next);
          run.flow = next.flow;
          this.save(run);
        }
      } catch (error) {
        run.flow.warning = `Graph update omitted: ${error.message}. Execution records remain available.`;
        this.save(run);
      }
    }
    const recorded = { id: randomUUID(), ...event };
    appendEvent(join(this.directory(id), "events.jsonl"), recorded);
    this.emit("change", { kind: "run", runId: id });
    this.emit("transition", { runId: id, event: recorded });
  }

  events(id, after = 0, { tail = false, before } = {}) {
    this.read(id);
    const path = join(this.directory(id), "events.jsonl");
    return tail || before !== undefined ? readPreviousEvents(path, before) : readEvents(path, after);
  }

  list(workflowId) {
    identifier(workflowId);
    return readdirSync(join(this.store.home, "runs"), { withFileTypes: true }).filter(entry => entry.isDirectory() && /^run-[a-z0-9-]+$/.test(entry.name)).flatMap(entry => {
      try {
        const path = join(this.directory(entry.name), "summary.json");
        const run = existsSync(path) ? readJson(path) : this.read(entry.name);
        if (run.workflowId !== workflowId) return [];
        const { id, status, createdAt, updatedAt, error, revision, action } = run;
        return [{ id, status, createdAt, updatedAt, error, revision, action }];
      } catch { return []; }
    }).sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  listAll() {
    return readdirSync(join(this.store.home, "runs"), { withFileTypes: true }).filter(entry => entry.isDirectory() && /^run-[a-z0-9-]+$/.test(entry.name)).flatMap(entry => {
      try {
        const path = join(this.directory(entry.name), "summary.json");
        const run = existsSync(path) ? readJson(path) : this.read(entry.name);
        const { id, workflowId, status, createdAt, updatedAt, error, revision, action } = run;
        return [{ id, workflowId, status, createdAt, updatedAt, error, revision, action }];
      } catch { return []; }
    }).sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  }

  start(workflowId, { input = {}, action = null, project } = {}) {
    if (action !== null) contentKey(action, "Workflow action");
    const snapshot = this.store.read(workflowId);
    project = this.store.project(project ?? snapshot.binding.project);
    return this.createRun({
      workflowId,
      revision: snapshot.revision,
      files: snapshot.files,
      entry: snapshot.manifest.entry,
      ui: snapshot.ui,
      flow: snapshot.flow,
      input,
      action,
      project,
    });
  }

  createRun({ workflowId, revision, files, entry, ui, flow, input = {}, action = null, project }) {
    if (Buffer.byteLength(JSON.stringify(input)) > maxBytes / 4) throw new Error("Input exceeds 2 MiB; use file references");
    const id = `run-${randomUUID()}`;
    const source = join(this.directory(id), "source");
    mkdirSync(source, { recursive: true, mode: 0o700 });
    for (const [name, content] of Object.entries(files)) {
      const target = join(source, name);
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, content, { mode: 0o600 });
    }
    for (const name of ["sdk.mjs", "sdk.d.ts"]) writeFileSync(join(source, name), readFileSync(join(packageRoot, name)));
    atomicJson(join(source, "package.json"), { type: "module", private: true });
    const run = { id, workflowId, revision, project, entry, input, action, status: "running", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), checkpoints: {}, outputs: {}, agents: {}, reviews: {}, ui, error: null };
    run.flow = createFlow(flow);
    this.ensurePayload(run);
    this.save(run);
    this.event(id, { type: "run.started", revision: run.revision });
    this.launch(run);
    return run;
  }

  rerun(id) {
    this.settle(id, "Stop the instance before rerunning it");
    const previous = this.read(id);
    const source = join(this.directory(id), "source");
    if (!existsSync(source)) throw new Error("The pinned source snapshot is missing");
    const nextId = `run-${randomUUID()}`;
    const target = join(this.directory(nextId), "source");
    mkdirSync(join(this.directory(nextId)), { recursive: true, mode: 0o700 });
    cpSync(source, target, { recursive: true });
    const declared = {
      nodes: (previous.flow?.nodes || []).filter(node => node.origin === "declared").map(node => ({ ...structuredClone(node), status: undefined, origin: undefined })),
      edges: (previous.flow?.edges || []).filter(edge => {
        const ids = new Set((previous.flow?.nodes || []).filter(node => node.origin === "declared").map(node => node.id));
        return ids.has(edge.from) && ids.has(edge.to);
      }),
    };
    const run = {
      id: nextId,
      workflowId: previous.workflowId,
      revision: previous.revision,
      project: previous.project,
      entry: previous.entry,
      input: structuredClone(previous.input || {}),
      action: previous.action ?? null,
      status: "running",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      checkpoints: {},
      outputs: {},
      agents: {},
      reviews: {},
      ui: structuredClone(previous.ui || { panels: [] }),
      error: null,
      rerunOf: previous.id,
    };
    run.flow = createFlow(declared);
    this.ensurePayload(run);
    this.save(run);
    this.event(nextId, { type: "run.started", revision: run.revision, rerunOf: previous.id });
    this.launch(run);
    return run;
  }

  delete(id) {
    this.settle(id, "Stop the instance before deleting it");
    const run = this.read(id);
    for (const agent of Object.values(run.agents || {})) this.codex.known.delete(agent.threadId);
    if (run.supervision?.threadId) this.codex.known.delete(run.supervision.threadId);
    rmSync(this.directory(id), { recursive: true, force: true });
    this.emit("change", { kind: "run", workflowId: run.workflowId, runId: id, deleted: true });
    return { id, deleted: true };
  }

  workflowRuns(workflowId) {
    identifier(workflowId);
    return this.listAll().filter(run => run.workflowId === workflowId);
  }

  assertWorkflowDeletable(workflowId) {
    const runs = this.workflowRuns(workflowId);
    const active = runs.filter(run => !terminalRunStatuses.has(run.status));
    if (active.length) throw Object.assign(new Error(`Stop ${active.length} active or paused instance${active.length === 1 ? "" : "s"} before deleting this template.`), { status: 409 });
    return runs;
  }

  deleteWorkflow(workflowId) {
    identifier(workflowId);
    const runs = this.assertWorkflowDeletable(workflowId);
    for (const run of runs) this.delete(run.id);
    try {
      const binding = readJson(join(this.store.directory(workflowId), "binding.json"));
      for (const value of Object.values(binding)) if (typeof value === "string") this.codex.known.delete(value);
    } catch {}
    const deleted = this.store.delete(workflowId);
    this.emit("change", { kind: "registry", workflowId, deleted: true });
    return { ...deleted, deletedRuns: runs.length };
  }

  launch(run) {
    const child = fork(join(packageRoot, "src", "runner.mjs"), [], { cwd: run.project, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe", "ipc"], serialization: "json" });
    const instance = { child, run, activeAgents: 0, agentKeys: new Set(), boundaries: [], closing: false };
    run.control ||= { pauseRequested: false };
    this.children.set(run.id, instance);
    for (const [stream, type] of [[child.stdout, "stdout"], [child.stderr, "stderr"]]) stream.on("data", chunk => this.event(run.id, { type, text: chunk.toString().slice(0, 64000) }));
    child.on("message", message => {
      if (this.children.get(run.id) !== instance || instance.closing) return;
      if (message.type === "failed") {
        run.status = "failed";
        run.error = message.error;
        this.save(run);
        this.event(run.id, { type: "run.failed", error: message.error });
        return;
      }
      this.dispatch(instance, message).then(result => {
        if (child.connected) child.send({ id: message.id, result });
      }).catch(error => {
        this.event(run.id, { type: "operation.failed", operation: message.type, error: error.message });
        if (child.connected) child.send({ id: message.id, error: error.message });
      });
    });
    const exited = (code, signal) => {
      if (this.children.get(run.id) !== instance) return;
      this.children.delete(run.id);
      clearTimeout(instance.killTimer);
      this.terminate(instance);
      if (["running", "waiting_review", "pausing", "paused"].includes(run.status)) {
        run.status = "interrupted";
        run.error = `Workflow process exited unexpectedly (${signal || code})`;
      } else if (run.status === "stopping") run.status = "cancelled";
      if (["completed", "cancelled", "failed", "interrupted"].includes(run.status)) run.endedAt ||= new Date().toISOString();
      this.save(run);
      if (run.status === "interrupted") this.event(run.id, { type: "run.interrupted", error: run.error });
      if (run.status === "cancelled") this.event(run.id, { type: "run.cancelled" });
      for (const boundary of instance.boundaries.splice(0)) boundary.reject(new Error("Workflow stopped"));
      for (const [key, review] of this.reviews) if (key.startsWith(`${run.id}:`)) { review.reject(new Error("Workflow stopped")); this.reviews.delete(key); }
      for (const agent of Object.values(run.agents)) if (this.codex.active.has(agent.threadId)) this.codex.stop(agent.threadId).catch(() => {});
    };
    child.once("error", error => { run.status = "failed"; run.error = error.message; exited(-1); });
    child.once("exit", exited);
    child.send({ type: "start", run, entry: join(this.directory(run.id), "source", run.entry) });
  }

  async dispatch(instance, message) {
    const { run } = instance;
    if (Buffer.byteLength(JSON.stringify(message)) > maxBytes) throw new Error("Operation exceeds 8 MiB");
    if (["step.start", "agent"].includes(message.type)) await this.boundary(instance);
    switch (message.type) {
      case "graph.node":
      case "graph.connect": {
        const flow = structuredClone(run.flow);
        if (message.type === "graph.node") putFlowNode(flow, message.key, { ...(!flow.nodes.some(node => node.id === message.key) && message.options?.parent === undefined && message.parent ? { parent: message.parent } : {}), ...message.options });
        else { connectFlow(flow, message.from, message.to, message.options); flow.revision++; }
        if (JSON.stringify(flow).length > 2 * 1024 * 1024) throw new Error("Graph exceeds 2 MiB; publish large data separately");
        this.ensurePayload({ ...run, flow });
        run.flow = flow;
        this.save(run);
        this.event(run.id, { type: "graph.updated", key: message.key, from: message.from, to: message.to });
        return message.type === "graph.node" ? message.key : null;
      }
      case "step.start": {
        if (typeof message.key !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_:/.-]{0,199}$/.test(message.key) || ["constructor", "prototype"].includes(message.key)) throw new Error("Invalid step key");
        const previous = run.checkpoints[message.key];
        if (previous?.fingerprint !== undefined && previous.fingerprint !== message.fingerprint) throw new Error(`Step ${message.key} input changed; use a new key or run`);
        if (previous?.status === "done") { previous.nodeId ||= graphNodeId(run, "step", message.key, message.node); this.event(run.id, { type: "step.reused", key: message.key, parent: message.parent, after: message.after }); return { reused: true, value: previous.value, nodeId: previous.nodeId }; }
        if (previous?.status === "running") throw new Error(`Step ${message.key} has uncertain effects; explicitly retry interrupted work first`);
        run.checkpoints[message.key] = { status: "running", fingerprint: message.fingerprint, startedAt: new Date().toISOString(), nodeId: graphNodeId(run, "step", message.key, message.node) };
        this.save(run);
        this.event(run.id, { type: "step.started", key: message.key, parent: message.parent, after: message.after });
        return { reused: false, nodeId: run.checkpoints[message.key].nodeId };
      }
      case "step.complete": {
        const step = run.checkpoints[message.key];
        if (!step || step.status !== "running") throw new Error("Step was not started");
        this.ensurePayload({ ...run, checkpoints: { ...run.checkpoints, [message.key]: { ...step, value: message.value } } });
        Object.assign(step, { status: "done", value: message.value, completedAt: new Date().toISOString() });
        this.save(run);
        this.event(run.id, { type: "step.completed", key: message.key });
        return null;
      }
      case "step.fail": {
        const step = run.checkpoints[message.key];
        if (step) Object.assign(step, { status: "failed", error: message.error });
        this.save(run);
        this.event(run.id, { type: "step.failed", key: message.key, error: message.error });
        return null;
      }
      case "publish":
        contentKey(message.key, "Published output key");
        this.ensurePayload({ ...run, outputs: { ...run.outputs, [message.key]: message.data } });
        run.outputs[message.key] = message.data;
        this.save(run);
        this.event(run.id, { type: "data.updated", key: message.key, from: message.from });
        return null;
      case "log":
        this.event(run.id, { type: "log", text: String(message.text) });
        return null;
      case "review": {
        contentKey(message.key, "Review key");
        const fingerprint = digest(message.question);
        const previous = run.reviews[message.key];
        if (previous && previous.fingerprint !== fingerprint) throw new Error("Review question changed within this pinned run");
        if (previous?.decision) return previous.decision;
        run.reviews[message.key] = { question: String(message.question), fingerprint, nodeId: graphNodeId(run, "review", message.key) };
        run.status = "waiting_review";
        this.save(run);
        this.event(run.id, { type: "review.requested", key: message.key, question: message.question, parent: message.parent });
        return new Promise((resolve, reject) => { this.reviews.set(`${run.id}:${message.key}`, { resolve, reject }); });
      }
      case "agent": {
        const options = message.options || {};
        const customInput = run.nodeInputs?.[message.parent] ?? run.nodeInputs?.[options.key] ?? run.nodeInputs?.[options.node];
        if (typeof customInput === "string" && customInput.trim()) options.prompt = customInput;
        contentKey(options.key, "Agent key");
        if (typeof options.prompt !== "string" || !options.prompt.trim()) throw new Error("Agent requires a prompt");
        if (options.sandbox && !["workspace-write", "read-only"].includes(options.sandbox)) throw new Error("Unsupported agent sandbox");
        if (options.maxToolCalls !== undefined && (!Number.isInteger(options.maxToolCalls) || options.maxToolCalls < 1 || options.maxToolCalls > 200)) throw new Error("maxToolCalls must be an integer from 1 to 200");
        if (options.cwd !== undefined && (typeof options.cwd !== "string" || !options.cwd.trim())) throw new Error("Worker cwd must be a directory path");
        const previousWorker = options.threadId && Object.values(run.agents).find(agent => agent.threadId === options.threadId);
        const cwd = this.store.project(options.cwd === undefined && previousWorker?.cwd ? previousWorker.cwd : resolve(run.project, options.cwd || "."));
        const scope = relative(run.project, cwd);
        if (scope === ".." || scope.startsWith(`..${sep}`) || isAbsolute(scope)) throw new Error("Worker cwd must stay within the run's execution directory");
        if (previousWorker && options.cwd !== undefined && (previousWorker.cwd || run.project) !== cwd) throw new Error("A saved worker conversation cannot change its working directory; start a new worker");
        if (instance.activeAgents >= 4 || this.agentCount >= 8) throw new Error("Agent capacity reached (4 per run, 8 per host); reduce concurrency");
        if (instance.agentKeys.has(options.key)) throw new Error("Use distinct keys for concurrent agents");
        instance.agentKeys.add(options.key);
        instance.activeAgents++;
        this.agentCount++;
        const attempt = Object.values(run.agents).filter(agent => agent.key === options.key).length + 1;
        const recordKey = `${options.key}:${attempt}`;
        try {
          let threadId = options.threadId;
          if (threadId) {
            const binding = this.codex.known.get(threadId);
            if (binding?.runId !== run.id) throw new Error("A worker can only reuse conversations from this run");
          } else {
            threadId = await this.codex.newThread(run.workflowId, { cwd, instructions: options.instructions, model: options.model, sandbox: options.sandbox, runId: run.id });
          }
          if (instance.closing || this.children.get(run.id) !== instance) throw new Error("Run stopped before the agent turn was started");
          run.agents[recordKey] = { key: options.key, attempt, threadId, cwd, status: "running", ...(options.maxToolCalls ? { maxToolCalls: options.maxToolCalls, toolCalls: 0 } : {}), prompt: options.prompt.slice(0, 2000), startedAt: new Date().toISOString(), nodeId: graphNodeId(run, "agent", recordKey, options.node) };
          if (options.maxToolCalls) this.workerBudgets.set(threadId, { run, recordKey, limit: options.maxToolCalls, stopped: false });
          this.save(run);
          this.event(run.id, { type: "agent.started", key: options.key, threadId, cwd, prompt: options.prompt, parent: message.parent, after: message.after });
          const result = await this.codex.message(threadId, options.prompt, { model: options.model, effort: options.effort, wait: true });
          if (instance.closing || this.children.get(run.id) !== instance) throw Object.assign(new Error("Run stopped before this worker result could be committed"), { turnStatus: "interrupted" });
          run.agents[recordKey].status = "completed";
          run.agents[recordKey].completedAt = new Date().toISOString();
          this.save(run);
          this.event(run.id, { type: "agent.completed", key: options.key, threadId, usage: result.usage });
          return { ...result, nodeId: run.agents[recordKey].nodeId };
        } catch (error) {
          if (run.agents[recordKey]) Object.assign(run.agents[recordKey], { status: instance.closing || error.turnStatus === "interrupted" ? "interrupted" : "failed", error: error.message });
          const current = this.current(run.id);
          const late = current !== run;
          if (late && current.agents[recordKey]?.status === "running") Object.assign(current.agents[recordKey], { status: "interrupted", error: error.message });
          this.save(current);
          this.event(run.id, { type: late ? "agent.interrupted" : "agent.failed", key: options.key, attempt, error: error.message });
          throw error;
        } finally {
          if (run.agents[recordKey]) this.workerBudgets.delete(run.agents[recordKey].threadId);
          instance.agentKeys.delete(options.key);
          instance.activeAgents--;
          this.agentCount--;
          if (run.control?.pauseRequested && !instance.closing && this.children.get(run.id) === instance) {
            run.status = instance.activeAgents ? "pausing" : "paused";
            this.save(run);
          }
        }
      }
      case "complete":
        if (instance.activeAgents || Object.values(run.checkpoints).some(step => step.status === "running")) throw new Error("Await all agents and steps before completing the workflow");
        this.ensurePayload({ ...run, result: message.result });
        run.status = "completed";
        run.endedAt = new Date().toISOString();
        run.result = message.result;
        this.save(run);
        this.event(run.id, { type: "run.completed" });
        return null;
      default:
        throw new Error(`Unknown runtime operation: ${message.type}`);
    }
  }

  review(id, { key, approved, note = "" }) {
    if (typeof approved !== "boolean" || typeof note !== "string") throw new Error("Invalid review decision");
    const instance = this.children.get(id);
    const pending = this.reviews.get(`${id}:${key}`);
    if (!instance || !pending) throw new Error("Review is no longer pending");
    const decision = { approved, note };
    instance.run.reviews[key].decision = decision;
    this.reviews.delete(`${id}:${key}`);
    instance.run.status = instance.run.control?.pauseRequested ? instance.activeAgents ? "pausing" : "paused" : [...this.reviews.keys()].some(item => item.startsWith(`${id}:`)) ? "waiting_review" : "running";
    this.save(instance.run);
    this.event(id, { type: "review.decided", key, ...decision });
    pending.resolve(decision);
    return instance.run;
  }

  ensurePayload(run) {
    if (Buffer.byteLength(JSON.stringify(run)) > maxBytes - 1024 * 1024) throw new Error("Run data exceeds the inline result budget; save large content in project files and publish references");
  }

  current(id) {
    return this.children.get(id)?.run || this.read(id);
  }

  recordUsage(id, threadId, role, event) {
    const run = this.current(id);
    const active = this.codex.active.get(threadId);
    const turnId = event.params?.turn?.id || active?.turnId;
    if (!turnId) return;
    const delta = this.codex.turnUsage?.(threadId) || null;
    if (role === "supervisor" && event.method === "turn/completed" && active?.text) {
      run.supervision ||= {};
      run.supervision.latestAnswer = active.text.slice(0, 8000);
    }
    run.usage ||= { turns: {} };
    run.usage.turns[`${threadId}:${turnId}`] = { role, ...delta, known: Boolean(delta), final: event.method === "turn/completed" };
    const totals = { totalTokens: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, unknownTurns: 0, workerTokens: 0, supervisorTokens: 0 };
    for (const item of Object.values(run.usage.turns)) {
      if (!item.known) { if (item.final) totals.unknownTurns++; continue; }
      for (const field of ["totalTokens", "inputTokens", "outputTokens", "cachedInputTokens"]) totals[field] += item[field];
      totals[item.role === "supervisor" ? "supervisorTokens" : "workerTokens"] += item.totalTokens;
    }
    run.usage.totals = totals;
    this.save(run);
  }

  boundary(instance) {
    if (instance.closing) return Promise.reject(new Error("Run is stopping"));
    if (!instance.run.control?.pauseRequested) return Promise.resolve();
    return new Promise((resolve, reject) => { instance.boundaries.push({ resolve, reject }); });
  }

  pause(id, reason = "Paused by user") {
    const instance = this.children.get(id);
    if (!instance || instance.closing) throw new Error("Only a live run can pause dispatch");
    instance.run.control = { pauseRequested: true, reason };
    instance.run.status = instance.activeAgents ? "pausing" : "paused";
    this.save(instance.run);
    this.event(id, { type: "run.paused", reason });
    return instance.run;
  }

  continue(id) {
    const instance = this.children.get(id);
    if (!instance || instance.closing || !instance.run.control?.pauseRequested) throw new Error("This run has no paused dispatch to continue");
    instance.run.control = { pauseRequested: false };
    instance.run.status = Object.values(instance.run.reviews).some(review => !review.decision) ? "waiting_review" : "running";
    this.save(instance.run);
    this.event(id, { type: "run.continued" });
    for (const boundary of instance.boundaries.splice(0)) boundary.resolve();
    return instance.run;
  }

  stop(id) {
    const instance = this.children.get(id);
    if (!instance) return this.read(id);
    instance.closing = true;
    instance.run.status = "stopping";
    for (const boundary of instance.boundaries.splice(0)) boundary.reject(new Error("Run stopped"));
    this.save(instance.run);
    if (instance.child.connected) instance.child.send({ type: "cancel" });
    for (const agent of Object.values(instance.run.agents)) this.codex.stop(agent.threadId).catch(() => {});
    instance.killTimer = setTimeout(() => this.terminate(instance), 1500);
    return instance.run;
  }

  terminate(instance) {
    try {
      if (process.platform === "win32") instance.child.kill("SIGKILL");
      else process.kill(-instance.child.pid, "SIGKILL");
    } catch (error) {
      if (error.code !== "ESRCH") this.event(instance.run.id, { type: "cleanup.error", error: error.message });
    }
  }

  resume(id, { retryInterrupted = false } = {}) {
    if (this.children.has(id)) throw new Error("Run is still active");
    const run = this.read(id);
    if (!["interrupted", "cancelled", "failed"].includes(run.status)) throw new Error("Only interrupted, cancelled or failed runs can resume");
    if (Object.values(run.checkpoints).some(step => step.status === "running") && !retryInterrupted) throw new Error("Unfinished steps may have effects. Inspect them and acknowledge retryInterrupted first.");
    for (const step of Object.values(run.checkpoints)) if (step.status !== "done") step.status = "retry";
    run.status = "running";
    run.control = { pauseRequested: false };
    delete run.endedAt;
    run.error = null;
    this.save(run);
    this.event(id, { type: "run.resumed", retryInterrupted });
    this.launch(run);
    return run;
  }

  replayNode(id, nodeId, { input } = {}) {
    this.settle(id, "Stop the instance before replaying a node");
    const run = this.read(id);
    const node = run.flow?.nodes?.find(item => item.id === nodeId);
    if (!node) throw new Error("Unknown graph node in this instance");
    const reachable = new Set([nodeId]);
    const queue = [nodeId];
    while (queue.length) {
      const current = queue.shift();
      for (const edge of run.flow.edges || []) {
        if (edge.from !== current || edge.kind === "contains" || reachable.has(edge.to)) continue;
        reachable.add(edge.to);
        queue.push(edge.to);
      }
    }
    const targetKeys = Object.entries(run.checkpoints).filter(([, step]) => step.nodeId && reachable.has(step.nodeId)).map(([key]) => key);
    const targetStart = Math.min(...targetKeys.map(key => Date.parse(run.checkpoints[key].startedAt) || 0));
    if (!targetKeys.length && !Number.isFinite(targetStart)) {
      throw new Error("This node has no checkpointed step. Replay its parent step or rerun the whole instance.");
    }
    const invalidated = new Set(targetKeys);
    for (const [key, step] of Object.entries(run.checkpoints)) {
      if (step.nodeId && reachable.has(step.nodeId)) invalidated.add(key);
    }
    if (!invalidated.size && Number.isFinite(targetStart)) {
      for (const [key, step] of Object.entries(run.checkpoints)) {
        if ((Date.parse(step.startedAt) || 0) >= targetStart) invalidated.add(key);
      }
    }
    for (const key of invalidated) {
      const step = run.checkpoints[key];
      if (step) {
        Object.assign(step, { status: "retry" });
        delete step.value;
        delete step.fingerprint;
        delete step.completedAt;
        delete step.error;
      }
    }
    for (const [key, review] of Object.entries(run.reviews || {})) {
      if (review.nodeId && reachable.has(review.nodeId)) delete run.reviews[key];
    }
    for (const worker of Object.values(run.agents || {})) {
      if (worker.nodeId && reachable.has(worker.nodeId) && worker.status === "running") worker.status = "interrupted";
    }
    if (input !== undefined) {
      run.nodeInputs ||= {};
      run.stepInputs ||= {};
      run.nodeInputs[nodeId] = String(input);
      for (const key of targetKeys) {
        run.nodeInputs[key] = String(input);
        run.stepInputs[key] = String(input);
      }
    }
    run.status = "running";
    run.control = { pauseRequested: false };
    delete run.endedAt;
    run.error = null;
    this.save(run);
    this.event(id, { type: "run.replayed", node: nodeId, steps: [...invalidated] });
    this.launch(run);
    return run;
  }

  async messageNode(id, nodeId, text) {
    if (typeof text !== "string" || !text.trim()) throw new Error("A message is required");
    const run = this.current(id);
    const node = run.flow?.nodes?.find(item => item.id === nodeId);
    if (!node) throw new Error("Unknown graph node in this instance");
    const reachable = new Set([nodeId]);
    const queue = [nodeId];
    while (queue.length) {
      const current = queue.shift();
      for (const edge of run.flow.edges || []) {
        if (edge.from !== current || edge.kind === "contains" || reachable.has(edge.to)) continue;
        reachable.add(edge.to);
        queue.push(edge.to);
      }
    }
    const worker = Object.values(run.agents || {}).find(item => item.nodeId === nodeId)
      || Object.values(run.agents || {}).find(item => item.nodeId && reachable.has(item.nodeId))
      || (node.refs?.worker ? run.agents[node.refs.worker] : null);
    if (!worker) throw new Error("This node has no worker conversation. Replay a checkpointed step or start a new instance.");
    const active = this.codex.active.has(worker.threadId);
    const result = await this.codex.message(worker.threadId, text, { wait: !active });
    this.event(id, { type: "node.message", node: nodeId, worker: worker.key, threadId: worker.threadId, text: text.slice(0, 4000), steered: active });
    return { ...result, worker: worker.key, steered: active };
  }

  settle(id, message) {
    const instance = this.children.get(id);
    if (!instance) return;
    const run = this.current(id);
    if (!["completed", "failed", "cancelled", "interrupted"].includes(run.status)) throw new Error(message);
    instance.closing = true;
    this.terminate(instance);
    this.children.delete(id);
  }

  async close() {
    const exited = [...this.children.values()].map(({ child, run }) => new Promise(resolve => { child.once("exit", resolve); this.stop(run.id); }));
    await Promise.all(exited);
    this.codex.off("record", this.onAgentRecord);
  }
}
