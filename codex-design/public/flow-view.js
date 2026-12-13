import { escape, printable } from "./components.js";
import { icon } from "./icons.js";
import { EdgeRouter } from "./edge-router.js";
import { renderReviews } from "./run-view.js";

let sequence = 0;
const symbols = { task: "check", agent: "chat", decision: "branch", parallel: "branch", loop: "refresh", review: "shield", schedule: "clock", artifact: "file", group: "layers", input: "import", output: "export", note: "book" };
const stateLabel = status => (status || "planned").replaceAll("_", " ");
const searchIcon = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5"/></svg>';
const nodeWidth = 216;
const nodeHeight = node => node.kind === "group" ? 76 : 116;
const attentionStates = new Set(["running", "waiting_review", "failed", "interrupted", "rejected"]);
const liveStates = new Set(["running", "waiting_review", "pausing", "paused"]);
const controlStates = new Set([...liveStates, "interrupted", "cancelled", "failed"]);
const edgeKinds = ["sequence", "data", "dependency", "branch", "feedback", "contains", "active"];
const nodeShapes = {
  task: "M13 1H203Q215 1 215 13V103Q215 115 203 115H13Q1 115 1 103V13Q1 1 13 1Z",
  agent: "M19 1H197Q215 1 215 19V97Q215 115 197 115H19Q1 115 1 97V19Q1 1 19 1Z",
  decision: "M27 1H189L215 58 189 115H27L1 58Z",
  parallel: "M13 1H203L215 13V103L203 115H13L1 103V13Z",
  loop: "M29 1H187Q215 1 215 29V87Q215 115 187 115H29Q1 115 1 87V29Q1 1 29 1ZM10 32V84M206 32V84",
  review: "M13 1H188L215 28V103Q215 115 203 115H13Q1 115 1 103V13Q1 1 13 1ZM188 1V28H215",
  input: "M43 1H173Q215 1 215 43V73Q215 115 173 115H43Q1 115 1 73V43Q1 1 43 1Z",
  output: "M43 1H173Q215 1 215 43V73Q215 115 173 115H43Q1 115 1 73V43Q1 1 43 1Z",
  artifact: "M9 1H181L215 35V107Q215 115 207 115H9Q1 115 1 107V9Q1 1 9 1ZM181 1V35H215",
  note: "M5 1H211Q215 1 215 5V111Q215 115 211 115H5Q1 115 1 111V5Q1 1 5 1Z",
  group: "M13 1H203Q215 1 215 13V63Q215 75 203 75H13Q1 75 1 63V13Q1 1 13 1Z",
};

function controlValue(control, current) {
  if (current && Object.prototype.hasOwnProperty.call(current, control.key)) return current[control.key];
  if (control.value !== undefined) return control.value;
  if (control.type === "checkbox") return false;
  if (control.type === "number" || control.type === "range") return control.min ?? 0;
  if (control.type === "select") return typeof control.options[0] === "string" ? control.options[0] : control.options[0].value;
  return "";
}

function optionValue(option) {
  return typeof option === "string" ? option : option.value;
}

function optionLabel(option) {
  return typeof option === "string" ? option : option.label || option.value;
}

function controlField(control, value) {
  const name = escape(control.key);
  const attributes = control.description ? ` title="${escape(control.description)}"` : "";
  if (control.type === "checkbox") {
    return `<label class="flow-control-checkbox"><input name="${name}" type="checkbox"${value ? " checked" : ""}${attributes}><span>${escape(control.label || control.key)}</span></label>`;
  }
  const label = escape(control.label || control.key);
  if (control.type === "range") {
    const min = control.min ?? 0;
    const max = control.max ?? 100;
    const step = control.step ?? 1;
    return `<label class="flow-control-range"><span>${label}<output>${escape(value)}</output></span><input name="${name}" type="range" min="${min}" max="${max}" step="${step}" value="${escape(value)}" data-control-range${attributes}></label>`;
  }
  if (control.type === "select") {
    return `<label>${label}<select name="${name}"${attributes}>${control.options.map(option => {
      const optionVal = optionValue(option);
      return `<option value="${escape(optionVal)}"${String(optionVal) === String(value) ? " selected" : ""}>${escape(optionLabel(option))}</option>`;
    }).join("")}</select></label>`;
  }
  if (control.type === "number") {
    const min = control.min !== undefined ? ` min="${control.min}"` : "";
    const max = control.max !== undefined ? ` max="${control.max}"` : "";
    const step = control.step !== undefined ? ` step="${control.step}"` : "";
    return `<label>${label}<input name="${name}" type="number" value="${escape(value)}"${min}${max}${step}${attributes}></label>`;
  }
  return `<label>${label}<input name="${name}" type="text" value="${escape(value)}"${attributes}></label>`;
}

export function mainFlowIds(graph) {
  const authored = graph.nodes.some(node => node.origin !== "observed" && !["note", "artifact", "group"].includes(node.kind));
  const hasSteps = graph.nodes.some(node => !["note", "artifact", "group"].includes(node.kind));
  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  const outgoing = new Set(graph.edges.filter(edge => edge.kind !== "contains").map(edge => edge.from));
  const primary = new Set(graph.nodes.filter(node => {
    if (["note", "group"].includes(node.kind)) return false;
    const outputs = graph.edges.filter(edge => edge.from === node.id && edge.kind !== "contains");
    if (node.kind === "task" && node.origin !== "dynamic" && outputs.length && outputs.every(edge => edge.kind === "dependency") && !graph.edges.some(edge => edge.to === node.id && !["dependency", "contains"].includes(edge.kind))) return false;
    if (node.kind === "review" && attentionStates.has(node.status)) return true;
    if (authored && node.origin === "observed" && !attentionStates.has(node.status)) return false;
    if (node.kind === "artifact") return !hasSteps || node.origin !== "observed" && !node.parent && !outgoing.has(node.id);
    if (authored && node.origin === "dynamic" && byId.get(node.parent)?.kind === "group" && !node.position && ["input", "output"].includes(node.kind)) return false;
    return true;
  }).map(node => node.id));
  for (const node of graph.nodes) if (node.kind === "group" && !graph.nodes.some(child => child.parent === node.id && primary.has(child.id))) primary.delete(node.id);
  return primary;
}

export function flowConnections(graph, main = false) {
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const children = new Map();
  for (const node of graph.nodes) {
    if (!children.has(node.parent)) children.set(node.parent, []);
    children.get(node.parent).push(node);
  }
  const connections = new Map();
  for (const edge of graph.edges) {
    if (!nodes.has(edge.from) || !nodes.has(edge.to) || edge.kind === "contains") continue;
    const branches = main && nodes.get(edge.from).kind === "parallel" && nodes.get(edge.to).parent !== edge.from ? children.get(edge.from) || [] : [];
    const sources = branches.length ? branches.map(node => node.id) : [edge.from];
    for (const from of sources) {
      if (from === edge.to) continue;
      const key = `${from}\u0000${edge.to}\u0000${edge.kind === "feedback"}`;
      const connection = { ...edge, from, ...(branches.length ? { parallel: edge.from } : {}) };
      if (!connections.has(key) || edge.label) connections.set(key, connection);
    }
  }
  const result = [...connections.values()];
  if (!main || nodes.size > 300) return result;
  const outgoing = new Map();
  for (const edge of result) {
    if (edge.kind === "feedback") continue;
    if (!outgoing.has(edge.from)) outgoing.set(edge.from, []);
    outgoing.get(edge.from).push(edge.to);
  }
  return result.filter(edge => {
    if (edge.label || ["feedback", "branch"].includes(edge.kind)) return true;
    const pending = (outgoing.get(edge.from) || []).filter(next => next !== edge.to);
    const visited = new Set([edge.from]);
    for (let cursor = 0; cursor < pending.length; cursor++) {
      const current = pending[cursor];
      if (current === edge.to) return false;
      if (visited.has(current)) continue;
      visited.add(current);
      pending.push(...(outgoing.get(current) || []));
    }
    return true;
  });
}

export function layeredFlow(graph, previous = new Map()) {
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const incoming = new Map(graph.nodes.map(node => [node.id, new Set()]));
  const outgoing = new Map(graph.nodes.map(node => [node.id, new Set()]));
  for (const edge of graph.edges) {
    if (["feedback", "contains"].includes(edge.kind) || edge.from === edge.to || !nodes.has(edge.from) || !nodes.has(edge.to)) continue;
    incoming.get(edge.to).add(edge.from);
    outgoing.get(edge.from).add(edge.to);
  }
  const degree = new Map([...incoming].map(([id, parents]) => [id, parents.size]));
  const pending = new Set(nodes.keys());
  const ready = [...pending].filter(id => !degree.get(id));
  const ranks = new Map();
  let cursor = 0;
  while (pending.size) {
    const id = cursor < ready.length ? ready[cursor++] : pending.values().next().value;
    if (!pending.delete(id)) continue;
    const parents = [...incoming.get(id)].filter(parent => ranks.has(parent));
    ranks.set(id, parents.length ? Math.max(...parents.map(parent => ranks.get(parent))) + 1 : 0);
    for (const next of outgoing.get(id)) {
      degree.set(next, degree.get(next) - 1);
      if (!degree.get(next)) ready.push(next);
    }
  }
  const layers = [];
  for (const [id, rank] of ranks) (layers[rank] ||= []).push(id);
  const order = new Map();
  const updateOrder = () => layers.forEach(layer => layer.forEach((id, index) => order.set(id, index)));
  updateOrder();
  for (let pass = 0; pass < 6; pass++) {
    const descending = pass % 2 === 1;
    const indices = Array.from({ length: layers.length }, (_, index) => descending ? layers.length - 1 - index : index);
    for (const rank of indices) {
      const neighbors = descending ? outgoing : incoming;
      const score = id => {
        const adjacent = [...neighbors.get(id)].filter(other => descending ? ranks.get(other) > rank : ranks.get(other) < rank);
        return adjacent.length ? adjacent.reduce((sum, other) => sum + order.get(other), 0) / adjacent.length : order.get(id);
      };
      layers[rank].sort((left, right) => score(left) - score(right) || order.get(left) - order.get(right));
      layers[rank].forEach((id, index) => order.set(id, index));
    }
  }
  const positions = new Map();
  const width = Math.max(1, ...layers.map(layer => layer.length)) * 284;
  for (const [rank, layer] of layers.entries()) {
    const offset = 64 + (width - layer.length * 284) / 2;
    for (const [index, id] of layer.entries()) {
      const saved = previous.get(id);
      positions.set(id, saved && Math.round((saved.y - 52) / 208) === rank ? { ...saved } : { x: offset + index * 284, y: 52 + rank * 208 });
    }
  }
  const occupied = new Map();
  const place = id => {
    const position = positions.get(id);
    const row = Math.floor(position.y / 152);
    const neighbors = [row - 1, row, row + 1].flatMap(key => occupied.get(key) || []);
    while (neighbors.some(other => Math.abs(other.x - position.x) < nodeWidth + 24 && Math.abs(other.y - position.y) < 140)) position.x += 284;
    if (!occupied.has(row)) occupied.set(row, []);
    occupied.get(row).push(position);
  };
  for (const id of nodes.keys()) if (previous.has(id)) place(id);
  for (const id of nodes.keys()) if (!previous.has(id)) place(id);
  return positions;
}

export function layoutFlow(graph, previous = new Map(), { compact = false, columns = 4 } = {}) {
  if (compact) return layeredFlow(graph, previous);
  const positions = new Map();
  const cells = new Map();
  const byId = new Map(graph.nodes.map(node => [node.id, node]));
  const cellKeys = function* (node, position) {
    for (let column = Math.floor(position.x / 260); column <= Math.floor((position.x + nodeWidth + 20) / 260); column++) {
      for (let row = Math.floor(position.y / 150); row <= Math.floor((position.y + nodeHeight(node) + 20) / 150); row++) yield `${column}:${row}`;
    }
  };
  const place = (node, desired) => {
    const position = { ...desired };
    for (;;) {
      const nearby = new Set([...cellKeys(node, position)].flatMap(key => cells.get(key) || []));
      const conflicts = [...nearby].filter(other => position.x < other.x + nodeWidth + 20 && position.x + nodeWidth + 20 > other.x && position.y < other.y + other.height + 20 && position.y + nodeHeight(node) + 20 > other.y);
      if (!conflicts.length) break;
      position.y = Math.max(...conflicts.map(other => other.y + other.height + 20));
    }
    positions.set(node.id, position);
    const rectangle = { ...position, height: nodeHeight(node) };
    for (const key of cellKeys(node, position)) {
      if (!cells.has(key)) cells.set(key, []);
      cells.get(key).push(rectangle);
    }
  };
  if (!compact) for (const node of graph.nodes) if (node.position) place(node, node.position);
  for (const node of graph.nodes) if (!positions.has(node.id) && previous.has(node.id)) place(node, previous.get(node.id));
  const pending = new Set(graph.nodes.filter(node => !positions.has(node.id)).map(node => node.id));
  const incoming = new Map([...pending].map(id => [id, 0]));
  const outgoing = new Map();
  for (const edge of graph.edges) {
    if (["feedback", "contains", "dependency"].includes(edge.kind) || !pending.has(edge.from) || !pending.has(edge.to)) continue;
    incoming.set(edge.to, incoming.get(edge.to) + 1);
    if (!outgoing.has(edge.from)) outgoing.set(edge.from, []);
    outgoing.get(edge.from).push(edge.to);
  }
  const ready = [...pending].filter(id => incoming.get(id) === 0);
  let cursor = 0;
  let slot = positions.size;
  while (pending.size) {
    const id = cursor < ready.length ? ready[cursor++] : pending.values().next().value;
    if (!pending.delete(id)) continue;
    const node = byId.get(id);
    const parent = positions.get(node.parent);
    const row = Math.floor(slot / columns);
    const column = row % 2 ? columns - 1 - slot % columns : slot % columns;
    place(node, parent && !compact ? { x: parent.x, y: parent.y + nodeHeight(byId.get(node.parent)) + 32 } : { x: 48 + column * 280, y: 48 + row * 176 });
    slot++;
    for (const child of outgoing.get(id) || []) {
      incoming.set(child, incoming.get(child) - 1);
      if (incoming.get(child) === 0) ready.push(child);
    }
  }
  return positions;
}

export class FlowView {
  constructor(root, report) {
    this.root = root;
    this.report = report;
    this.router = new EdgeRouter();
    this.positions = new Map();
    this.explicit = new Map();
    this.collapsed = new Set();
    this.mode = "main";
    this.status = "all";
    this.scope = "";
    this.reviewDrafts = new Map();
    this.zoom = 1;
    this.marker = `flow-arrow-${++sequence}`;
    root.classList.add("flow-panel");
    root.innerHTML = `<header class="flow-header"><div>${icon("graph")}<div><h2>Implementation</h2><p data-flow-summary></p><div class="flow-now" data-flow-now hidden></div></div></div><button type="button" data-flow-collapse aria-expanded="true">Hide graph</button></header><div class="flow-content">
      <div class="flow-filters"><div class="flow-segment" role="group" aria-label="Graph activity"><button type="button" data-flow-view="main" aria-pressed="true">Main flow</button><button type="button" data-flow-view="all" aria-pressed="false">All activity</button></div><button type="button" data-flow-groups aria-expanded="false">${icon("layers")}Groups <span data-flow-group-count>0</span></button><select data-flow-status aria-label="Filter node status"><option value="all">Any status</option><option value="running">Running now</option><option value="attention">Active / needs attention</option><option value="completed">Completed</option><option value="planned">Planned</option><option value="skipped">Skipped / obsolete</option></select><select data-flow-layout aria-label="Graph layout"><option value="authored">Authored positions</option><option value="compact">Compact layout</option></select></div>
      <nav class="flow-groups" aria-label="Workflow groups" hidden></nav>
      <div class="flow-toolbar"><div class="flow-search">${searchIcon}<input type="search" placeholder="Search all nodes…" aria-label="Find graph node"><div class="flow-search-results" hidden></div></div><button type="button" data-flow-active>Focus active</button><label><input type="checkbox" data-flow-follow> Follow activity</label><span class="flow-zoom"><button type="button" data-flow-overview title="Return to a readable overview">Overview</button><button type="button" data-flow-out aria-label="Zoom out workflow graph">−</button><output>100%</output><button type="button" data-flow-in aria-label="Zoom in workflow graph">＋</button><button type="button" data-flow-fit title="Fit all filtered nodes" aria-label="Fit workflow graph">${icon("fit")}</button></span></div>
      <div class="flow-body"><div class="flow-scroll" tabindex="0" role="region" aria-label="Workflow graph canvas"><div class="flow-space"><div class="flow-world"><svg class="flow-edges" aria-hidden="true"></svg><div class="flow-nodes"></div></div></div><div class="flow-empty"><strong>No implementation graph yet</strong><p>Ask the design team to create flow.json. Executed steps and results also appear here automatically.</p></div></div><aside class="flow-inspector" hidden></aside></div><footer class="flow-footer"><span data-flow-mode></span><span data-flow-visible></span><span class="flow-gesture-hint">Scroll to pan · Ctrl/⌘ + scroll to zoom</span></footer><p class="flow-warning" hidden></p></div>`;
    this.scroll = root.querySelector(".flow-scroll");
    const toolbar = root.querySelector(".flow-toolbar");
    const filters = root.querySelector(".flow-filters");
    const focusActive = toolbar.querySelector("[data-flow-active]");
    focusActive.innerHTML = icon("clock");
    focusActive.title = "Focus active node";
    focusActive.setAttribute("aria-label", "Focus active node");
    toolbar.prepend(root.querySelector(".flow-segment"));
    toolbar.querySelector(".flow-search").after(root.querySelector("[data-flow-groups]"));
    filters.append(toolbar.querySelector("label"));
    filters.hidden = true;
    const controls = document.createElement("span");
    controls.className = "flow-canvas-actions";
    controls.innerHTML = `<button type="button" data-flow-options aria-expanded="false" title="Graph options">Options</button><button type="button" data-flow-legend aria-expanded="false" title="Node types and connection styles">Legend</button><button type="button" data-flow-expand aria-pressed="false" aria-label="Expand canvas" title="Expand canvas">${icon("fit")}</button>`;
    toolbar.append(controls);
    root.querySelector("[data-flow-options]").onclick = event => { filters.hidden = !filters.hidden; event.currentTarget.setAttribute("aria-expanded", String(!filters.hidden)); };
    root.querySelector("[data-flow-expand]").onclick = () => this.expandCanvas(!this.expanded);
    root.querySelector("[data-flow-expand]").innerHTML = icon("expand");
    root.querySelector("[data-flow-layout] option[value=compact]").textContent = "Top to bottom";
    this.legend = document.createElement("aside");
    this.legend.className = "flow-legend";
    this.legend.hidden = true;
    this.legend.setAttribute("aria-label", "Graph legend");
    this.legend.innerHTML = `<header><strong>Reading the graph</strong><button type="button" data-flow-legend-close aria-label="Close graph legend">×</button></header><div class="flow-legend-nodes">${Object.entries(symbols).map(([kind, symbol]) => `<span data-kind="${kind}">${icon(symbol)}${kind}</span>`).join("")}</div><div class="flow-legend-edges">${[["sequence", "Sequence"], ["data", "Data"], ["branch", "Branch"], ["dependency", "Dependency"], ["feedback", "Loop / retry"]].map(([kind, label]) => `<span><i data-kind="${kind}"></i>${label}</span>`).join("")}</div><p><i class="flow-legend-pulse"></i>A soft pulse means the node is running.</p>`;
    root.querySelector(".flow-body").append(this.legend);
    const toggleLegend = () => { this.legend.hidden = !this.legend.hidden; root.querySelector("[data-flow-legend]").setAttribute("aria-expanded", String(!this.legend.hidden)); };
    root.querySelector("[data-flow-legend]").onclick = toggleLegend;
    this.legend.querySelector("[data-flow-legend-close]").onclick = toggleLegend;
    root.addEventListener("input", event => {
      if (event.target.matches("[data-control-range]")) {
        const output = event.target.closest("label")?.querySelector("output");
        if (output) output.textContent = event.target.value;
        return;
      }
      if (!event.target.matches("[data-review-note]")) return;
      this.reviewDrafts.set(`${this.key}:${event.target.dataset.reviewNote}`, event.target.value);
      while (this.reviewDrafts.size > 100) this.reviewDrafts.delete(this.reviewDrafts.keys().next().value);
    });
    root.addEventListener("submit", event => {
      const form = event.target.closest("[data-flow-controls]");
      if (!form) return;
      event.preventDefault();
      if (!this.run) { this.controlStatus("Start an instance before changing controls.", true); return; }
      const node = this.graph?.nodes.find(item => item.id === this.selected);
      if (!node?.controls?.length) return;
      const values = {};
      for (const control of node.controls) {
        const field = form.elements.namedItem(control.key);
        if (!field) continue;
        values[control.key] = control.type === "checkbox" ? field.checked : control.type === "number" || control.type === "range" ? Number(field.value) : field.value;
      }
      this.root.dispatchEvent(new CustomEvent("flow-action", { bubbles: true, detail: { action: "controls", node: node.id, values } }));
    });
    this.world = root.querySelector(".flow-world");
    this.space = root.querySelector(".flow-space");
    this.minimap = document.createElement("div");
    this.minimap.className = "flow-minimap";
    this.minimap.tabIndex = 0;
    this.minimap.setAttribute("role", "button");
    this.minimap.setAttribute("aria-label", "Workflow map. Click to navigate, or use arrow keys to pan.");
    this.minimap.innerHTML = '<span>MAP</span><svg aria-hidden="true"></svg>';
    root.querySelector(".flow-body").append(this.minimap);
    this.minimap.onclick = event => {
      const svg = this.minimap.querySelector("svg");
      const matrix = svg.getScreenCTM();
      if (!matrix) return;
      const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
      this.scroll.scrollLeft = point.x * this.zoom + (this.offsetX || 0) - this.scroll.clientWidth / 2;
      this.scroll.scrollTop = point.y * this.zoom - this.scroll.clientHeight / 2;
      this.schedule();
    };
    this.minimap.onkeydown = event => {
      const direction = { ArrowUp: [0, -.7], ArrowDown: [0, .7], ArrowLeft: [-.7, 0], ArrowRight: [.7, 0] }[event.key];
      if (!direction) return;
      event.preventDefault();
      this.scroll.scrollBy(direction[0] * this.scroll.clientWidth, direction[1] * this.scroll.clientHeight);
    };
    root.querySelector("[data-flow-collapse]").onclick = event => {
      const content = root.querySelector(".flow-content");
      content.hidden = !content.hidden;
      event.currentTarget.textContent = content.hidden ? "Show graph" : "Hide graph";
      event.currentTarget.setAttribute("aria-expanded", String(!content.hidden));
      this.schedule();
    };
    root.querySelector("[data-flow-fit]").onclick = () => this.fit();
    root.querySelector("[data-flow-overview]").onclick = () => this.overview();
    root.querySelector("[data-flow-in]").onclick = () => this.setZoom(this.zoom + .15);
    root.querySelector("[data-flow-out]").onclick = () => this.setZoom(this.zoom - .15);
    root.querySelector("[data-flow-active]").onclick = () => {
      const node = this.graph?.nodes.find(item => ["running", "waiting_review"].includes(item.status)) || this.graph?.nodes.find(item => attentionStates.has(item.status));
      if (node) this.select(node.id, true);
    };
    root.querySelector("[data-flow-status]").onchange = event => { this.status = event.target.value; this.refreshFilter(); };
    root.querySelector("[data-flow-layout]").onchange = event => {
      this.compact = event.target.value === "compact";
      this.positions.clear(); this.layout(); this.overview();
    };
    root.querySelector("[data-flow-groups]").onclick = event => {
      const groups = root.querySelector(".flow-groups");
      groups.hidden = !groups.hidden;
      event.currentTarget.setAttribute("aria-expanded", String(!groups.hidden));
    };
    root.querySelector(".flow-search input").oninput = () => { this.searchLimit = 50; this.search(); };
    root.querySelector(".flow-search input").onkeydown = event => {
      if (event.key === "Escape") root.querySelector(".flow-search-results").hidden = true;
      if (event.key === "Enter") root.querySelector(".flow-search-results [data-flow-jump]")?.click();
    };
    root.addEventListener("click", event => {
      if (this.expanded && event.target.closest("[data-worker]")) this.expandCanvas(false);
      const view = event.target.closest("[data-flow-view]");
      if (view) { this.mode = view.dataset.flowView; this.refreshFilter(); }
      const scope = event.target.closest("[data-flow-scope]");
      if (scope) { this.scope = scope.dataset.flowScope; this.refreshFilter(); }
      if (event.target.closest("[data-flow-expand-all]")) { this.collapsed.clear(); this.refreshFilter(); }
      if (event.target.closest("[data-flow-collapse-all]")) {
        for (const node of this.graph.nodes) if (this.graph.nodes.some(child => child.parent === node.id)) this.collapsed.add(node.id);
        this.refreshFilter();
      }
      const node = event.target.closest("[data-flow-node], [data-flow-jump]");
      if (node) this.select(node.dataset.flowNode || node.dataset.flowJump, Boolean(node.dataset.flowJump));
      if (event.target.closest("[data-flow-more-search]")) { this.searchLimit += 50; this.search(); }
      if (event.target.closest("[data-flow-close]")) { this.selected = null; this.revealed = null; this.details(); this.layout(); this.schedule(); }
      if (event.target.closest("[data-flow-group]")) {
        if (this.collapsed.has(this.selected)) this.collapsed.delete(this.selected); else this.collapsed.add(this.selected);
        this.details(); this.layout(); this.schedule();
      }
      if (event.target.closest("[data-flow-copy]")) navigator.clipboard.writeText(printable(this.result())).catch(report);
      if (event.target.closest("[data-flow-download]")) {
        const url = URL.createObjectURL(new Blob([printable(this.result())], { type: "application/json" }));
        const link = document.createElement("a"); link.href = url; link.download = "node-result.json"; link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      const action = event.target.closest("[data-flow-replay], [data-flow-message], [data-flow-files]");
      if (action) {
        const kind = action.dataset.flowReplay ? "replay" : action.dataset.flowMessage ? "message" : "files";
        this.root.dispatchEvent(new CustomEvent("flow-action", { bubbles: true, detail: { action: kind, node: this.selected } }));
      }
    });
    this.scroll.addEventListener("scroll", () => this.schedule(), { passive: true });
    this.scroll.addEventListener("wheel", event => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      this.setZoom(this.zoom * Math.exp(-event.deltaY * .003), event);
    }, { passive: false });
    this.scroll.addEventListener("pointerdown", event => this.pan(event));
    this.scroll.addEventListener("keydown", event => {
      if (event.target !== this.scroll) return;
      if (["+", "=", "-", "0", "Home"].includes(event.key)) {
        event.preventDefault();
        if (["0", "Home"].includes(event.key)) this.overview();
        else this.setZoom(this.zoom + (event.key === "-" ? -.15 : .15));
      }
    });
    this.observer = new ResizeObserver(() => this.schedule());
    this.observer.observe(this.scroll);
    const escapeCanvas = event => {
      if (!this.expanded) return;
      if (event.key === "Escape") { event.preventDefault(); this.expandCanvas(false); }
      if (event.key === "Tab") {
        const controls = [...this.root.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]')].filter(element => element.getClientRects().length);
        const target = event.shiftKey && document.activeElement === controls[0] ? controls.at(-1) : !event.shiftKey && document.activeElement === controls.at(-1) ? controls[0] : null;
        if (target) { event.preventDefault(); target.focus(); }
      }
    };
    document.addEventListener("keydown", escapeCanvas);
    window.addEventListener("pagehide", () => { this.observer.disconnect(); cancelAnimationFrame(this.frame); document.removeEventListener("keydown", escapeCanvas); });
  }

  expandCanvas(expanded) {
    if (expanded) {
      this.expandReturnFocus = document.activeElement;
      this.expandPlaceholder = document.createComment("Expanded workflow canvas");
      this.root.before(this.expandPlaceholder);
      document.body.append(this.root);
    } else if (this.expandPlaceholder?.isConnected) {
      this.expandPlaceholder.replaceWith(this.root);
      this.expandPlaceholder = null;
    }
    this.expanded = expanded;
    this.root.classList.toggle("flow-expanded", expanded);
    const button = this.root.querySelector("[data-flow-expand]");
    button.setAttribute("aria-pressed", String(expanded));
    button.setAttribute("aria-label", expanded ? "Exit expanded canvas" : "Expand canvas");
    button.title = expanded ? "Exit expanded canvas (Esc)" : "Expand canvas";
    button.innerHTML = icon(expanded ? "close" : "expand");
    if (expanded) button.focus({ preventScroll: true });
    if (!expanded && this.expandReturnFocus?.isConnected) this.expandReturnFocus.focus({ preventScroll: true });
    this.schedule();
  }

  set(graph = { nodes: [], edges: [] }, { key, run = null, preview = false } = {}) {
    if (!run) graph = { ...graph, nodes: graph.nodes.map(node => ({ ...node, status: "planned", origin: "declared" })) };
    const changed = this.key !== key;
    if (changed) {
      this.key = key; this.positions.clear(); this.explicit.clear(); this.collapsed.clear(); this.selected = null; this.revealed = null; this.zoom = 1; this.needsOverview = true;
      this.mode = "main"; this.status = "all"; this.scope = ""; this.compact = true;
      this.root.querySelector("[data-flow-status]").value = "all";
      this.root.querySelector("[data-flow-layout]").value = this.compact ? "compact" : "authored";
      this.root.querySelector(".flow-inspector").dataset.node = "";
      this.scroll.scrollLeft = this.scroll.scrollTop = 0;
      this.root.querySelector(".flow-search input").value = "";
      this.root.querySelector(".flow-search-results").hidden = true;
    }
    this.run = run;
    this.graph = graph;
    this.titleCounts = new Map();
    for (const node of graph.nodes) this.titleCounts.set(node.title, (this.titleCounts.get(node.title) || 0) + 1);
    this.mainIds = mainFlowIds(graph);
    this.preview = preview;
    const runningNodes = graph.nodes.filter(node => node.status === "running");
    const running = runningNodes.length;
    const completed = graph.nodes.filter(node => node.status === "completed").length;
    this.root.querySelector("[data-flow-summary]").textContent = `${graph.nodes.length} nodes · ${graph.edges.length} connections${run ? ` · ${completed} completed${running ? ` · ${running} running` : ""}` : " · design declaration"}`;
    const waiting = graph.nodes.filter(node => node.status === "waiting_review");
    const failed = graph.nodes.filter(node => ["failed", "interrupted", "rejected"].includes(node.status));
    const live = runningNodes.length ? { label: "Running now", nodes: runningNodes, state: "running" }
      : waiting.length ? { label: "Waiting for review", nodes: waiting, state: "waiting_review" }
        : failed.length ? { label: "Needs attention", nodes: failed, state: "failed" }
          : null;
    const now = this.root.querySelector("[data-flow-now]");
    if (run && live) {
      const shown = live.nodes.slice(0, 3);
      now.dataset.state = live.state;
      now.innerHTML = `<span class="flow-now-label"><i></i>${live.label}</span>${shown.map(node => `<button type="button" data-flow-jump="${escape(node.id)}" title="Focus ${escape(node.title)}">${escape(node.title)}</button>`).join("")}${live.nodes.length > shown.length ? `<span class="flow-now-more">+${live.nodes.length - shown.length}</span>` : ""}`;
      now.hidden = false;
    } else {
      now.hidden = true;
      now.innerHTML = "";
    }
    const active = this.root.querySelector("[data-flow-active]");
    active.disabled = !graph.nodes.some(node => attentionStates.has(node.status));
    this.updateControls();
    this.root.querySelector("[data-flow-mode]").textContent = preview ? "Design preview · no code executes" : graph.legacy ? "Observed saved activity · no declared graph in this older run" : run ? "Live execution · saved with this run" : "Implementation declaration · ready to run";
    const warning = this.root.querySelector(".flow-warning");
    warning.textContent = graph.warning || (graph.omittedUpdates ? `${graph.omittedUpdates} graph updates omitted at the graph limit. Complete execution records remain available.` : "");
    warning.hidden = !warning.textContent;
    const signature = JSON.stringify(graph);
    if (changed || signature !== this.signature) {
      this.signature = signature;
      this.layout();
      this.details();
      this.search();
      this.schedule();
      if (!changed && this.root.querySelector("[data-flow-follow]").checked) {
        const active = graph.nodes.find(node => ["running", "waiting_review"].includes(node.status));
        if (active) this.select(active.id, true);
      }
    }
  }

  layout() {
    this.root.dataset.layout = this.compact ? "vertical" : "horizontal";
    this.byId = new Map(this.graph.nodes.map(node => [node.id, node]));
    const nodes = this.graph.nodes.filter(node => !this.hiddenNode(node));
    this.connections = flowConnections({ nodes, edges: this.graph.edges }, this.mode === "main");
    this.positions = layoutFlow({ nodes, edges: this.connections }, this.positions, { compact: this.compact });
    this.width = Math.max(640, ...nodes.map(node => this.positions.get(node.id).x + nodeWidth + 64));
    this.height = Math.max(440, ...nodes.map(node => this.positions.get(node.id).y + nodeHeight(node) + 64));
    this.size();
  }

  hiddenNode(node) {
    const byId = this.byId || new Map(this.graph.nodes.map(item => [item.id, item]));
    const ancestors = new Set();
    for (let parent = node.parent; parent && !ancestors.has(parent); parent = byId.get(parent)?.parent) ancestors.add(parent);
    if (node.id === this.revealed) return false;
    if (this.scope && node.id !== this.scope && !ancestors.has(this.scope)) return true;
    if (this.mode === "main" && !this.mainIds.has(node.id)) return true;
    if (this.status === "running" ? node.status !== "running" : this.status === "attention" ? !attentionStates.has(node.status) : this.status === "skipped" ? !["skipped", "obsolete", "cancelled"].includes(node.status) : this.status !== "all" && (node.status || "planned") !== this.status) return true;
    for (const parent of ancestors) if (this.collapsed.has(parent)) return true;
    return false;
  }

  updateControls() {
    for (const button of this.root.querySelectorAll("[data-flow-view]")) button.setAttribute("aria-pressed", String(button.dataset.flowView === this.mode));
    const groups = this.graph.nodes.filter(node => this.graph.nodes.some(child => child.parent === node.id));
    this.root.querySelector("[data-flow-group-count]").textContent = groups.length;
    this.root.querySelector("[data-flow-groups]").disabled = !groups.length;
    const navigation = this.root.querySelector(".flow-groups");
    if (!groups.length) {
      navigation.hidden = true;
      this.root.querySelector("[data-flow-groups]").setAttribute("aria-expanded", "false");
    }
    const markup = `<button type="button" data-flow-scope="" aria-pressed="${!this.scope}">All groups</button>${groups.map(node => `<button type="button" data-flow-scope="${escape(node.id)}" aria-pressed="${this.scope === node.id}">${escape(node.title)} <small>${this.graph.nodes.filter(child => child.parent === node.id).length}</small></button>`).join("")}<span class="flow-group-actions"><button type="button" data-flow-expand-all>Expand all</button><button type="button" data-flow-collapse-all>Collapse all</button></span>`;
    if (navigation.dataset.content !== markup) { navigation.innerHTML = markup; navigation.dataset.content = markup; }
  }

  refreshFilter() {
    if (!this.graph) return;
    this.revealed = null;
    this.updateControls(); this.layout(); this.details(); this.overview();
  }

  schedule() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => { this.frame = 0; this.draw(); });
  }

  draw() {
    if (!this.graph || !this.scroll.clientWidth || !this.scroll.clientHeight) return;
    this.size();
    if (this.needsOverview && this.graph.nodes.length) { this.needsOverview = false; this.overview(); }
    this.byId = new Map(this.graph.nodes.map(node => [node.id, node]));
    const viewport = { left: (this.scroll.scrollLeft - (this.offsetX || 0)) / this.zoom - 240, top: this.scroll.scrollTop / this.zoom - 180, right: (this.scroll.scrollLeft + this.scroll.clientWidth - (this.offsetX || 0)) / this.zoom + 240, bottom: (this.scroll.scrollTop + this.scroll.clientHeight) / this.zoom + 180 };
    const intersects = (left, top, right, bottom) => right >= viewport.left && left <= viewport.right && bottom >= viewport.top && top <= viewport.bottom;
    const all = this.graph.nodes.filter(node => !this.hiddenNode(node));
    const visible = all.filter(node => { const position = this.positions.get(node.id); return position && intersects(position.x, position.y, position.x + nodeWidth, position.y + nodeHeight(node)); }).slice(0, 400);
    const root = this.root.querySelector(".flow-nodes");
    const existing = new Map([...root.children].map(element => [element.dataset.flowNode, element]));
    for (const node of visible) {
      let element = existing.get(node.id);
      if (!element) { element = document.createElement("button"); element.type = "button"; element.className = "flow-node"; element.dataset.flowNode = node.id; root.append(element); }
      existing.delete(node.id);
      const position = this.positions.get(node.id);
      element.style.left = `${position.x}px`; element.style.top = `${position.y}px`;
      element.dataset.kind = node.kind || "task"; element.dataset.state = node.status || "planned";
      const parent = this.byId.get(node.parent);
      const context = parent?.kind === "group" ? parent.title : (this.titleCounts?.get(node.title) || 0) > 1 ? node.id : "";
      element.title = `${context ? `${context} / ` : ""}${node.title} · ${stateLabel(node.status)}`;
      element.setAttribute("aria-label", `${context ? `${context}, ` : ""}${node.title}, ${node.kind || "task"}, ${stateLabel(node.status)}`);
      element.classList.toggle("selected", node.id === this.selected);
      element.setAttribute("aria-pressed", String(node.id === this.selected));
      const children = this.graph.nodes.filter(child => child.parent === node.id).length;
      const content = `<svg class="flow-node-shape" viewBox="0 0 216 ${nodeHeight(node)}" preserveAspectRatio="none" aria-hidden="true"><path d="${nodeShapes[node.kind] || nodeShapes.task}"/></svg><span class="flow-node-top"><span class="flow-node-icon">${icon(symbols[node.kind] || "layers")}</span><span class="flow-node-kind">${escape(node.kind || "task")}${node.origin === "observed" ? '<small>Observed</small>' : ""}</span><i class="flow-node-indicator"></i></span><strong>${escape(node.title)}</strong><span class="flow-node-state">${escape(stateLabel(node.status))}${node.reused ? " · reused" : ""}${context ? `<span class="flow-node-context" title="${escape(context)}">${escape(context)}</span>` : ""}${children ? `<span class="flow-node-count">${children} ${this.collapsed.has(node.id) ? "hidden" : "items"}</span>` : ""}</span>`;
      if (element.dataset.content !== content) { element.innerHTML = content; element.dataset.content = content; }
    }
    for (const element of existing.values()) element.remove();
    const visibleIds = new Set(all.map(node => node.id));
    const edges = this.connections.filter(edge => {
      if (!visibleIds.has(edge.from) || !visibleIds.has(edge.to)) return false;
      const from = this.positions.get(edge.from); const to = this.positions.get(edge.to);
      return intersects(Math.min(from.x, to.x), Math.min(from.y, to.y), Math.max(from.x, to.x) + nodeWidth, Math.max(from.y, to.y) + 116);
    }).slice(0, 500);
    const blocks = all.map(node => ({ id: node.id, ...this.positions.get(node.id), width: nodeWidth, height: nodeHeight(node), portY: nodeHeight(node) / 2 }));
    const routes = this.router.route(blocks, edges, this.compact ? "vertical" : "horizontal");
    const svg = this.root.querySelector(".flow-edges");
    svg.setAttribute("width", this.width); svg.setAttribute("height", this.height);
    svg.innerHTML = `<defs>${edgeKinds.map(kind => `<marker id="${this.marker}-${kind}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path class="flow-arrow" data-kind="${kind}" d="M0 0L10 5L0 10"/></marker>`).join("")}</defs>${edges.map((edge, index) => {
      const route = routes[index];
      if (!route || route.blocked) return "";
      const selected = edge.from === this.selected || edge.to === this.selected;
      const label = route.label && (selected || ["branch", "feedback"].includes(edge.kind));
      const active = ["running", "waiting_review"].includes(this.byId.get(edge.to)?.status);
      return `<path class="flow-edge${selected ? " selected" : this.selected ? " subdued" : ""}" data-kind="${escape(edge.kind || "sequence")}" data-from="${escape(edge.from)}" data-to="${escape(edge.to)}" data-active="${active}" d="${route.path}" marker-end="url(#${this.marker}-${active ? "active" : edge.kind || "sequence"})"/>${label ? `<text class="graph-edge-label" x="${route.label.x}" y="${route.label.y}" text-anchor="middle">${escape(route.labelText)}</text>` : ""}`;
    }).join("")}`;
    const empty = this.root.querySelector(".flow-empty");
    empty.hidden = Boolean(all.length);
    empty.querySelector("strong").textContent = this.graph.nodes.length ? "No nodes match these filters" : "No implementation graph yet";
    empty.querySelector("p").textContent = this.graph.nodes.length ? "Try All activity, another status or search all nodes." : "Ask the design team to create flow.json. Executed steps and results also appear here automatically.";
    this.root.querySelector("[data-flow-visible]").textContent = `${all.length} of ${this.graph.nodes.length} nodes · ${this.mode === "main" ? "Main flow" : "All activity"}${this.revealed ? " · search selection revealed" : ""}${visible.length === 400 || edges.length === 500 ? " · search or zoom in for more" : ""}`;
    this.drawMinimap(all);
  }

  drawMinimap(nodes) {
    this.minimap.hidden = !nodes.length;
    const svg = this.minimap.querySelector("svg");
    const signature = nodes.map(node => `${node.id}:${this.positions.get(node.id).x},${this.positions.get(node.id).y}:${node.kind}:${node.status}`).join(";");
    if (this.mapSignature !== signature) {
      this.mapSignature = signature;
      svg.setAttribute("viewBox", `0 0 ${this.width} ${this.height}`);
      const shapes = new Map();
      for (const node of nodes) {
        const position = this.positions.get(node.id);
        const key = `${node.kind || "task"}:${node.status || "planned"}`;
        const shape = `M${position.x},${position.y}h${nodeWidth}v${nodeHeight(node)}h-${nodeWidth}Z`;
        shapes.set(key, (shapes.get(key) || "") + shape);
      }
      svg.innerHTML = [...shapes].map(([key, shape]) => {
        const [kind, status] = key.split(":");
        return `<path class="flow-map-nodes" data-kind="${escape(kind)}" data-state="${escape(status)}" d="${shape}"/>`;
      }).join("") + '<rect class="flow-map-viewport"/>';
    }
    const viewport = svg.querySelector("rect");
    if (!viewport) return;
    const left = Math.max(0, (this.scroll.scrollLeft - this.offsetX) / this.zoom);
    viewport.setAttribute("x", left);
    viewport.setAttribute("y", this.scroll.scrollTop / this.zoom);
    viewport.setAttribute("width", Math.max(0, Math.min(this.width - left, this.scroll.clientWidth / this.zoom)));
    viewport.setAttribute("height", Math.max(0, Math.min(this.height - this.scroll.scrollTop / this.zoom, this.scroll.clientHeight / this.zoom)));
  }

  size() {
    this.offsetX = Math.max(0, (this.scroll.clientWidth - this.width * this.zoom) / 2);
    this.world.style.left = `${this.offsetX}px`;
    this.world.style.width = `${this.width}px`; this.world.style.height = `${this.height}px`;
    this.world.style.transform = `scale(${this.zoom})`;
    this.space.style.width = `${Math.max(this.scroll.clientWidth, this.width * this.zoom)}px`; this.space.style.height = `${Math.max(this.scroll.clientHeight, this.height * this.zoom)}px`;
    this.root.querySelector(".flow-zoom output").textContent = `${Math.round(this.zoom * 100)}%`;
  }

  setZoom(value, event) {
    const previous = this.zoom;
    const previousOffset = this.offsetX || 0;
    this.zoom = Math.max(.15, Math.min(2, Math.round(value * 100) / 100));
    const bounds = this.scroll.getBoundingClientRect();
    const x = event ? event.clientX - bounds.left : bounds.width / 2;
    const y = event ? event.clientY - bounds.top : bounds.height / 2;
    this.size();
    this.scroll.scrollLeft = (this.scroll.scrollLeft + x - previousOffset) / previous * this.zoom + this.offsetX - x;
    this.scroll.scrollTop = (this.scroll.scrollTop + y) / previous * this.zoom - y;
    this.schedule();
  }

  fit() {
    if (!this.graph?.nodes.length || !this.scroll.clientWidth) return;
    const visible = this.graph.nodes.filter(node => !this.hiddenNode(node)).map(node => this.positions.get(node.id));
    if (!visible.length) return;
    const left = Math.min(...visible.map(position => position.x)); const top = Math.min(...visible.map(position => position.y));
    const right = Math.max(...visible.map(position => position.x + nodeWidth)); const bottom = Math.max(...visible.map(position => position.y + 116));
    this.setZoom(Math.min(1, (this.scroll.clientWidth - 60) / (right - left), (this.scroll.clientHeight - 60) / (bottom - top)));
    this.scroll.scrollLeft = Math.max(0, left * this.zoom + this.offsetX - 30); this.scroll.scrollTop = Math.max(0, top * this.zoom - 30);
  }

  overview() {
    if (!this.graph?.nodes.length || !this.scroll.clientWidth || !this.scroll.clientHeight) { this.needsOverview = true; return; }
    const nodes = this.graph.nodes.filter(node => !this.hiddenNode(node));
    if (!nodes.length) { this.setZoom(1); this.schedule(); return; }
    const positions = nodes.map(node => this.positions.get(node.id));
    const left = Math.min(...positions.map(position => position.x));
    const top = Math.min(...positions.map(position => position.y));
    const width = Math.max(...positions.map(position => position.x + nodeWidth)) - left;
    const height = Math.max(...nodes.map(node => this.positions.get(node.id).y + nodeHeight(node))) - top;
    this.setZoom(Math.max(.85, Math.min(1, (this.scroll.clientWidth - 64) / width, (this.scroll.clientHeight - 64) / height)));
    this.scroll.scrollLeft = Math.max(0, (left + width / 2) * this.zoom + this.offsetX - this.scroll.clientWidth / 2);
    this.scroll.scrollTop = Math.max(0, top * this.zoom - 32);
    this.needsOverview = false;
    this.schedule();
  }

  center(id) {
    const position = this.positions.get(id);
    if (!position) return;
    this.scroll.scrollLeft = Math.max(0, (position.x + nodeWidth / 2) * this.zoom + this.offsetX - this.scroll.clientWidth / 2);
    this.scroll.scrollTop = Math.max(0, (position.y + nodeHeight(this.byId.get(id)) / 2) * this.zoom - this.scroll.clientHeight / 2);
    this.schedule();
  }

  select(id, center = false) {
    if (!this.byId?.has(id)) return;
    this.selected = id;
    this.revealed = id;
    const nodes = new Map(this.graph.nodes.map(node => [node.id, node]));
    for (let parent = nodes.get(id)?.parent; parent; parent = nodes.get(parent)?.parent) this.collapsed.delete(parent);
    this.root.querySelector(".flow-search-results").hidden = true;
    this.details(); this.layout(); this.schedule();
    if (center) {
      if (this.zoom < .85) this.setZoom(1);
      this.center(id);
      requestAnimationFrame(() => { if (this.selected === id) this.center(id); });
    }
  }

  search() {
    const input = this.root.querySelector(".flow-search input");
    const root = this.root.querySelector(".flow-search-results");
    const query = input.value.trim().toLowerCase();
    if (!query || !this.graph) { root.hidden = true; return; }
    const matches = this.graph.nodes.filter(node => `${node.id} ${node.title} ${node.description || ""}`.toLowerCase().includes(query));
    const limit = this.searchLimit || 50;
    root.innerHTML = matches.slice(0, limit).map(node => `<button type="button" data-flow-jump="${escape(node.id)}"><strong>${escape(node.title)}</strong><span>${escape(node.kind)} · ${escape(stateLabel(node.status))}</span></button>`).join("") + (matches.length > limit ? `<button type="button" data-flow-more-search>Show more (${limit} of ${matches.length})</button>` : !matches.length ? '<p class="empty">No matching nodes</p>' : "");
    root.hidden = false;
  }

  result() {
    const node = this.graph.nodes.find(item => item.id === this.selected);
    if (node?.refs?.output) return this.run?.outputs?.[node.refs.output];
    if (node?.refs?.step) return this.run?.checkpoints?.[node.refs.step]?.value;
    return node?.data;
  }

  details() {
    const node = this.graph?.nodes.find(item => item.id === this.selected);
    const root = this.root.querySelector(".flow-inspector");
    root.hidden = !node;
    if (!node) return;
    if (root.dataset.node !== node.id) {
      root.dataset.node = node.id;
      root.innerHTML = '<header><span class="eyebrow" data-node-kind></span><button type="button" data-flow-close aria-label="Close node details">×</button></header><h3 data-node-title></h3><span class="state-pill" data-node-status></span><dl class="flow-node-meta" data-node-meta></dl><p data-node-description></p><p class="run-error" data-node-error hidden></p><p class="muted" data-node-evidence></p><section class="flow-node-controls" data-node-controls hidden><header><h3>Runtime controls</h3><small>Live</small></header><div data-node-controls-body></div><p class="flow-controls-status" data-flow-controls-status role="status"></p></section><div data-node-actions class="flow-node-actions"></div><div data-node-worker></div><div data-node-review></div><div data-node-children></div><div data-node-connections></div><section data-node-result><header><h3>Saved result</h3><div><button type="button" data-flow-copy title="Copy result">Copy</button><button type="button" data-flow-download title="Download full result">Download</button></div></header><pre></pre><small class="muted"></small></section>';
    }
    root.querySelector("[data-node-kind]").textContent = node.kind || "task";
    root.querySelector("[data-node-title]").textContent = node.title;
    const state = root.querySelector("[data-node-status]"); state.textContent = stateLabel(node.status); state.dataset.state = node.status;
    root.querySelector("[data-node-description]").textContent = node.description || "";
    const parent = this.byId.get(node.parent);
    const nextAt = node.kind === "schedule" && node.data?.nextAt ? new Date(node.data.nextAt) : null;
    const fires = Number(node.data?.fires || 0);
    const scheduleMeta = node.kind === "schedule"
      ? `<dt>Schedule</dt><dd>${escape(node.data?.everyMs ? `Every ${Math.round(node.data.everyMs / 1000)}s` : "One-shot")}${nextAt && !Number.isNaN(nextAt.getTime()) ? ` · next ${escape(nextAt.toLocaleString())}` : " · complete"}${fires ? ` · fired ${fires}×` : ""}</dd>`
      : "";
    const metadata = `<dt>Node</dt><dd>${escape(node.id)}</dd><dt>Source</dt><dd>${escape(node.origin || "declared")}</dd>${scheduleMeta}${parent ? `<dt>Group</dt><dd><button type="button" data-flow-jump="${escape(parent.id)}">${escape(parent.title)}</button></dd>` : ""}`;
    const metadataRoot = root.querySelector("[data-node-meta]");
    if (metadataRoot.innerHTML !== metadata) metadataRoot.innerHTML = metadata;
    const error = root.querySelector("[data-node-error]"); error.textContent = node.error || ""; error.hidden = !node.error;
    const actions = root.querySelector("[data-node-actions]");
    const canReplay = Boolean(node.refs?.step || node.refs?.worker);
    const canMessage = Boolean(node.refs?.worker);
    actions.innerHTML = this.run ? `${canReplay ? `<button type="button" data-flow-replay>${icon("refresh")}Replay node</button>` : ""}${canMessage ? `<button type="button" data-flow-message>${icon("chat")}Send input</button>` : ""}<button type="button" data-flow-files>${icon("folder")}Files</button>` : "";
    root.querySelector("[data-node-evidence]").textContent = node.origin === "declared" && node.status === "planned" ? "Declared in the implementation graph. No execution recorded yet." : `${node.reused ? "Reused saved checkpoint. " : ""}${node.startedAt ? `Started ${new Date(node.startedAt).toLocaleTimeString()}. ` : ""}${node.updates ? `${node.updates} published update(s).` : ""}`;
    this.renderNodeControls(root, node);
    const worker = this.run?.agents?.[node.refs?.worker];
    root.querySelector("[data-node-worker]").innerHTML = worker ? `<button type="button" data-worker="${escape(worker.threadId)}" data-worker-label="${escape(worker.key)}">${icon("chat")}Open worker conversation</button>${worker.maxToolCalls ? `<p class="muted">Tool budget: ${worker.toolCalls || 0} / ${worker.maxToolCalls}${worker.budgetExceeded ? " · interrupted at hard limit" : ""}</p>` : ""}${worker.cwd ? `<p class="worker-directory"><strong>Working directory</strong><br>${escape(worker.cwd)}</p>` : ""}<p class="muted">${escape(worker.prompt || "")}</p>` : "";
    const review = this.run?.reviews?.[node.refs?.review];
    renderReviews(root.querySelector("[data-node-review]"), review ? { reviews: { [node.refs.review]: review } } : null);
    for (const note of root.querySelectorAll("[data-review-note]")) {
      const draft = this.reviewDrafts.get(`${this.key}:${note.dataset.reviewNote}`);
      if (draft !== undefined && document.activeElement !== note) note.value = draft;
    }
    const children = this.graph.nodes.filter(item => item.parent === node.id);
    const childrenRoot = root.querySelector("[data-node-children]");
    const childrenHtml = children.length ? `<h3>${children.length} child nodes</h3><button type="button" data-flow-group>${this.collapsed.has(node.id) ? "Expand group" : "Collapse group"}</button>${children.slice(0, 50).map(child => `<button type="button" class="flow-child" data-flow-jump="${escape(child.id)}">${escape(child.title)}<small>${escape(stateLabel(child.status))}</small></button>`).join("")}${children.length > 50 ? '<p class="muted">Search the graph for additional children.</p>' : ""}` : "";
    if (childrenRoot.dataset.content !== childrenHtml) { childrenRoot.innerHTML = childrenHtml; childrenRoot.dataset.content = childrenHtml; }
    const connections = this.graph.edges.filter(edge => edge.kind !== "contains" && (edge.from === node.id || edge.to === node.id));
    const connectionsRoot = root.querySelector("[data-node-connections]");
    const connectionsHtml = connections.length ? `<h3>Connections <small>${connections.length}</small></h3>${connections.slice(0, 30).map(edge => {
      const incoming = edge.to === node.id;
      const related = this.byId.get(incoming ? edge.from : edge.to);
      return related ? `<button type="button" class="flow-child" data-flow-jump="${escape(related.id)}"><small>${incoming ? "From" : "To"} · ${escape(edge.label || edge.kind || "sequence")}</small>${escape(related.title)}</button>` : "";
    }).join("")}${connections.length > 30 ? '<p class="muted">Search all nodes for more connections.</p>' : ""}` : "";
    if (connectionsRoot.dataset.content !== connectionsHtml) { connectionsRoot.innerHTML = connectionsHtml; connectionsRoot.dataset.content = connectionsHtml; }
    const result = this.result();
    const section = root.querySelector("[data-node-result]"); section.hidden = result === undefined;
    section.querySelector("h3").textContent = this.run ? "Saved result" : "Node data";
    if (result !== undefined) {
      const text = printable(result);
      if (section.dataset.result !== text) { section.querySelector("pre").textContent = text.slice(0, 64000); section.dataset.result = text; }
      section.querySelector("small").textContent = text.length > 64000 ? "Showing the first 64,000 characters. Copy or download the full result." : this.run ? "Saved with this run" : "Design data · no code executed";
    }
  }

  renderNodeControls(root, node) {
    const section = root.querySelector("[data-node-controls]");
    const controls = node.controls || [];
    section.hidden = !controls.length;
    if (!controls.length) return;
    const canControl = Boolean(this.run && controlStates.has(this.run.status));
    const live = Boolean(this.run && liveStates.has(this.run.status));
    const current = this.run?.controls || {};
    const signature = JSON.stringify({ controls, current, canControl, live, preview: this.preview });
    const body = root.querySelector("[data-node-controls-body]");
    if (section.dataset.signature === signature) return;
    section.dataset.signature = signature;
    body.innerHTML = `<form class="flow-controls" data-flow-controls autocomplete="off">${controls.map(control => controlField(control, controlValue(control, current))).join("")}<footer><button class="primary" type="submit"${canControl ? "" : " disabled"}>${icon("sliders")}${live ? "Apply live" : "Queue for resume"}</button><span>${live ? "Sent to the running instance without restarting it." : canControl ? "Saved with this instance and applied when it resumes." : this.preview ? "Start a test run to change live values." : "This instance is no longer accepting controls."}</span></footer></form>`;
    this.controlStatus("");
  }

  controlStatus(message, error = false) {
    const status = this.root.querySelector("[data-flow-controls-status]");
    if (!status) return;
    status.textContent = message;
    status.dataset.state = error ? "error" : message ? "ok" : "";
  }

  pan(event) {
    if (event.pointerType === "touch" || ![0, 1].includes(event.button) || event.button === 0 && event.target.closest("button, text")) return;
    const pointer = event.pointerId;
    const buttons = event.button === 1 ? 4 : 1;
    this.scroll.classList.add("panning");
    const start = { x: event.clientX, y: event.clientY, left: this.scroll.scrollLeft, top: this.scroll.scrollTop };
    const move = next => { if (next.pointerId !== pointer) return; if (!(next.buttons & buttons)) return end(); this.scroll.scrollLeft = start.left - next.clientX + start.x; this.scroll.scrollTop = start.top - next.clientY + start.y; };
    const end = next => {
      if (next?.pointerId !== undefined && next.pointerId !== pointer) return;
      this.scroll.classList.remove("panning");
      window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", end); window.removeEventListener("pointercancel", end); window.removeEventListener("blur", end); this.scroll.removeEventListener("lostpointercapture", end);
      if (this.scroll.hasPointerCapture(pointer)) this.scroll.releasePointerCapture(pointer);
    };
    event.preventDefault(); this.scroll.setPointerCapture(pointer);
    window.addEventListener("pointermove", move); window.addEventListener("pointerup", end); window.addEventListener("pointercancel", end); window.addEventListener("blur", end); this.scroll.addEventListener("lostpointercapture", end);
  }
}
