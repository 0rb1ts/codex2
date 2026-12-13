import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { parallel } from "../sdk.mjs";
import { AsyncLocalStorage } from "node:async_hooks";

let counter = 0;
const pending = new Map();
const abort = new AbortController();
const activeSteps = new Set();
let runtimeControls = {};
const controlListeners = new Set();

function request(type, payload = {}) {
  abort.signal.throwIfAborted();
  const id = ++counter;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    process.send({ id, type, ...payload });
  });
}

process.on("message", async message => {
  if (message.type === "cancel") {
    abort.abort(new Error("Run cancelled"));
    for (const entry of pending.values()) entry.reject(abort.signal.reason);
    pending.clear();
    return;
  }
  if (message.id !== undefined) {
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    message.error ? entry.reject(new Error(message.error)) : entry.resolve(message.result);
    return;
  }
  if (message.type === "control") {
    runtimeControls = { ...runtimeControls, ...(message.values || {}) };
    for (const listener of controlListeners) {
      try { Promise.resolve(listener(structuredClone(runtimeControls))).catch(() => {}); }
      catch {}
    }
    return;
  }
  if (message.type !== "start") return;
  const scopes = new AsyncLocalStorage();
  const root = { node: null, last: null };
  const scope = () => scopes.getStore() || root;
  const runtimeState = { ...(message.run.state || {}) };
  runtimeControls = { ...(message.run.controls || {}) };
  controlListeners.clear();
  let currentEvent = null;
  const ctx = {
    runId: message.run.id,
    project: message.run.project,
    signal: abort.signal,
    get event() { return currentEvent; },
    control: (key, fallback = null) => Object.hasOwn(runtimeControls, key) ? runtimeControls[key] : fallback,
    controls: () => structuredClone(runtimeControls),
    onControl(handler) {
      if (typeof handler !== "function") throw new Error("onControl requires a function");
      controlListeners.add(handler);
      return () => controlListeners.delete(handler);
    },
    input: (key, fallback = null) => message.run.stepInputs?.[key] ?? fallback,
    async nextEvent() {
      const event = await request("event.next");
      currentEvent = event;
      return event;
    },
    async *events() {
      while (!abort.signal.aborted) yield await ctx.nextEvent();
    },
    emit: (name, data = null, options = {}) => request("event.emit", { event: name, node: options.node || null, data: data === undefined ? null : data }),
    queue: {
      size: () => request("queue.size"),
      inspect: (limit = 20) => request("queue.inspect", { limit }),
      clear: () => request("queue.clear"),
    },
    schedule: {
      list: () => request("schedule.list"),
      upsert: task => request("schedule.upsert", { task }),
      remove: id => request("schedule.remove", { id }),
    },
    controlHistory: (limit = 50) => request("control.history", { limit }),
    state: {
      get: (key, fallback = null) => Object.hasOwn(runtimeState, key) ? runtimeState[key] : fallback,
      all: () => structuredClone(runtimeState),
      async set(key, value) {
        const saved = await request("state.set", { key, value: value === undefined ? null : value });
        runtimeState[key] = saved;
        return saved;
      },
      async delete(key) {
        await request("state.delete", { key });
        delete runtimeState[key];
      },
    },
    graph: {
      node: (key, options = {}) => request("graph.node", { key, options, parent: scope().node }),
      connect: (from, to, options = {}) => request("graph.connect", { from, to, options }),
    },
    async step(key, work, { input = null, node } = {}) {
      if (typeof key !== "string" || !key || key.length > 200) throw new Error("Use a short stable step key");
      if (activeSteps.has(key)) throw new Error(`Step ${key} is already running`);
      activeSteps.add(key);
      try {
        const effectiveInput = message.run.stepInputs?.[key] ?? input;
        const fingerprint = createHash("sha256").update(JSON.stringify(effectiveInput)).digest("hex");
        const parent = scope();
        const saved = await request("step.start", { key, fingerprint, node, parent: parent.node, after: parent.last });
        if (saved.reused) { parent.last = saved.nodeId; return saved.value; }
        try {
          const value = await scopes.run({ node: saved.nodeId, last: null }, work);
          await request("step.complete", { key, value: value === undefined ? null : value });
          parent.last = saved.nodeId;
          return value;
        } catch (error) {
          if (!abort.signal.aborted) await request("step.fail", { key, error: error.message });
          throw error;
        }
      } finally {
        activeSteps.delete(key);
      }
    },
    async parallel(items, work, options = {}) {
      const parent = scope();
      const group = options.key ? await ctx.graph.node(options.key, { kind: "parallel", ...(options.title ? { title: options.title } : {}), status: "running", ...(parent.last ? { after: parent.last } : {}) }) : parent.node;
      try {
        const result = await parallel(items, (item, index) => scopes.run({ node: group, last: null }, () => work(item, index)), { ...options, signal: abort.signal });
        if (options.key) await ctx.graph.node(group, { status: "completed" });
        parent.last = options.key ? group : null;
        return result;
      } catch (error) {
        if (options.key && !abort.signal.aborted) await ctx.graph.node(group, { status: "failed", data: { error: error.message } });
        throw error;
      }
    },
    async repeat(key, { maxIterations }, work) {
      if (!Number.isSafeInteger(maxIterations) || maxIterations < 1 || maxIterations > 10000) throw new Error("Set maxIterations between 1 and 10000");
      const parent = scope();
      const group = await ctx.graph.node(`loop/${key}`, { kind: "loop", status: "running", ...(parent.last ? { after: parent.last } : {}) });
      try {
        return await scopes.run({ node: group, last: null }, async () => {
          for (let iteration = 0; iteration < maxIterations; iteration++) {
            const result = await ctx.step(`${key}:${iteration}`, () => work(iteration));
            if (!result || typeof result.done !== "boolean") throw new Error("repeat must return {done, value}");
            if (result.done) { await ctx.graph.node(group, { parent: parent.node, status: "completed", data: { iterations: iteration + 1 } }); parent.last = group; return result.value; }
          }
          throw new Error(`Loop ${key} reached its iteration limit`);
        });
      } catch (error) {
        if (!abort.signal.aborted) await ctx.graph.node(group, { status: "failed", data: { error: error.message } });
        throw error;
      }
    },
    async agent(options) {
      const parent = scope();
      const result = await request("agent", { options, parent: parent.node, after: parent.last });
      parent.last = result.nodeId;
      return result;
    },
    publish: (key, data, options = {}) => request("publish", { key, data, from: options.from || scope().node || scope().last }),
    log: text => request("log", { text }),
    review: (key, question) => request("review", { key, question, parent: scope().node }),
  };
  try {
    const definition = (await import(pathToFileURL(message.entry).href)).default;
    const action = message.run.action ? definition.actions?.[message.run.action] : null;
    if (message.run.action && typeof action !== "function") throw new Error("Workflow action does not exist");
    const persistent = !message.run.action && definition.persistent === true;
    const hasHandler = persistent && typeof definition.handle === "function";
    await request("config", { persistent, hasHandler });
    let result;
    if (hasHandler) {
      if (!message.run.initialized) {
        await scopes.run(root, () => definition.run(ctx, message.run.input));
        await request("initialized");
      }
      while (!abort.signal.aborted) {
        const event = await ctx.nextEvent();
        try {
          await scopes.run(root, () => definition.handle(ctx, event));
          await request("event.completed", { eventId: event.id });
        } catch (error) {
          if (abort.signal.aborted) throw error;
          await request("event.failed", { eventId: event.id, error: error.message });
        }
      }
      process.exit(0);
    }
    result = await scopes.run(root, () => (action || definition.run)(ctx, message.run.input));
    await request("complete", { result: result === undefined ? null : result });
    process.exit(0);
  } catch (error) {
    try { process.send({ type: "failed", error: error.stack || error.message }); }
    finally { process.exit(1); }
  }
});
