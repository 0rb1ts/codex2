export const nodeKinds = ["task", "agent", "decision", "parallel", "merge", "loop", "review", "schedule", "artifact", "group", "input", "output", "note"];
export const nodeStates = ["planned", "running", "completed", "failed", "skipped", "cancelled", "interrupted", "waiting_review", "rejected", "obsolete"];
const maxNodes = 5000;
const maxEdges = 15000;
const edgeKinds = ["sequence", "data", "contains", "branch", "feedback", "dependency"];
const controlTypes = ["text", "number", "range", "checkbox", "select"];

function controlKey(key, label = "Control key") {
  if (typeof key !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_:/.-]{0,127}$/.test(key) || ["constructor", "prototype"].includes(key)) throw new Error(`${label} must be 1–128 letters, numbers, _, -, /, : or ., starting with a letter or number`);
  return key;
}

function validateControls(controls) {
  if (!Array.isArray(controls) || controls.length > 24) throw new Error("A graph node supports at most 24 runtime controls");
  const keys = new Set();
  for (const control of controls) {
    if (!control || typeof control !== "object" || Array.isArray(control)) throw new Error("Each runtime control must be an object");
    controlKey(control.key);
    if (keys.has(control.key)) throw new Error(`Duplicate runtime control: ${control.key}`);
    keys.add(control.key);
    const type = control.type || "text";
    if (!controlTypes.includes(type)) throw new Error(`Unknown runtime control type: ${type}`);
    if (control.label !== undefined && (typeof control.label !== "string" || control.label.length > 120)) throw new Error("Runtime control labels are limited to 120 characters");
    if (control.description !== undefined && (typeof control.description !== "string" || control.description.length > 500)) throw new Error("Runtime control descriptions are limited to 500 characters");
    for (const field of ["min", "max", "step"]) if (control[field] !== undefined && !Number.isFinite(control[field])) throw new Error(`Runtime control ${field} must be a finite number`);
    if (control.min !== undefined && control.max !== undefined && control.min > control.max) throw new Error("Runtime control min must not exceed max");
    if (control.step !== undefined && control.step <= 0) throw new Error("Runtime control step must be positive");
    if (type === "checkbox") {
      if (control.value !== undefined && typeof control.value !== "boolean") throw new Error("Checkbox control values must be boolean");
    } else if (type === "number" || type === "range") {
      if (control.value !== undefined && (!Number.isFinite(control.value) || control.min !== undefined && control.value < control.min || control.max !== undefined && control.value > control.max)) throw new Error("Number control values must be finite and within min/max");
    } else if (type === "select") {
      if (!Array.isArray(control.options) || !control.options.length || control.options.length > 100) throw new Error("Select controls need 1–100 options");
      const values = new Set();
      for (const option of control.options) {
        const value = typeof option === "string" ? option : option?.value;
        if (typeof value !== "string" || !value.length || value.length > 120 || values.has(value)) throw new Error("Select options need unique string values of 1–120 characters");
        if (typeof option === "object" && option.label !== undefined && (typeof option.label !== "string" || option.label.length > 120)) throw new Error("Select option labels are limited to 120 characters");
        values.add(value);
      }
      if (control.value !== undefined && (typeof control.value !== "string" || !values.has(control.value))) throw new Error("Select control value must match one of its options");
    } else if (control.value !== undefined && (typeof control.value !== "string" || control.value.length > 4000)) {
      throw new Error("Text control values are limited to 4000 characters");
    }
  }
}

export function flowKey(key) {
  if (typeof key !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_:/.-]{0,239}$/.test(key) || ["constructor", "prototype"].includes(key)) throw new Error("Use a short stable graph key (letters, numbers, _, -, /, :, .)");
  return key;
}

function validateNode(node) {
  flowKey(node.id);
  if (typeof node.title !== "string" || !node.title.trim() || node.title.length > 240) throw new Error("Graph nodes need a title of 1–240 characters");
  if (!nodeKinds.includes(node.kind || "task")) throw new Error("Unknown workflow graph node kind");
  if (node.status !== undefined && !nodeStates.includes(node.status)) throw new Error("Unknown workflow graph node status");
  if (node.description !== undefined && (typeof node.description !== "string" || node.description.length > 4000)) throw new Error("Graph descriptions are limited to 4000 characters");
  if (node.controls !== undefined) validateControls(node.controls);
  if (node.position && ![node.position.x, node.position.y].every(value => Number.isFinite(value) && value >= 0 && value <= 100000)) throw new Error("Invalid graph position");
  if (node.data !== undefined && JSON.stringify(node.data).length > 16000) throw new Error("Graph detail exceeds 16000 characters; publish large results and keep a reference");
}

export function validateFlow(graph) {
  if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges) || graph.nodes.length > maxNodes || graph.edges.length > maxEdges) throw new Error("Invalid workflow graph (maximum 5000 nodes / 15000 connections)");
  if (JSON.stringify(graph).length > 2 * 1024 * 1024) throw new Error("Workflow graph exceeds 2 MiB");
  const nodes = new Map();
  for (const node of graph.nodes) {
    validateNode(node);
    if (nodes.has(node.id)) throw new Error(`Duplicate workflow graph node: ${node.id}`);
    nodes.set(node.id, node);
  }
  for (const node of graph.nodes) {
    const seen = new Set([node.id]);
    for (let parent = node.parent; parent; parent = nodes.get(parent)?.parent) {
      if (!nodes.has(parent) || seen.has(parent)) throw new Error("Graph groups must exist and cannot contain a parent cycle");
      seen.add(parent);
    }
  }
  for (const edge of graph.edges) {
    if (!nodes.has(edge.from) || !nodes.has(edge.to)) throw new Error("Workflow connection references a missing node");
    if (!edgeKinds.includes(edge.kind || "sequence")) throw new Error("Unknown workflow connection kind");
    if (edge.label !== undefined && (typeof edge.label !== "string" || edge.label.length > 240)) throw new Error("Connection labels are limited to 240 characters");
  }
  return graph;
}

export function createFlow(template = { nodes: [], edges: [] }) {
  validateFlow(template);
  return { version: 1, revision: 0, nodes: template.nodes.map(node => ({ ...structuredClone(node), kind: node.kind || "task", status: "planned", origin: "declared" })), edges: structuredClone(template.edges), omittedUpdates: 0 };
}

export function connectFlow(graph, from, to, options = {}, automatic = false) {
  flowKey(from);
  flowKey(to);
  if (from === to) return;
  if (![from, to].every(id => graph.nodes.some(node => node.id === id))) {
    if (automatic) return;
    throw new Error("Create both graph nodes before connecting them");
  }
  const kind = options.kind || "sequence";
  if (!edgeKinds.includes(kind)) throw new Error("Unknown workflow connection kind");
  if (options.label !== undefined && (typeof options.label !== "string" || options.label.length > 240)) throw new Error("Connection labels are limited to 240 characters");
  const existing = graph.edges.find(edge => edge.from === from && edge.to === to && (edge.kind || "sequence") === kind);
  if (existing) { if (options.label !== undefined) existing.label = options.label; return; }
  if (graph.edges.length >= maxEdges) { if (automatic) { graph.omittedUpdates++; return; } throw new Error("Workflow graph connection limit reached"); }
  graph.edges.push({ from, to, kind, ...(options.label ? { label: options.label } : {}) });
}

export function putFlowNode(graph, id, options = {}, automatic = false) {
  flowKey(id);
  const existing = graph.nodes.find(node => node.id === id);
  const previousParent = existing?.parent;
  const node = { ...(existing || { id, title: id, kind: "task", status: "planned", origin: automatic ? "observed" : "dynamic" }), ...options, id };
  const after = options.after === undefined ? [] : Array.isArray(options.after) ? options.after : [options.after];
  delete node.after;
  validateNode(node);
  if (node.parent && !graph.nodes.some(parent => parent.id === node.parent) || after.some(key => !graph.nodes.some(previous => previous.id === key))) throw new Error("Create graph parents and predecessors before their children");
  const seen = new Set([id]);
  for (let parent = node.parent; parent; parent = graph.nodes.find(item => item.id === parent)?.parent) {
    if (seen.has(parent)) throw new Error("Graph groups cannot contain a parent cycle");
    seen.add(parent);
  }
  if (!existing && graph.nodes.length >= maxNodes) { if (automatic) { graph.omittedUpdates++; return null; } throw new Error("Workflow graph node limit reached"); }
  if (existing) Object.assign(existing, node); else graph.nodes.push(node);
  if (previousParent !== node.parent) graph.edges = graph.edges.filter(edge => edge.kind !== "contains" || edge.to !== id || edge.from === node.parent);
  if (node.parent) connectFlow(graph, node.parent, id, { kind: "contains" }, automatic);
  for (const previous of after) connectFlow(graph, previous, id, { kind: "sequence" }, automatic);
  graph.revision++;
  return existing || node;
}

export function graphNodeId(run, type, key, explicit) {
  if (explicit) return flowKey(explicit);
  if (type === "step" && run.flow?.nodes.some(node => node.id === key)) return key;
  return flowKey(`${type}/${key}`);
}

export function projectFlowEvent(run, event) {
  const graph = run.flow;
  if (!graph) return false;
  const now = new Date().toISOString();
  const record = (id, options) => putFlowNode(graph, id, options, true);
  const finish = (id, status, options = {}) => {
    const node = graph.nodes.find(item => item.id === id);
    if (node) record(id, { status, endedAt: now, ...options });
  };
  if (event.type === "step.started" || event.type === "step.reused") {
    const step = run.checkpoints[event.key];
    const id = step.nodeId || graphNodeId(run, "step", event.key);
    const existing = graph.nodes.find(node => node.id === id);
    record(id, { ...(existing ? {} : { title: event.key.slice(0, 240), kind: "task" }), status: event.type === "step.reused" ? "completed" : "running", ...(event.parent && event.parent !== id && (!existing || existing.origin === "observed") ? { parent: event.parent } : {}), refs: { ...existing?.refs, step: event.key }, startedAt: step.startedAt, ...(event.type === "step.reused" ? { reused: true, endedAt: step.completedAt } : { error: null, endedAt: null }) });
    if (event.after) connectFlow(graph, event.after, step.nodeId || graphNodeId(run, "step", event.key), { kind: "sequence" }, true);
  } else if (event.type === "step.completed" || event.type === "step.failed") {
    const step = run.checkpoints[event.key];
    finish(step?.nodeId || graphNodeId(run, "step", event.key), event.type === "step.completed" ? "completed" : "failed", { error: event.error || null });
  } else if (["agent.started", "agent.completed", "agent.failed", "agent.interrupted"].includes(event.type)) {
    const entry = Object.entries(run.agents).findLast(([, worker]) => worker.key === event.key && (!event.attempt || worker.attempt === event.attempt) && (!event.threadId || worker.threadId === event.threadId));
    if (!entry) return false;
    const [key, worker] = entry;
    const id = worker.nodeId || graphNodeId(run, "agent", key);
    const existing = graph.nodes.find(node => node.id === id);
    record(id, { title: existing?.title || worker.key, kind: existing?.kind || "agent", status: existing?.refs?.step && run.checkpoints[existing.refs.step]?.status === "running" ? "running" : worker.status, ...(event.parent && event.parent !== id && (!existing || existing.origin === "observed") ? { parent: event.parent } : {}), refs: { ...existing?.refs, worker: key }, startedAt: worker.startedAt, endedAt: worker.completedAt || (worker.status === "running" ? null : now), error: worker.error || null });
    if (event.after) connectFlow(graph, event.after, id, { kind: "sequence" }, true);
  } else if (event.type === "data.updated") {
    const id = `output/${event.key}`;
    const existing = graph.nodes.find(node => node.id === id);
    record(id, { title: existing?.title || event.key, kind: existing?.kind || "artifact", status: "completed", refs: { output: event.key }, endedAt: now, updates: (existing?.updates || 0) + 1 });
    if (event.from) connectFlow(graph, event.from, id, { kind: "data" }, true);
  } else if (["run.event_started", "run.event_completed", "run.event_failed"].includes(event.type)) {
    const id = event.node || `input/${event.event}`;
    const existing = graph.nodes.find(node => node.id === id);
    const started = event.type === "run.event_started";
    const failed = event.type === "run.event_failed";
    record(id, {
      title: existing?.title || event.event,
      kind: existing?.kind || "input",
      description: existing?.description || `Input interface: ${event.event}`,
      status: started ? "running" : failed ? "failed" : "completed",
      refs: { ...existing?.refs, event: event.event },
      data: { ...existing?.data, lastEvent: event.event, internal: Boolean(event.internal) },
      startedAt: existing?.startedAt || (started ? now : undefined),
      endedAt: started ? null : now,
      error: failed ? event.error : null,
      updates: (existing?.updates || 0) + (started ? 1 : 0),
    });
  } else if (event.type === "review.requested" || event.type === "review.decided") {
    const review = run.reviews[event.key];
    const id = review?.nodeId || `review/${event.key}`;
    const existing = graph.nodes.find(node => node.id === id);
    record(id, { title: existing?.title || event.key, kind: "review", description: review.question.slice(0, 4000), status: review.decision ? review.decision.approved ? "completed" : "rejected" : "waiting_review", ...(event.parent && (!existing || existing.origin === "observed") ? { parent: event.parent } : {}), refs: { review: event.key } });
  } else if (["run.failed", "run.interrupted", "run.cancelled", "run.completed"].includes(event.type)) {
    for (const node of graph.nodes) {
      if (["running", "waiting_review"].includes(node.status)) finish(node.id, event.type === "run.completed" ? "interrupted" : event.type.slice(4), { error: event.error || "Run ended before this node completed" });
    }
  } else return false;
  return true;
}

export function legacyFlow(run) {
  const copy = { ...run, flow: createFlow() };
  for (const [key, step] of Object.entries(run.checkpoints)) {
    projectFlowEvent(copy, { type: "step.started", key });
    if (step.status === "done" || step.status === "failed") projectFlowEvent(copy, { type: step.status === "done" ? "step.completed" : "step.failed", key, error: step.error });
  }
  for (const worker of Object.values(run.agents)) projectFlowEvent(copy, { type: "agent.started", key: worker.key, attempt: worker.attempt });
  for (const key of Object.keys(run.outputs)) projectFlowEvent(copy, { type: "data.updated", key });
  for (const key of Object.keys(run.reviews)) projectFlowEvent(copy, { type: "review.requested", key });
  if (["failed", "interrupted", "cancelled", "completed"].includes(run.status)) projectFlowEvent(copy, { type: `run.${run.status}`, error: run.error });
  copy.flow.legacy = true;
  return copy.flow;
}
