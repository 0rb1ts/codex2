import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { connect as connectSocket } from "node:net";
import { homedir } from "node:os";
import WebSocket from "../vendor/websocket.cjs";
import { atomicJson, readJson } from "./store.mjs";
import { appendEvent, readEvents, readPreviousEvents } from "./events.mjs";
import { soloInstructions, soloTools } from "./team.mjs";

function imageInputs(images) {
  if (images === undefined) return [];
  if (!Array.isArray(images)) throw new Error("Images must be an array");
  if (images.length > 4) throw new Error("Attach at most 4 images");
  let total = 0;
  return images.map(image => {
    const url = typeof image === "string" ? image : image?.dataUrl;
    if (typeof url !== "string" || !/^data:image\/(?:png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/i.test(url)) throw new Error("Only PNG, JPEG, GIF or WebP images can be attached");
    total += url.length;
    if (url.length > 2.2 * 1024 * 1024 || total > 6 * 1024 * 1024) throw new Error("Image attachments exceed the size limit");
    return { type: "image", url, detail: "auto" };
  });
}

export function sandboxPolicy(mode) {
  if (mode === undefined || mode === null || mode === "") return undefined;
  if (mode === "read-only") return { type: "readOnly" };
  if (mode === "workspace-write") return { type: "workspaceWrite" };
  if (mode === "danger-full-access") return { type: "dangerFullAccess" };
  throw new Error("Unknown sandbox mode");
}

export function approvalForSandbox(mode) {
  return sandboxPolicy(mode)?.type === "dangerFullAccess" ? "never" : "on-request";
}

export class CodexClient extends EventEmitter {
  constructor(store, { launch = spawn, binary = process.env.CODEX_DESIGN_CODEX_BIN || "codex2", transport = process.env.CODEX_DESIGN_TRANSPORT || "websocket", starter = join(homedir(), ".local/share/codex2/env.sh"), socketPath = process.env.CODEX2_SOCKET } = {}) {
    super();
    this.store = store;
    this.launch = launch;
    this.binary = binary;
    this.transport = transport;
    this.starter = starter;
    this.socketPath = socketPath;
    this.pending = new Map();
    this.active = new Map();
    this.known = new Map();
    this.approvals = new Map();
    this.counter = 0;
    this.loaded = new Set();
    this.loading = new Map();
    this.designers = new Map();
    this.threadOpenings = new Map();
    this.dynamicHandlers = new Map();
    this.usage = new Map();
    this.settings = new Map();
    for (const workflow of store.list()) {
      try {
        const binding = readJson(join(store.directory(workflow.id), "binding.json"));
        for (const role of ["designer", "architect", "builder", "benchmark", "regression"]) {
          if (binding[role]) this.known.set(binding[role], { workflowId: workflow.id, role });
        }
      } catch {}
    }
  }

  async connect() {
    if (this.connecting) return this.connecting;
    this.connecting = this.open().catch(error => { this.connecting = null; throw error; });
    return this.connecting;
  }

  startup(binary, args, env) {
    return new Promise((resolve, reject) => {
      const daemon = this.launch(binary, args, { env, stdio: ["ignore", "ignore", "pipe"] });
      let diagnostic = "";
      const timer = setTimeout(() => { daemon.kill(); reject(new Error("Codex2 daemon startup timed out")); }, 30000);
      daemon.stderr.on("data", chunk => { diagnostic = `${diagnostic}${chunk}`.slice(-4000); });
      daemon.once("error", error => { clearTimeout(timer); reject(error); });
      daemon.once("exit", code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(diagnostic || "Could not start Codex2 daemon")); });
    });
  }

  async open() {
    const socketPath = this.socketPath || join(this.store.codexHome, "app-server-control", "app-server-control.sock");
    const env = { ...process.env, CODEX_HOME: this.store.codexHome, CODEX2_HOME: this.store.codexHome, CODEX_APP_SERVER_SOCKET: socketPath };
    try { await this.startup(this.binary, ["app-server", "daemon", "start"], env); }
    catch (error) {
      if (basename(this.binary) !== "codex2" || process.platform === "win32" || !existsSync(this.starter) || !/no complete local package|app server is running but is not managed/.test(error.message)) throw error;
      await this.startup("bash", ["-c", 'source "$1"; codex2_ensure_backend', "codex-design", this.starter], env);
    }
    const connection = {};
    this.connection = connection;
    const disconnected = error => {
      if (this.connection !== connection) return;
      this.connection = null;
      const child = this.child;
      const socket = this.socket;
      this.child = null;
      this.socket = null;
      this.connecting = null;
      child?.kill();
      socket?.terminate();
      this.loaded.clear();
      for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
      this.pending.clear();
      for (const entry of this.active.values()) entry.reject(error);
      this.active.clear();
      this.approvals.clear();
      this.emit("change", { kind: "backend", error: error.message });
    };
    if (this.transport === "stdio") {
      const child = this.launch(this.binary, ["app-server", "proxy"], { env, stdio: ["pipe", "pipe", "pipe"] });
      this.child = child;
      let diagnostic = "";
      child.stderr.on("data", chunk => { diagnostic = `${diagnostic}${chunk}`.slice(-4000); });
      child.once("error", disconnected);
      child.once("exit", () => disconnected(new Error(diagnostic || "Codex2 connection closed")));
      createInterface({ input: child.stdout }).on("line", line => {
        try { this.receive(JSON.parse(line)); } catch (error) { disconnected(error); }
      });
    } else {
      const socket = new WebSocket("ws://localhost/rpc", { createConnection: () => connectSocket(socketPath), perMessageDeflate: false, maxPayload: 128 << 20, handshakeTimeout: 10000 });
      this.socket = socket;
      socket.on("error", disconnected);
      socket.on("close", () => disconnected(new Error("Codex2 connection closed")));
      socket.on("message", data => { try { this.receive(JSON.parse(data.toString())); } catch (error) { disconnected(error); } });
      await new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); socket.once("close", () => reject(new Error("Codex2 closed before initialization"))); });
    }
    try {
      await this.request("initialize", { clientInfo: { name: "codex-design", version: "0.6.0" }, capabilities: { experimentalApi: true } });
      this.send({ method: "initialized" });
    } catch (error) { disconnected(error); throw error; }
  }

  send(message) {
    if (this.socket?.readyState === WebSocket.OPEN) { this.socket.send(JSON.stringify(message)); return; }
    if (!this.child?.stdin.writable) throw new Error("Codex2 is not connected");
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request(method, params, { timeout = 60000 } = {}) {
    const id = ++this.counter;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out; check the saved conversation before retrying`)); }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this.send({ id, method, params }); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }

  eventPath(threadId) {
    if (!this.known.has(threadId)) throw new Error("Unknown workbench conversation");
    return join(this.store.home, "agents", `${threadId.replace(/[^a-zA-Z0-9_-]/g, "_")}.jsonl`);
  }

  usageFor(threadId) {
    const path = this.eventPath(threadId).replace(/\.jsonl$/, ".usage.json");
    if (this.usage.has(threadId)) return this.usage.get(threadId);
    return existsSync(path) ? readJson(path) : null;
  }

  record(threadId, event) {
    appendEvent(this.eventPath(threadId), event);
    this.emit("change", { kind: "agent", threadId, method: event.method, ...this.known.get(threadId) });
    this.emit("record", { threadId, event });
  }

  receive(message) {
    if (message.id !== undefined && !message.method) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(message.id);
      message.error ? entry.reject(new Error(message.error.message)) : entry.resolve(message.result);
      return;
    }
    const params = message.params || {};
    const threadId = params.threadId || params.thread_id;
    if (!this.known.has(threadId)) {
      if (message.id !== undefined) this.send({ id: message.id, error: { code: -32601, message: "Request does not belong to this workbench" } });
      return;
    }
    const active = this.active.get(threadId);
    if (message.method === "thread/tokenUsage/updated") {
      this.usage.set(threadId, params.tokenUsage);
      atomicJson(this.eventPath(threadId).replace(/\.jsonl$/, ".usage.json"), params.tokenUsage);
      if (active) active.usage = params.tokenUsage;
    }
    this.record(threadId, { method: message.method, params });
    if (message.id !== undefined) {
      const id = String(message.id);
      if (["item/commandExecution/requestApproval", "item/fileChange/requestApproval"].includes(message.method)) {
        this.approvals.set(id, { id, requestId: message.id, threadId, method: message.method, params });
        this.emit("change", { kind: "approval", threadId });
      } else if (message.method === "item/tool/call" && (this.dynamicHandlers.get(this.known.get(threadId)?.role) || this.dynamicHandler)) {
        const handler = this.dynamicHandlers.get(this.known.get(threadId)?.role) || this.dynamicHandler;
        Promise.resolve().then(() => handler(threadId, params)).then(result => {
          this.send({ id: message.id, result: { success: true, contentItems: [{ type: "inputText", text: JSON.stringify(result) }] } });
        }).catch(error => {
          try {
            this.send({ id: message.id, result: { success: false, contentItems: [{ type: "inputText", text: error.message }] } });
          } catch {}
        });
      } else {
        this.send({ id: message.id, error: { code: -32601, message: "This workbench does not support this interactive request yet" } });
        this.record(threadId, { method: "workbench/error", params: { message: `Unsupported server request: ${message.method}` } });
      }
    }
    if (!active) return;
    if (message.method === "turn/started") active.turnId = params.turn?.id;
    if (message.method === "item/completed" && params.item?.type === "agentMessage") active.text = params.item.text || "";
    if (message.method === "turn/completed" && (!active.turnId || active.turnId === params.turn?.id)) {
      const usageDelta = this.turnUsage(threadId);
      this.active.delete(threadId);
      const turn = params.turn;
      if (turn.status !== "completed") active.reject(Object.assign(new Error(turn.error?.message || `Agent turn ${turn.status}`), { turnStatus: turn.status }));
      else active.resolve({ threadId, turnId: turn.id, text: active.text, usage: active.usage || null, usageDelta });
    }
  }

  async newThread(workflowId, { cwd, instructions, model, sandbox = "workspace-write", role = "worker", runId, dynamicTools } = {}) {
    await this.connect();
    sandboxPolicy(sandbox);
    const response = await this.request("thread/start", { cwd, sandbox, approvalPolicy: approvalForSandbox(sandbox), threadSource: `codex_design_${role}`, ...(model ? { model } : {}), ...(instructions ? { developerInstructions: instructions } : {}), ...(dynamicTools ? { dynamicTools } : {}) });
    const threadId = response.thread.id;
    this.settings.set(threadId, { model: response.model || model || null, effort: response.reasoningEffort || null });
    this.known.set(threadId, { workflowId, role, ...(runId ? { runId } : {}) });
    this.loaded.add(threadId);
    this.usage.set(threadId, { total: { totalTokens: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 } });
    return threadId;
  }

  async ensureThread(workflowId, role, { cwd, instructions, model, sandbox = "workspace-write", dynamicTools } = {}) {
    const key = `${workflowId}:${role}`;
    if (this.threadOpenings.has(key)) return this.threadOpenings.get(key);
    const opening = (async () => {
      const path = join(this.store.directory(workflowId), "binding.json");
      const binding = readJson(path);
      if (role === "designer" && !binding.mode && binding.designer) {
        binding.legacyDesigner ||= binding.designer;
        delete binding.designer;
      }
      let threadId = binding[role];
      if (role === "architect" && !threadId && binding.designer) binding.legacyDesigner ||= binding.designer;
      if (!threadId) {
        threadId = await this.newThread(workflowId, { cwd: cwd || this.store.directory(workflowId), role, model, sandbox, instructions, dynamicTools });
        binding[role] = threadId;
        atomicJson(path, binding);
      } else {
        this.known.set(threadId, { workflowId, role });
      }
      return threadId;
    })();
    this.threadOpenings.set(key, opening);
    try { return await opening; }
    finally { this.threadOpenings.delete(key); }
  }

  forgetThread(threadId) {
    if (!threadId) return;
    let eventPath = null;
    try { eventPath = this.eventPath(threadId); } catch {}
    if (eventPath) {
      rmSync(eventPath, { force: true });
      rmSync(eventPath.replace(/\.jsonl$/, ".usage.json"), { force: true });
    }
    const active = this.active.get(threadId);
    if (active) {
      try { active.reject(Object.assign(new Error("The team conversation was reset"), { turnStatus: "interrupted" })); } catch {}
      this.active.delete(threadId);
    }
    for (const [id, approval] of this.approvals) if (approval.threadId === threadId) this.approvals.delete(id);
    this.settings.delete(threadId);
    this.usage.delete(threadId);
    this.loaded.delete(threadId);
    this.loading.delete(threadId);
    this.known.delete(threadId);
  }

  async deleteThread(threadId) {
    if (!threadId || !this.known.has(threadId)) return false;
    try { await this.stop(threadId); } catch {}
    try { await this.request("thread/unsubscribe", { threadId }, { timeout: 5000 }); } catch {}
    let deleted = false;
    try { await this.request("thread/delete", { threadId }, { timeout: 10000 }); deleted = true; } catch {}
    this.forgetThread(threadId);
    return deleted;
  }

  async load(threadId) {
    if (this.loading.has(threadId)) return this.loading.get(threadId);
    const loading = this.resumeThread(threadId);
    this.loading.set(threadId, loading);
    try { return await loading; }
    finally { this.loading.delete(threadId); }
  }

  async resumeThread(threadId) {
    if (!this.known.has(threadId)) throw new Error("Unknown workbench conversation");
    await this.connect();
    const usagePath = this.eventPath(threadId).replace(/\.jsonl$/, ".usage.json");
    if (!this.usage.has(threadId) && existsSync(usagePath)) this.usage.set(threadId, readJson(usagePath));
    if (!this.loaded.has(threadId)) {
      const response = await this.request("thread/resume", { threadId, excludeTurns: true });
      if (response.thread?.id !== threadId) throw new Error("Backend resumed a different conversation");
      this.settings.set(threadId, { model: response.model || null, effort: response.reasoningEffort || null });
      let live = response.thread.turns?.find(turn => turn.status === "inProgress");
      if (!live && response.thread.status?.type === "active") {
        const page = await this.request("thread/turns/list", { threadId, limit: 1, sortDirection: "desc", itemsView: "summary" });
        live = page.data?.find(turn => turn.status === "inProgress");
      }
      if (live && !this.active.has(threadId)) this.active.set(threadId, { turnId: live.id, text: "", baseline: null, inherited: true, resolve() {}, reject() {} });
      this.loaded.add(threadId);
    }
  }

  async message(threadId, text, { model, effort, wait = false, images, sandbox, additionalContext, clientUserMessageId } = {}) {
    const attachments = imageInputs(images);
    if (typeof text !== "string" || (!text.trim() && !attachments.length)) throw new Error("A message is required");
    if (additionalContext !== undefined && (additionalContext === null || typeof additionalContext !== "object" || Array.isArray(additionalContext))) {
      throw new Error("Additional context must be an object keyed by source");
    }
    const context = additionalContext && Object.keys(additionalContext).length ? additionalContext : undefined;
    await this.load(threadId);
    const input = [...(text.trim() ? [{ type: "text", text, text_elements: [] }] : []), ...attachments];
    const current = this.active.get(threadId);
    if (current) {
      if (wait) throw new Error("This conversation already has an active turn");
      if (!current.turnId) throw new Error("The turn is still starting; wait a moment before steering it");
      await this.request("turn/steer", { threadId, expectedTurnId: current.turnId, input, ...(clientUserMessageId ? { clientUserMessageId } : {}), ...(context ? { additionalContext: context } : {}) });
      return { threadId, turnId: current.turnId, steered: true };
    }
    let resolve;
    let reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    promise.catch(() => {});
    const active = { resolve, reject, promise, text: "", turnId: null, baseline: this.usage.get(threadId)?.total || null };
    this.active.set(threadId, active);
    try {
      const policy = sandboxPolicy(sandbox);
      const response = await this.request("turn/start", { threadId, input, ...(clientUserMessageId ? { clientUserMessageId } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(policy ? { sandboxPolicy: policy, approvalPolicy: approvalForSandbox(sandbox) } : {}), ...(context ? { additionalContext: context } : {}) });
      this.settings.set(threadId, { ...this.settings.get(threadId), ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
      active.turnId ||= response.turn.id;
      return wait ? await promise : { threadId, turnId: active.turnId, steered: false };
    } catch (error) {
      if (this.active.get(threadId) === active) this.active.delete(threadId);
      reject(error);
      throw error;
    }
  }

  async steerActive(threadId, text) {
    const turnId = this.active.get(threadId)?.turnId;
    if (!turnId) return false;
    await this.request("turn/steer", { threadId, expectedTurnId: turnId, input: [{ type: "text", text, text_elements: [] }] });
    return true;
  }

  async compact(threadId) {
    await this.load(threadId);
    return this.request("thread/compact/start", { threadId });
  }

  async revert(threadId, beforeTurnId) {
    if (!this.known.has(threadId)) throw new Error("Unknown workbench conversation");
    if (typeof beforeTurnId !== "string" || !beforeTurnId) throw new Error("Choose a turn to rewind before");
    if (this.active.has(threadId)) throw new Error("Stop the current turn before rewinding this conversation");
    await this.load(threadId);
    const result = await this.request("thread/revert", { threadId, beforeTurnId });
    rmSync(this.eventPath(threadId), { force: true });
    for (const [id, approval] of this.approvals) if (approval.threadId === threadId) this.approvals.delete(id);
    this.emit("change", { kind: "agent", threadId, method: "thread/reverted", reverted: true, ...this.known.get(threadId) });
    return result || { threadId, beforeTurnId };
  }

  async modelSettings({ workflowId, threadId, role = "designer" } = {}) {
    if (!["architect", "builder", "benchmark", "regression", "designer", "supervisor", "worker"].includes(role)) throw new Error("Unknown conversation role");
    const binding = threadId ? this.known.get(threadId) : null;
    if (threadId && (!binding || workflowId && binding.workflowId !== workflowId)) throw new Error("Unknown workbench conversation");
    workflowId ||= binding?.workflowId;
    let cwd;
    if (workflowId) {
      const directory = this.store.directory(workflowId);
      const project = readJson(join(directory, "binding.json")).project;
      cwd = ["architect", "builder", "benchmark", "regression", "designer"].includes(binding?.role || role) ? directory : project;
      if (binding?.runId) {
        const run = readJson(join(this.store.home, "runs", binding.runId, "state.json"));
        cwd = Object.values(run.agents || {}).find(worker => worker.threadId === threadId)?.cwd || run.project;
      }
    }
    await this.connect();
    const [catalog, configuration] = await Promise.allSettled([
      this.request("model/list", { limit: 100 }, { timeout: 5000 }),
      this.request("config/read", { includeLayers: false, ...(cwd ? { cwd } : {}) }, { timeout: 5000 }),
    ]);
    if (catalog.status === "rejected" && configuration.status === "rejected") throw new Error("Could not load model settings from Codex2");
    const models = catalog.status === "fulfilled" ? [...(catalog.value.data || [])] : [];
    const warnings = [];
    let cursor = catalog.status === "fulfilled" ? catalog.value.nextCursor : null;
    const cursors = new Set();
    while (cursor && models.length < 1000 && !cursors.has(cursor)) {
      cursors.add(cursor);
      try {
        const page = await this.request("model/list", { limit: 100, cursor }, { timeout: 5000 });
        models.push(...(page.data || [])); cursor = page.nextCursor;
      } catch { warnings.push("Only part of the model catalog is available; custom entry is still supported."); break; }
    }
    const config = configuration.status === "fulfilled" ? configuration.value.config || {} : {};
    if (config.model && !models.some(item => item.model === config.model || item.id === config.model)) models.push({ id: config.model, model: config.model, displayName: "Configured model", defaultReasoningEffort: config.model_reasoning_effort || null, supportedReasoningEfforts: [] });
    const current = threadId ? this.settings.get(threadId) : null;
    const model = current?.model || config.model || models.find(item => item.isDefault)?.model || null;
    const metadata = models.find(item => item.model === model || item.id === model);
    const effort = current?.model ? current.effort || metadata?.defaultReasoningEffort || null : config.model_reasoning_effort || metadata?.defaultReasoningEffort || null;
    return { data: models, defaults: { model, effort, source: current?.model ? "conversation" : config.model ? "configuration" : "catalog" }, warnings: [...warnings, catalog.status === "rejected" ? "The model catalog is unavailable; custom model entry is still supported." : null, configuration.status === "rejected" ? "Effective configuration is unavailable; conversation or catalog settings are shown." : null].filter(Boolean) };
  }

  async designer(workflowId, text, options = {}) {
    const threadId = await this.ensureThread(workflowId, "designer", {
      cwd: this.store.directory(workflowId),
      role: "designer",
      model: options.model,
      instructions: soloInstructions,
      dynamicTools: soloTools,
    });
    return this.message(threadId, text, options);
  }

  async stop(threadId) {
    if (!this.known.has(threadId)) throw new Error("Unknown workbench conversation");
    await this.load(threadId);
    const active = this.active.get(threadId);
    if (active?.turnId) await this.request("turn/interrupt", { threadId, turnId: active.turnId });
  }

  turnUsage(threadId) {
    const active = this.active.get(threadId);
    if (!active?.usage?.total || !active.baseline) return null;
    const result = {};
    for (const field of ["totalTokens", "inputTokens", "outputTokens", "cachedInputTokens"]) {
      const current = active.usage.total[field];
      const baseline = active.baseline[field];
      if (field !== "cachedInputTokens" && (!Number.isFinite(current) || !Number.isFinite(baseline))) return null;
      const difference = (current || 0) - (baseline || 0);
      if (difference < 0) return null;
      result[field] = difference;
    }
    return result;
  }

  approve(id, decision) {
    if (!["accept", "decline"].includes(decision)) throw new Error("Choose accept or decline");
    const request = this.approvals.get(id);
    if (!request) throw new Error("Approval is no longer pending");
    this.send({ id: request.requestId, result: { decision } });
    this.approvals.delete(id);
    this.emit("change", { kind: "approval", threadId: request.threadId });
  }

  events(threadId, after, { tail = false, before } = {}) {
    const page = tail || before !== undefined ? readPreviousEvents(this.eventPath(threadId), before) : readEvents(this.eventPath(threadId), after);
    return { ...page, active: Boolean(this.active.has(threadId)), approvals: [...this.approvals.values()].filter(request => request.threadId === threadId) };
  }

  async turns(threadId, cursor, { limit = 40, itemsView = "full" } = {}) {
    if (!this.known.has(threadId)) throw new Error("Unknown workbench conversation");
    await this.load(threadId);
    return this.request("thread/turns/list", {
      threadId,
      limit,
      sortDirection: "desc",
      itemsView,
      ...(cursor ? { cursor } : {}),
    });
  }

  async close() {
    await Promise.allSettled([...this.active.keys()].map(threadId => this.stop(threadId)));
    this.child?.stdin.end();
    this.child?.kill();
    this.socket?.close();
    this.socket?.terminate();
  }
}
