import { contentKey } from "./store.mjs";
import { connectFlow, flowKey, putFlowNode, validateFlow } from "./flow.mjs";

export const requirementKinds = ["task", "agent", "decision", "parallel", "merge", "loop", "review", "schedule", "input", "output", "artifact", "note"];
export const relationKinds = ["sequence", "data", "dependency", "branch", "feedback"];

function clone(value) {
  return structuredClone(value);
}

function nodeIndex(graph, id) {
  const index = graph.nodes.findIndex(node => node.id === id);
  if (index < 0) throw new Error(`Requirement block ${id} does not exist`);
  return index;
}

function nextId(graph, prefix = "block") {
  let index = graph.nodes.length + 1;
  while (graph.nodes.some(node => node.id === `${prefix}-${index}`)) index++;
  return `${prefix}-${index}`;
}

function fallbackPosition(index) {
  return { x: 60 + (index % 3) * 290, y: 70 + Math.floor(index / 3) * 190 };
}

function nextOpenPosition(graph) {
  const width = 226;
  const height = 180;
  const gap = 24;
  const occupied = graph.nodes.map((node, index) => node.position || fallbackPosition(index));
  const overlaps = candidate => occupied.some(position =>
    candidate.x < position.x + width + gap
    && candidate.x + width + gap > position.x
    && candidate.y < position.y + height + gap
    && candidate.y + height + gap > position.y
  );
  for (let row = 0; row < 200; row++) {
    for (let column = 0; column < 7; column++) {
      const candidate = { x: 60 + column * 290, y: 70 + row * 230 };
      if (!overlaps(candidate)) return candidate;
    }
  }
  return { x: 60, y: 70 + graph.nodes.length * 230 };
}

function cleanNode(graph, node, existingId = null) {
  contentKey(node.id, `Requirement block ID (${node.title || "untitled"})`);
  if (graph.nodes.some(existing => existing.id === node.id && existing.id !== existingId)) throw new Error(`Duplicate requirement: ${node.id}`);
  if (typeof node.title !== "string" || !node.title.trim() || node.title.length > 240) throw new Error("A requirement block needs a title of 1–240 characters");
  if (typeof node.description !== "string") node.description = "";
  if (node.description.length > 8000) throw new Error("Requirement descriptions are limited to 8000 characters");
  if (node.kind !== undefined && !requirementKinds.includes(node.kind)) throw new Error(`Unknown requirement kind: ${node.kind}`);
  if (node.position !== undefined && (!node.position || ![node.position.x, node.position.y].every(Number.isFinite))) throw new Error("Invalid requirement position");
  if (node.acceptance !== undefined && (typeof node.acceptance !== "string" || node.acceptance.length > 4000)) throw new Error("Acceptance criteria are limited to 4000 characters");
  if (node.implementation !== undefined && (!Array.isArray(node.implementation) || !node.implementation.every(value => typeof value === "string"))) throw new Error("implementation must contain code/step references");
  for (const field of ["inputs", "outputs", "constraints"]) {
    if (node[field] !== undefined && (typeof node[field] !== "string" || node[field].length > 4000)) throw new Error(`Requirement ${field} are limited to 4000 characters`);
  }
  for (const [field, max] of [["workers", 32], ["queueCapacity", 10000], ["batchSize", 10000], ["flushAfterMs", 86400000]]) {
    if (node[field] !== undefined && (!Number.isInteger(node[field]) || node[field] < (field === "flushAfterMs" ? 0 : 1) || node[field] > max)) throw new Error(`Requirement ${field} must be an integer within range`);
  }
  return node;
}

function removeNode(graph, id) {
  const index = nodeIndex(graph, id);
  const [removed] = graph.nodes.splice(index, 1);
  graph.edges = graph.edges.filter(edge => edge.from !== id && edge.to !== id);
  for (const node of graph.nodes) if (node.parent === id) node.parent = removed.parent ?? null;
}

export function applyCanvasOperations(requirements, operations) {
  if (!Array.isArray(operations) || !operations.length) throw new Error("Provide at least one canvas operation");
  if (operations.length > 200) throw new Error("Apply at most 200 canvas operations at once");
  const graph = clone(requirements);
  graph.nodes ||= [];
  graph.edges ||= [];

  for (const operation of operations) {
    if (!operation || typeof operation !== "object" || Array.isArray(operation)) throw new Error("Each canvas operation must be an object");
    const op = operation.op;
    if (op === "add") {
      const node = cleanNode(graph, {
        id: operation.id || nextId(graph),
        kind: operation.kind || "task",
        title: operation.title,
        description: operation.description || "",
        position: operation.position || nextOpenPosition(graph),
        ...(operation.acceptance !== undefined ? { acceptance: operation.acceptance } : {}),
        ...(operation.inputs !== undefined ? { inputs: operation.inputs } : {}),
        ...(operation.outputs !== undefined ? { outputs: operation.outputs } : {}),
        ...(operation.constraints !== undefined ? { constraints: operation.constraints } : {}),
        ...(operation.workers !== undefined ? { workers: operation.workers } : {}),
        ...(operation.queueCapacity !== undefined ? { queueCapacity: operation.queueCapacity } : {}),
        ...(operation.batchSize !== undefined ? { batchSize: operation.batchSize } : {}),
        ...(operation.flushAfterMs !== undefined ? { flushAfterMs: operation.flushAfterMs } : {}),
      });
      graph.nodes.push(node);
      if (operation.parent !== undefined) {
        if (operation.parent !== null) nodeIndex(graph, operation.parent);
        node.parent = operation.parent;
      }
      continue;
    }
    if (op === "update") {
      const index = nodeIndex(graph, operation.id);
      const node = graph.nodes[index];
      const fields = operation.fields || {};
      if (typeof fields !== "object" || Array.isArray(fields)) throw new Error("update.fields must be an object");
      const allowed = new Set(["title", "description", "acceptance", "kind", "inputs", "outputs", "constraints", "workers", "queueCapacity", "batchSize", "flushAfterMs", "position", "implementation", "verified", "needsUpdate", "parent"]);
      if (Object.keys(fields).some(key => !allowed.has(key))) throw new Error("update.fields contains an unsupported field");
      if (fields.kind !== undefined && !requirementKinds.includes(fields.kind)) throw new Error(`Unknown requirement kind: ${fields.kind}`);
      if (fields.parent !== undefined && fields.parent !== null) nodeIndex(graph, fields.parent);
      Object.assign(node, clone(fields));
      cleanNode(graph, node, node.id);
      continue;
    }
    if (op === "delete") {
      removeNode(graph, operation.id);
      continue;
    }
    if (op === "move") {
      const node = graph.nodes[nodeIndex(graph, operation.id)];
      if (!operation.position || ![operation.position.x, operation.position.y].every(Number.isFinite)) throw new Error("move.position needs finite x and y");
      node.position = { x: operation.position.x, y: operation.position.y };
      continue;
    }
    if (op === "connect") {
      const from = operation.from;
      const to = operation.to;
      nodeIndex(graph, from);
      nodeIndex(graph, to);
      if (from === to) throw new Error("A block cannot connect to itself");
      const kind = operation.kind || "sequence";
      if (!relationKinds.includes(kind)) throw new Error(`Unknown relationship kind: ${kind}`);
      if (graph.edges.some(edge => edge.from === from && edge.to === to && (edge.kind || "sequence") === kind)) continue;
      graph.edges.push({ from, to, kind, ...(operation.label ? { label: String(operation.label).slice(0, 500) } : {}) });
      continue;
    }
    if (op === "disconnect") {
      graph.edges = graph.edges.filter(edge => !(edge.from === operation.from && edge.to === operation.to));
      continue;
    }
    throw new Error(`Unknown canvas operation: ${op}`);
  }
  return graph;
}

export function applyFlowOperations(flow, operations) {
  if (!Array.isArray(operations) || !operations.length) throw new Error("Provide at least one flow operation");
  if (operations.length > 200) throw new Error("Apply at most 200 flow operations at once");
  const graph = clone(flow || { nodes: [], edges: [] });
  graph.nodes ||= [];
  graph.edges ||= [];
  for (const operation of operations) {
    if (!operation || typeof operation !== "object" || Array.isArray(operation)) throw new Error("Each flow operation must be an object");
    if (operation.op === "add") {
      putFlowNode(graph, operation.id, {
        ...(operation.fields || {}),
        ...(operation.title ? { title: operation.title } : {}),
        ...(operation.kind ? { kind: operation.kind } : {}),
        ...(operation.description ? { description: operation.description } : {}),
        ...(operation.status ? { status: operation.status } : {}),
        ...(operation.parent !== undefined ? { parent: operation.parent } : {}),
        ...(operation.after !== undefined ? { after: operation.after } : {}),
        ...(operation.position ? { position: operation.position } : {}),
      });
      continue;
    }
    if (operation.op === "update") {
      flowKey(operation.id);
      if (!graph.nodes.some(node => node.id === operation.id)) throw new Error(`Flow node ${operation.id} does not exist`);
      putFlowNode(graph, operation.id, operation.fields || {});
      continue;
    }
    if (operation.op === "delete") {
      flowKey(operation.id);
      graph.nodes = graph.nodes.filter(node => node.id !== operation.id);
      graph.edges = graph.edges.filter(edge => edge.from !== operation.id && edge.to !== operation.id);
      for (const node of graph.nodes) if (node.parent === operation.id) delete node.parent;
      continue;
    }
    if (operation.op === "connect") {
      connectFlow(graph, operation.from, operation.to, { kind: operation.kind, label: operation.label });
      continue;
    }
    if (operation.op === "disconnect") {
      graph.edges = graph.edges.filter(edge => !(edge.from === operation.from && edge.to === operation.to));
      continue;
    }
    if (operation.op === "replace") {
      validateFlow(operation.flow);
      return clone(operation.flow);
    }
    throw new Error(`Unknown flow operation: ${operation.op}`);
  }
  validateFlow(graph);
  return graph;
}

function bounded(value, limit) {
  const text = JSON.stringify(value);
  return text.length <= limit ? value : { excerpt: text.slice(0, limit), omitted: true, note: "Read the canvas or source for the omitted detail." };
}

export function canvasSnapshot(requirements, flow, { nodeLimit = 160, edgeLimit = 300, limit = 48000 } = {}) {
  const nodes = requirements.nodes.slice(0, nodeLimit).map(node => ({
    id: node.id,
    title: node.title,
    kind: node.kind || "task",
    description: (node.description || "").slice(0, 700),
    ...(node.acceptance ? { acceptance: node.acceptance.slice(0, 400) } : {}),
    ...(node.inputs ? { inputs: node.inputs.slice(0, 300) } : {}),
    ...(node.outputs ? { outputs: node.outputs.slice(0, 300) } : {}),
    ...(node.constraints ? { constraints: node.constraints.slice(0, 300) } : {}),
    ...(node.position ? { position: node.position } : {}),
    ...(node.implementation?.length ? { implementation: node.implementation.slice(0, 20) } : {}),
    ...(node.verified ? { verified: true } : {}),
    ...(node.needsUpdate ? { needsUpdate: true } : {}),
  }));
  const ids = new Set(nodes.map(node => node.id));
  const edges = requirements.edges.filter(edge => ids.has(edge.from) && ids.has(edge.to)).slice(0, edgeLimit);
  const flowNodes = (flow?.nodes || []).slice(0, 120).map(node => ({
    id: node.id,
    title: node.title,
    kind: node.kind || "task",
    status: node.status || "planned",
    ...(node.parent ? { parent: node.parent } : {}),
    ...(node.refs ? { refs: node.refs } : {}),
    ...(node.controls?.length ? { controls: node.controls.slice(0, 8) } : {}),
  }));
  const flowIds = new Set(flowNodes.map(node => node.id));
  const flowEdges = (flow?.edges || []).filter(edge => flowIds.has(edge.from) && flowIds.has(edge.to)).slice(0, 200);
  return bounded({
    requirements: {
      totalNodes: requirements.nodes.length,
      totalEdges: requirements.edges.length,
      nodes,
      edges,
      omittedNodes: Math.max(0, requirements.nodes.length - nodes.length),
    },
    implementationFlow: {
      totalNodes: flow?.nodes?.length || 0,
      totalEdges: flow?.edges?.length || 0,
      nodes: flowNodes,
      edges: flowEdges,
      omittedNodes: Math.max(0, (flow?.nodes?.length || 0) - flowNodes.length),
    },
  }, limit);
}
