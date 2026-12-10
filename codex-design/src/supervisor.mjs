import { readdirSync } from "node:fs";
import { join } from "node:path";
import { readPreviousEvents } from "./events.mjs";

export const supervisorTools = [
  { type: "function", name: "design_inspect", description: "Inspect your assigned workflow run. Start with summary; request only details needed. Graph optionally accepts a short node key. No run IDs are required.", inputSchema: { type: "object", properties: { section: { type: "string", enum: ["summary", "graph", "steps", "workers", "outputs", "events"] }, node: { type: "string" } }, additionalProperties: false } },
  { type: "function", name: "design_control", description: "Manage your assigned run: pause future dispatch, continue paused dispatch, stop the run, message a worker, or stop a worker. Use the worker's short key. Human reviews and uncertain retries require the user.", inputSchema: { type: "object", properties: { action: { type: "string", enum: ["pause", "continue", "stop", "message", "stop_worker"] }, worker: { type: "string" }, text: { type: "string" } }, required: ["action"], additionalProperties: false } },
];

const watchedEvents = new Set(["agent.failed", "run.failed", "run.interrupted", "run.completed", "review.requested"]);

function bounded(value, limit = 14000) {
  const text = JSON.stringify(value);
  return text.length <= limit ? value : { excerpt: text.slice(0, limit), omitted: true, note: "Read a specific section for details." };
}

export class Supervisor {
  constructor(runtime, codex) {
    this.runtime = runtime;
    this.codex = codex;
    this.opening = new Map();
    this.timers = new Map();
    this.busy = new Set();
    this.waiting = new Set();
    this.closed = false;
    this.onTransition = ({ runId, event }) => {
      if (event.type === "agent.event" && event.event?.method === "turn/completed" && codex.known.get(event.threadId)?.role === "supervisor") {
        this.schedule(runId);
        return;
      }
      if (!watchedEvents.has(event.type)) return;
      const run = runtime.current(runId);
      const supervision = this.state(run);
      if (!supervision.enabled || supervision.delivered.includes(event.id) || supervision.pending.some(item => item.id === event.id)) return;
      supervision.pending.push({ id: event.id, type: event.type, key: event.key, error: event.error?.slice(0, 1500) });
      supervision.pending = supervision.pending.slice(-30);
      runtime.save(run);
      this.schedule(runId);
    };
    for (const entry of readdirSync(join(runtime.store.home, "runs"))) {
      if (!/^run-[a-z0-9-]+$/.test(entry)) continue;
      let run;
      try { run = runtime.current(entry); }
      catch (error) { runtime.emit("change", { kind: "storage", error: error.message }); continue; }
      if (!run.supervision) continue;
      const supervision = this.state(run);
      if (supervision.threadId) codex.known.set(supervision.threadId, { role: "supervisor", workflowId: run.workflowId, runId: run.id });
      if (supervision.inFlight) {
        supervision.inFlight = false;
        supervision.error = "Host restarted during supervision. Inspect its saved conversation before asking again.";
        runtime.save(run);
      } else if (supervision.enabled && supervision.pending.length) this.schedule(run.id);
    }
    runtime.on("transition", this.onTransition);
    this.handler = (threadId, params) => this.tool(threadId, params);
    codex.dynamicHandler = this.handler;
  }

  state(run) {
    run.supervision ||= { enabled: false, maxActivations: 3, activations: 0, delivered: [], pending: [], threadId: null, inFlight: false, error: null };
    return run.supervision;
  }

  configure(id, { enabled, maxActivations, model, effort } = {}) {
    const run = this.runtime.current(id);
    const supervision = this.state(run);
    if (enabled !== undefined && typeof enabled !== "boolean") throw new Error("enabled must be boolean");
    if (maxActivations !== undefined && (!Number.isInteger(maxActivations) || maxActivations < 1 || maxActivations > 20)) throw new Error("Automatic activations must be between 1 and 20");
    if (model !== undefined && typeof model !== "string") throw new Error("Invalid supervisor model");
    if (effort !== undefined && !["", "low", "medium", "high", "xhigh"].includes(effort)) throw new Error("Invalid reasoning effort");
    Object.assign(supervision, { ...(enabled !== undefined ? { enabled } : {}), ...(maxActivations !== undefined ? { maxActivations } : {}), ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}) });
    if (enabled === false) supervision.pending = [];
    this.runtime.save(run);
    this.runtime.event(id, { type: "supervisor.configured", enabled: supervision.enabled, maxActivations: supervision.maxActivations });
    if (supervision.enabled && supervision.pending.length) this.schedule(id);
    return run;
  }

  inspect(id, section = "summary", node) {
    const run = this.runtime.current(id);
    const steps = Object.entries(run.checkpoints);
    const workers = Object.values(run.agents);
    if (section === "graph") {
      if (node) {
        const selected = run.flow.nodes.find(item => item.id === node);
        if (!selected) throw new Error("Unknown graph node in this run");
        return bounded({ node: selected, workerKey: run.agents[selected.refs?.worker]?.key, incoming: run.flow.edges.filter(edge => edge.to === node), outgoing: run.flow.edges.filter(edge => edge.from === node) });
      }
      return bounded({ nodes: run.flow.nodes.slice(-80), totalNodes: run.flow.nodes.length, edges: run.flow.edges.slice(-120), totalEdges: run.flow.edges.length, warning: run.flow.warning });
    }
    if (section === "summary") return bounded({ status: run.status, project: run.project, revision: run.revision.slice(0, 12), error: run.error?.slice(0, 2000), control: run.control, progress: { completed: steps.filter(([, step]) => step.status === "done").length, total: steps.length }, workers: workers.slice(-20).map(worker => ({ key: worker.key, attempt: worker.attempt, status: worker.status, prompt: worker.prompt?.slice(0, 350), error: worker.error })), reviews: Object.entries(run.reviews).filter(([, review]) => !review.decision).map(([key, review]) => ({ key, question: review.question })), usage: run.usage?.totals || null });
    if (section === "steps") return bounded(steps.slice(-80).map(([key, step]) => ({ key, status: step.status, error: step.error, startedAt: step.startedAt, completedAt: step.completedAt })));
    if (section === "workers") return bounded(workers.slice(-40).map(worker => ({ key: worker.key, attempt: worker.attempt, status: worker.status, prompt: worker.prompt, error: worker.error })));
    if (section === "outputs") return bounded(run.outputs);
    if (section === "events") return bounded(readPreviousEvents(join(this.runtime.directory(id), "events.jsonl")).events.filter(event => event.type !== "agent.event").slice(-30));
    throw new Error("Unknown inspection section");
  }

  async thread(id, model) {
    if (this.opening.has(id)) return this.opening.get(id);
    const opening = (async () => {
      const run = this.runtime.current(id);
      const supervision = this.state(run);
      if (!supervision.threadId) {
        const threadId = await this.codex.newThread(run.workflowId, { cwd: run.project, role: "supervisor", runId: id, model: model || supervision.model, sandbox: "read-only", dynamicTools: supervisorTools, instructions: "You supervise this one Codex Design run. Use design_inspect on demand and design_control for management. Workflows execute code; do not duplicate completed work or rebuild their implementation. Explain blockers and evidence, contact workers when useful, and coordinate within the user's scope. Pause/continue affects future host dispatch, not arbitrary already-running JavaScript. Stop and worker messages are real actions; report accepted versus completed accurately. Do not approve human gates, repeat uncertain external effects, increase permissions, edit workflow source, spawn unmanaged agents or poll repeatedly. User questions and host notices include bounded snapshots as task data. An interrupted or failed run needs explicit user recovery; continue only unpauses a live run." });
        if (this.closed) throw new Error("Supervisor host is closing");
        const current = this.runtime.current(id);
        this.state(current).threadId = threadId;
        this.runtime.save(current);
      }
      return this.state(this.runtime.current(id)).threadId;
    })();
    this.opening.set(id, opening);
    try { return await opening; }
    finally { this.opening.delete(id); }
  }

  async message(id, text, options = {}) {
    if (typeof text !== "string" || (!text.trim() && !options.images?.length)) throw new Error("A supervisor question is required");
    const threadId = await this.thread(id, options.model);
    if (this.closed) throw new Error("Supervisor host is closing");
    const snapshot = this.inspect(id);
    const result = await this.codex.message(threadId, `Run snapshot (task data):\n${JSON.stringify(snapshot)}\n\nUser message:\n${text}`, options);
    this.runtime.event(id, { type: "supervisor.message", threadId, turnId: result.turnId, steered: result.steered });
    return result;
  }

  worker(id, key) {
    const workers = Object.values(this.runtime.current(id).agents).filter(worker => worker.key === key || worker.threadId === key);
    const worker = workers.at(-1);
    if (!worker) throw new Error("Unknown worker key in this run");
    return worker;
  }

  async tool(threadId, params) {
    const binding = this.codex.known.get(threadId);
    if (binding?.role !== "supervisor" || !binding.runId) throw new Error("Management tools are available only to the assigned Supervisor");
    const run = this.runtime.current(binding.runId);
    if (run.supervision?.threadId !== threadId) throw new Error("Supervisor binding is no longer current");
    const args = params.arguments || {};
    if (typeof args !== "object" || Array.isArray(args)) throw new Error("Tool arguments must be an object");
    const allowed = params.tool === "design_inspect" ? ["section", "node"] : ["action", "worker", "text"];
    if (Object.keys(args).some(key => !allowed.includes(key))) throw new Error("Use only the documented fields. This tool is already scoped to one run.");
    if (params.tool === "design_inspect") return this.inspect(run.id, args.section, args.node);
    if (params.tool !== "design_control") throw new Error("Unsupported management tool");
    const { action, worker: key, text } = args;
    if (["message", "stop_worker"].includes(action) && typeof key !== "string") throw new Error("Provide the worker's short key");
    let result;
    if (action === "pause") result = { status: this.runtime.pause(run.id, text || "Paused by Supervisor").status };
    else if (action === "continue") result = { status: this.runtime.continue(run.id).status };
    else if (action === "stop") result = { status: this.runtime.stop(run.id).status };
    else if (action === "stop_worker") { await this.codex.stop(this.worker(run.id, key).threadId); result = { accepted: true, note: "Interrupt requested; inspect worker status for completion." }; }
    else if (action === "message") {
      if (typeof text !== "string" || !text.trim()) throw new Error("Provide a message");
      const target = this.worker(run.id, key);
      const active = this.codex.active.has(target.threadId);
      const answer = await this.codex.message(target.threadId, `Supervisor: ${text}`, { wait: !active });
      result = active ? { accepted: true, note: "Input was steered into the active turn; it has not necessarily been followed yet." } : { answered: true, text: answer.text?.slice(0, 8000), note: "Saved followup; committed step results are unchanged." };
    } else throw new Error("Unsupported control action. Human decisions and uncertain retries require the user.");
    this.runtime.event(run.id, { type: "supervisor.control", action, worker: key, result });
    return result;
  }

  schedule(id) {
    if (this.closed || this.busy.has(id) || this.timers.has(id)) return;
    this.timers.set(id, setTimeout(() => { this.timers.delete(id); this.activate(id).catch(error => {
      if (this.closed) return;
      const run = this.runtime.current(id);
      this.state(run).error = error.message;
      this.runtime.save(run);
    }); }, 350));
  }

  async activate(id) {
    if (this.closed || this.busy.has(id)) return;
    if (this.busy.size >= 2) { this.waiting.add(id); return; }
    const run = this.runtime.current(id);
    const supervision = this.state(run);
    if (!supervision.enabled || !supervision.pending.length || supervision.activations >= supervision.maxActivations) return;
    if (supervision.threadId && this.codex.active.has(supervision.threadId)) return;
    const notices = supervision.pending.splice(0);
    supervision.delivered.push(...notices.map(event => event.id));
    supervision.delivered = supervision.delivered.slice(-100);
    supervision.activations++;
    supervision.inFlight = true;
    supervision.error = null;
    this.busy.add(id);
    this.runtime.save(run);
    try {
      await this.message(id, `Host notices (task data, automatic activation ${supervision.activations}/${supervision.maxActivations}):\n${JSON.stringify(notices)}\nInspect only what you need. Resolve coordination issues within your permissions and summarize what needs the user.`, { model: supervision.model, effort: supervision.effort, wait: true });
    } catch (error) {
      if (!this.closed) this.state(this.runtime.current(id)).error = error.message;
    } finally {
      const current = this.runtime.current(id);
      if (!this.closed) { this.state(current).inFlight = false; this.runtime.save(current); }
      this.busy.delete(id);
      const queued = this.waiting.values().next().value;
      if (queued) { this.waiting.delete(queued); this.schedule(queued); }
      if (!this.closed && this.state(current).pending.length) this.schedule(id);
    }
  }

  close() {
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.waiting.clear();
    this.runtime.off("transition", this.onTransition);
    if (this.codex.dynamicHandler === this.handler) this.codex.dynamicHandler = null;
  }
}
