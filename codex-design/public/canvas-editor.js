import { escape } from "./components.js";
import { icon } from "./icons.js";
import { EdgeRouter, measureBlocks } from "./edge-router.js";

const clipboardKind = "codex-design-blocks";

export function remainingGroups(groups = [], members) {
  return groups.map(group => ({ ...group, members: group.members.filter(id => members.has(id)) })).filter(group => group.members.length);
}

export class CanvasEditor {
  constructor({ root, context, persist, selectionChanged, report, add, fit, arrange, editEdge, editGroup, addNext, addBranches }) {
    Object.assign(this, { root, context, persist, selectionChanged, report, add, fit, arrange, editEdge, editGroup, addNext, addBranches });
    this.selected = new Set();
    this.primary = null;
    this.history = [];
    this.future = [];
    this.queue = Promise.resolve();
    this.previewRouter = new EdgeRouter();
    this.menu = document.querySelector("#canvas-menu");
    this.status = document.querySelector("#canvas-status");
    this.command = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl+";
    root.addEventListener("keydown", event => this.keydown(event));
    root.addEventListener("contextmenu", event => {
      event.preventDefault();
      const target = event.target.closest("[data-block], [data-edge], [data-group]") || event.target;
      const location = { target, clientX: event.clientX, clientY: event.clientY };
      this.run(() => this.openMenu(location));
    });
    root.addEventListener("pointermove", event => {
      if (!this.connection) return;
      this.connection.point = this.point(event);
      if (!this.previewFrame) this.previewFrame = requestAnimationFrame(() => { this.previewFrame = 0; this.renderConnection(); });
    });
    this.menu.addEventListener("keydown", event => this.menuKeydown(event));
    this.menu.addEventListener("click", event => {
      const button = event.target.closest("[data-canvas-action]");
      if (!button || button.disabled) return;
      const action = this.menuActions[Number(button.dataset.canvasAction)];
      this.closeMenu(true);
      this.run(action);
    });
    document.addEventListener("pointerdown", event => {
      if (!this.menu.contains(event.target)) this.closeMenu();
    }, true);
    document.addEventListener("keydown", event => {
      if (event.key === "Escape") { this.closeMenu(true); this.cancelConnection(); }
    });
    window.addEventListener("blur", () => { this.closeMenu(); this.cancelConnection(); });
    root.addEventListener("scroll", () => {
      if (!this.menu.hidden && (root.scrollLeft !== this.menuScroll?.left || root.scrollTop !== this.menuScroll?.top)) this.closeMenu();
    }, { passive: true });
    root.addEventListener("wheel", () => this.closeMenu(), { passive: true });
    document.querySelector("#canvas-undo").onclick = () => this.run(() => this.undo());
    document.querySelector("#canvas-redo").onclick = () => this.run(() => this.undo(true));
    document.querySelector("#canvas-shortcuts").onclick = () => document.querySelector("#canvas-shortcuts-dialog").showModal();
  }

  run(work) {
    const workflowId = this.context().workflowId;
    this.queue = this.queue.then(async () => {
      await this.idle;
      if (workflowId !== this.context().workflowId) return;
      try { await work(); } catch (error) { this.report(error); }
    }).catch(this.report);
    return this.queue;
  }

  sync() {
    const { workflowId, graph } = this.context();
    const signature = JSON.stringify(graph);
    if (workflowId !== this.workflowId) {
      this.workflowId = workflowId;
      this.selected.clear();
      this.primary = null;
      this.history = [];
      this.future = [];
      this.closeMenu();
      this.cancelConnection();
    } else if (!this.pending && this.signature !== undefined && this.signature !== signature) {
      this.history = [];
      this.future = [];
      this.closeMenu();
      this.announce("Canvas updated externally · undo history cleared");
    }
    this.signature = signature;
    const ids = new Set(graph.nodes.map(node => node.id));
    this.selected = new Set([...this.selected].filter(id => ids.has(id)));
    if (!this.selected.has(this.primary)) this.primary = [...this.selected].at(-1) || null;
    if (this.connection && !ids.has(this.connection.from)) this.cancelConnection();
    document.querySelector("#canvas-undo").disabled = !this.history.length;
    document.querySelector("#canvas-redo").disabled = !this.future.length;
    this.root.dataset.connecting = String(Boolean(this.connection));
    this.root.setAttribute("aria-label", `Requirement canvas, ${graph.nodes.length} blocks, ${this.selected.size} selected`);
  }

  ensureEditable() {
    const { dirty, saving, dragging } = this.context();
    if (dirty) throw new Error("Save or discard the block draft before changing the canvas.");
    if (saving || dragging || this.pending) throw new Error("Wait for the current canvas change to finish.");
  }

  select(ids, primary = ids.at(-1) || null) {
    if (this.context().dirty && this.primary !== primary) throw new Error("Save or discard the block draft before selecting another block.");
    this.selected = new Set(ids);
    this.primary = primary;
    this.selectionChanged(primary);
    if (!this.connection) this.announce(this.selected.size ? `${this.selected.size} block${this.selected.size === 1 ? "" : "s"} selected · Shift+click to select more` : "Drag to pan · scroll to zoom");
  }

  activate(event, id) {
    this.root.focus({ preventScroll: true });
    if (this.connection) { this.run(() => this.connectTo(id)); return false; }
    if (event.shiftKey || event.ctrlKey || event.metaKey) {
      const ids = new Set(this.selected);
      if (ids.has(id)) ids.delete(id); else ids.add(id);
      this.select([...ids]);
      return false;
    }
    if (!this.selected.has(id)) this.select([id]);
    else this.select([...this.selected], id);
    return true;
  }

  point(event) {
    const bounds = this.root.getBoundingClientRect();
    const { zoom } = this.context();
    return { x: Math.max(0, (event.clientX - bounds.left + this.root.scrollLeft) / zoom), y: Math.max(0, (event.clientY - bounds.top + this.root.scrollTop) / zoom) };
  }

  nodePosition(node, index) {
    return node.position || { x: 60 + index % 3 * 290, y: 70 + Math.floor(index / 3) * 190 };
  }

  async commit(graph, revision = this.context().revision, record = true) {
    if (this.pending) throw new Error("Wait for the current canvas change to finish.");
    const { graph: before, workflowId } = this.context();
    if (JSON.stringify(graph) === JSON.stringify(before)) return;
    const entry = { before: structuredClone(before), after: structuredClone(graph), selection: [...this.selected] };
    this.pending = true;
    let finished;
    this.idle = new Promise(resolve => { finished = resolve; });
    try {
      await this.persist(graph, revision);
      if (workflowId !== this.context().workflowId) return;
      if (record) { this.history.push(entry); this.history = this.history.slice(-30); this.future = []; }
    } catch (error) {
      if (workflowId === this.context().workflowId) this.selectionChanged(this.primary);
      throw error;
    } finally {
      this.pending = false;
      this.sync();
      finished();
    }
  }

  async undo(redo = false) {
    this.ensureEditable();
    const source = redo ? this.future : this.history;
    const target = redo ? this.history : this.future;
    const entry = source.at(-1);
    if (!entry) return;
    await this.commit(structuredClone(redo ? entry.after : entry.before), this.context().revision, false);
    source.pop();
    target.push(entry);
    const ids = new Set(this.context().graph.nodes.map(node => node.id));
    this.select(entry.selection.filter(id => ids.has(id)));
    this.sync();
    this.announce(redo ? "Canvas change redone" : "Canvas change undone");
  }

  async copy(cut = false) {
    if (!this.selected.size) return;
    this.ensureEditable();
    const { graph, workflowId, revision } = this.context();
    const nodes = graph.nodes.flatMap((node, index) => this.selected.has(node.id) ? [{ ...structuredClone(node), position: { ...this.nodePosition(node, index) } }] : []);
    const edges = graph.edges.filter(edge => this.selected.has(edge.from) && this.selected.has(edge.to));
    const externalEdges = cut ? graph.edges.filter(edge => this.selected.has(edge.from) !== this.selected.has(edge.to)) : [];
    const groups = (graph.groups || []).filter(group => group.members.every(id => this.selected.has(id)));
    const payload = { kind: clipboardKind, version: 1, workflowId, operation: cut ? "cut" : "copy", nodes, edges, externalEdges, groups };
    this.clipboard = payload;
    try { await navigator.clipboard.writeText(JSON.stringify(payload)); } catch {}
    if (cut) {
      if (workflowId !== this.context().workflowId || revision !== this.context().revision) throw new Error("The canvas changed while copying. Select the blocks and try again.");
      this.ensureEditable();
      const ids = new Set(nodes.map(node => node.id));
      const next = structuredClone(graph);
      next.nodes = next.nodes.filter(node => !ids.has(node.id));
      next.edges = next.edges.filter(edge => !ids.has(edge.from) && !ids.has(edge.to));
      if (next.groups) next.groups = remainingGroups(next.groups, new Set(next.nodes.map(node => node.id)));
      await this.commit(next, revision);
      this.select([]);
    }
    this.announce(`${cut ? "Cut" : "Copied"} ${nodes.length} block${nodes.length === 1 ? "" : "s"} · ${this.command}V to paste`);
  }

  parseClipboard(text) {
    if (!text || text.length > 8 * 1024 * 1024) return null;
    try {
      const data = JSON.parse(text);
      if (data?.kind !== clipboardKind || data.version !== 1 || !Array.isArray(data.nodes) || !data.nodes.length || data.nodes.length > 1000 || !Array.isArray(data.edges) || data.edges.length > 4000) return null;
      const ids = new Set();
      for (const node of data.nodes) {
        if (!node || typeof node.id !== "string" || ids.has(node.id) || typeof node.title !== "string" || typeof node.description !== "string" || !Number.isFinite(node.position?.x) || !Number.isFinite(node.position?.y)) return null;
        ids.add(node.id);
      }
      if (!data.edges.every(edge => edge && ids.has(edge.from) && ids.has(edge.to))) return null;
      if (data.groups !== undefined && (!Array.isArray(data.groups) || data.groups.length > 200 || data.groups.some(group => !group || typeof group.id !== "string" || typeof group.title !== "string" || !Array.isArray(group.members) || !group.members.length || !group.members.every(id => ids.has(id))))) return null;
      return data;
    } catch { return null; }
  }

  async paste(position, supplied) {
    this.ensureEditable();
    const targetWorkflow = this.context().workflowId;
    let payload = supplied;
    if (!payload) {
      try { payload = this.parseClipboard(await navigator.clipboard.readText()); }
      catch { payload = this.clipboard; }
    }
    if (!payload) { this.announce("Copy canvas blocks before pasting"); return; }
    if (targetWorkflow !== this.context().workflowId) return;
    this.ensureEditable();
    const { graph: current, workflowId, zoom } = this.context();
    const graph = structuredClone(current);
    const ids = new Set(graph.nodes.map(node => node.id));
    const moving = payload.operation === "cut" && payload.workflowId === workflowId && payload.nodes.every(node => !ids.has(node.id));
    const fingerprint = JSON.stringify(payload);
    const repeat = this.lastPaste?.workflowId === workflowId && this.lastPaste.fingerprint === fingerprint ? this.lastPaste.count + 1 : 1;
    const left = Math.min(...payload.nodes.map(node => node.position.x));
    const top = Math.min(...payload.nodes.map(node => node.position.y));
    const anchor = position || { x: Math.max(left + 40 * repeat, this.root.scrollLeft / zoom + 40), y: Math.max(top + 40 * repeat, this.root.scrollTop / zoom + 40) };
    const mapping = new Map();
    let index = 1;
    for (const original of payload.nodes) {
      while (ids.has(`block-${index}`)) index++;
      const id = moving ? original.id : `block-${index++}`;
      ids.add(id);
      mapping.set(original.id, id);
      const node = structuredClone(original);
      if (!moving) { delete node.implementation; delete node.verified; delete node.needsUpdate; }
      Object.assign(node, { id, position: { x: Math.max(0, anchor.x + original.position.x - left), y: Math.max(0, anchor.y + original.position.y - top) } });
      graph.nodes.push(node);
    }
    for (const edge of payload.edges) graph.edges.push({ ...structuredClone(edge), from: mapping.get(edge.from), to: mapping.get(edge.to) });
    if (payload.groups?.length) {
      graph.groups ||= [];
      const groupIds = new Set(graph.groups.map(group => group.id));
      let nextGroup = 1;
      for (const source of payload.groups) {
        while (groupIds.has(`group-${nextGroup}`)) nextGroup++;
        const id = moving && !groupIds.has(source.id) ? source.id : `group-${nextGroup++}`;
        groupIds.add(id);
        graph.groups.push({ ...structuredClone(source), id, members: source.members.map(member => mapping.get(member)) });
      }
    }
    if (moving && Array.isArray(payload.externalEdges)) {
      for (const edge of payload.externalEdges.slice(0, 4000)) {
        if (edge && ids.has(edge.from) && ids.has(edge.to) && !graph.edges.some(existing => existing.from === edge.from && existing.to === edge.to)) graph.edges.push(structuredClone(edge));
      }
    }
    await this.commit(graph);
    this.lastPaste = { workflowId, fingerprint, count: position ? 0 : repeat };
    this.select([...mapping.values()]);
    this.announce(`Pasted ${mapping.size} block${mapping.size === 1 ? "" : "s"}`);
  }

  async duplicate() {
    this.ensureEditable();
    const { graph } = this.context();
    const nodes = graph.nodes.flatMap((node, index) => this.selected.has(node.id) ? [{ ...structuredClone(node), position: this.nodePosition(node, index) }] : []);
    if (!nodes.length) return;
    await this.paste(null, { nodes, edges: graph.edges.filter(edge => this.selected.has(edge.from) && this.selected.has(edge.to)), groups: (graph.groups || []).filter(group => group.members.every(id => this.selected.has(id))) });
  }

  async removeSelection() {
    this.ensureEditable();
    if (!this.selected.size) return;
    const graph = structuredClone(this.context().graph);
    graph.nodes = graph.nodes.filter(node => !this.selected.has(node.id));
    graph.edges = graph.edges.filter(edge => !this.selected.has(edge.from) && !this.selected.has(edge.to));
    if (graph.groups) graph.groups = remainingGroups(graph.groups, new Set(graph.nodes.map(node => node.id)));
    await this.commit(graph);
    this.select([]);
    this.announce(`Blocks deleted · ${this.command}Z to undo`);
  }

  async groupSelection(title) {
    this.ensureEditable();
    if (this.selected.size < 2) throw new Error("Select at least two blocks to create a phase.");
    const graph = structuredClone(this.context().graph);
    const members = [...this.selected];
    const ids = new Set((graph.groups || []).map(group => group.id));
    let next = 1;
    while (ids.has(`group-${next}`)) next++;
    graph.groups = (graph.groups || []).map(group => ({ ...group, members: group.members.filter(id => !this.selected.has(id)) })).filter(group => group.members.length);
    graph.groups.push({ id: `group-${next}`, title: title || `Phase ${next}`, members });
    const top = Math.min(...graph.nodes.filter(node => this.selected.has(node.id)).map(node => this.nodePosition(node, graph.nodes.indexOf(node)).y));
    if (top < 56) for (const node of graph.nodes) if (this.selected.has(node.id)) node.position = { ...this.nodePosition(node, graph.nodes.indexOf(node)), y: this.nodePosition(node, graph.nodes.indexOf(node)).y + 56 - top };
    await this.commit(graph);
    this.select(members);
    this.root.focus({ preventScroll: true });
    this.announce("Phase created · drag its header to move the blocks together");
  }

  async ungroup(id) {
    this.ensureEditable();
    const graph = structuredClone(this.context().graph);
    graph.groups = (graph.groups || []).filter(group => group.id !== id);
    await this.commit(graph);
    this.selectionChanged(this.primary);
    this.root.focus({ preventScroll: true });
  }

  startConnection(id) {
    this.ensureEditable();
    if (!this.context().graph.nodes.some(node => node.id === id)) return;
    this.select([id]);
    this.connection = { from: id };
    this.root.dataset.connecting = "true";
    this.root.focus({ preventScroll: true });
    this.announce("Click a destination block to connect · Esc to cancel");
    this.renderConnection();
  }

  cancelConnection() {
    if (!this.connection) return;
    this.connection = null;
    cancelAnimationFrame(this.previewFrame);
    this.previewFrame = 0;
    this.root.dataset.connecting = "false";
    document.querySelector("#graph-connection-preview")?.remove();
    this.announce("Connection cancelled");
  }

  renderConnection() {
    document.querySelector("#graph-connection-preview")?.remove();
    if (!this.connection) return;
    const blocks = measureBlocks(this.root);
    const source = blocks.find(block => block.id === this.connection.from);
    if (!source) return;
    const point = this.connection.point || { x: source.x + source.width + 100, y: source.y + 58.5 };
    const target = blocks.find(block => block.id !== source.id && point.x >= block.x && point.x <= block.x + block.width && point.y >= block.y && point.y <= block.y + block.height);
    const cursor = { id: "__cursor__", x: point.x, y: point.y, width: 0, height: 0, portY: 0 };
    const [route] = this.previewRouter.route(target ? blocks : [...blocks, cursor], [{ from: source.id, to: target?.id || cursor.id }]);
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.id = "graph-connection-preview";
    path.setAttribute("d", route.path);
    document.querySelector("#graph-edges").append(path);
  }

  async connectTo(id) {
    this.ensureEditable();
    if (!this.connection || id === this.connection.from) return;
    const graph = structuredClone(this.context().graph);
    if (!graph.nodes.some(node => node.id === id)) return;
    const from = this.connection.from;
    if (!graph.edges.some(edge => edge.from === from && edge.to === id)) {
      graph.edges.push({ from, to: id, label: "" });
      await this.commit(graph);
    }
    this.cancelConnection();
    this.select([id]);
    this.announce("Blocks connected · edit the relationship from its right-click menu");
  }

  announce(message) { this.status.textContent = message; }

  hide() { this.closeMenu(); this.cancelConnection(); }

  openMenu(event) {
    if (!this.context().graph) return;
    const block = event.target.closest("[data-block]");
    const edge = event.target.closest("[data-edge]");
    const group = event.target.closest("[data-group]");
    if (block && !this.selected.has(block.dataset.block)) this.select([block.dataset.block]);
    this.root.focus({ preventScroll: true });
    const position = this.point(event);
    const editable = !this.context().dirty && !this.context().saving && !this.context().dragging;
    const entries = [];
    const item = (label, action, key = "", enabled = true, symbol = "") => entries.push({ label, action, key, enabled, symbol });
    const separator = () => entries.push(null);
    if (block) {
      item("Copy", () => this.copy(), `${this.command}C`, editable, "copy");
      item("Cut", () => this.copy(true), `${this.command}X`, editable, "cut");
      item("Duplicate", () => this.duplicate(), `${this.command}D`, editable, "layers");
      item("Add next block", () => this.addNext(block.dataset.block), "", editable, "plus");
      if (this.context().graph.nodes.find(node => node.id === block.dataset.block)?.kind === "decision") item("Add Yes / No branches", () => this.addBranches(block.dataset.block), "", editable, "branch");
      item("Group selection", () => this.groupSelection(), `${this.command}G`, editable && this.selected.size > 1, "layers");
      item("Paste here", () => this.paste(position), `${this.command}V`, editable, "paste");
      separator();
      if (this.connection && this.connection.from !== block.dataset.block) item("Connect here", () => this.connectTo(block.dataset.block), "", editable, "link");
      item("Connect to…", () => this.startConnection(block.dataset.block), "", editable, "link");
      item("Delete selected blocks", () => this.removeSelection(), "Del", editable, "trash");
    } else if (group) {
      item("Rename phase…", () => this.editGroup(group.dataset.group), "", editable, "layers");
      item("Ungroup blocks", () => this.ungroup(group.dataset.group), "", editable, "layers");
    } else if (edge) {
      const index = Number(edge.dataset.edge);
      item("Edit relationship…", () => this.editEdge(index), "", editable, "link");
      item("Delete relationship", async () => {
        this.ensureEditable();
        const graph = structuredClone(this.context().graph);
        graph.edges.splice(index, 1);
        await this.commit(graph);
        this.selectionChanged(this.primary);
      }, "", editable, "trash");
    } else {
      item("Add block here", () => this.add(position), "", editable, "plus");
      item("Paste here", () => this.paste(position), `${this.command}V`, editable, "paste");
      item("Select all blocks", () => this.select(this.context().graph.nodes.map(node => node.id)), `${this.command}A`, !this.context().dirty, "grid");
      separator();
      item("Arrange blocks", this.arrange, "", editable, "grid");
      item("Fit graph", this.fit, "", true, "fit");
    }
    separator();
    item("Undo", () => this.undo(), `${this.command}Z`, editable && Boolean(this.history.length), "undo");
    item("Redo", () => this.undo(true), `${this.command}Shift+Z`, editable && Boolean(this.future.length), "redo");
    this.menuActions = [];
    this.menu.innerHTML = entries.map(entry => {
      if (!entry) return '<div role="separator"></div>';
      const index = this.menuActions.push(entry.action) - 1;
      return `<button type="button" role="menuitem" data-canvas-action="${index}"${entry.enabled ? "" : " disabled"}>${icon(entry.symbol)}<span>${escape(entry.label)}</span>${entry.key ? `<kbd>${escape(entry.key)}</kbd>` : ""}</button>`;
    }).join("");
    this.menuScroll = { left: this.root.scrollLeft, top: this.root.scrollTop };
    this.menu.hidden = false;
    this.menu.style.left = `${Math.max(8, Math.min(event.clientX, innerWidth - this.menu.offsetWidth - 8))}px`;
    this.menu.style.top = `${Math.max(8, Math.min(event.clientY, innerHeight - this.menu.offsetHeight - 8))}px`;
    this.menu.querySelector("button:not(:disabled)")?.focus();
  }

  closeMenu(restoreFocus = false) {
    if (this.menu.hidden) return;
    this.menu.hidden = true;
    if (restoreFocus && this.menu.contains(document.activeElement)) this.root.focus({ preventScroll: true });
  }

  menuKeydown(event) {
    const buttons = [...this.menu.querySelectorAll("button:not(:disabled)")];
    const index = buttons.indexOf(document.activeElement);
    if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next]?.focus();
    } else if (event.key === "Tab" || event.key === "Escape") {
      event.preventDefault();
      this.closeMenu(true);
    }
  }

  keydown(event) {
    if (event.target.closest("input, textarea, select, [contenteditable=true]") || document.querySelector("dialog[open]")) return;
    const key = event.key.toLowerCase();
    const modifier = event.ctrlKey || event.metaKey;
    let work;
    if (modifier && !event.altKey) {
      if (key === "c") work = () => this.copy();
      if (key === "x") work = () => this.copy(true);
      if (key === "v") work = () => this.paste();
      if (key === "d") work = () => this.duplicate();
      if (key === "g") work = () => this.groupSelection();
      if (key === "a") work = () => this.select(this.context().graph.nodes.map(node => node.id));
      if (key === "z") work = () => this.undo(event.shiftKey);
      if (key === "y") work = () => this.undo(true);
    } else if (key === "n") work = () => this.add();
    else if (key === "delete" || key === "backspace") work = () => this.removeSelection();
    else if (key === "escape") work = () => { if (this.connection) this.cancelConnection(); else this.select([]); };
    else if (key === "enter" && this.primary) work = () => document.querySelector('#block-form input[name="title"]')?.focus();
    else if (key === "?" || key === "f1") work = () => document.querySelector("#canvas-shortcuts-dialog").showModal();
    else if (key === "contextmenu" || key === "f10" && event.shiftKey) {
      const target = [...this.root.querySelectorAll("[data-block]")].find(element => element.dataset.block === this.primary) || this.root;
      const bounds = target.getBoundingClientRect();
      work = () => this.openMenu({ target, clientX: bounds.x + 30, clientY: bounds.y + 30 });
    }
    if (!work) return;
    event.preventDefault();
    if (!event.repeat) this.run(work);
  }
}
