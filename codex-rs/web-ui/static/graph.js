(() => {
  const element = selector => document.querySelector(selector);
  const escape = value => String(value ?? "").replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
  const label = value => String(value || "unknown").replaceAll("_", " ");
  const icon = name => `<svg class="ui-icon" aria-hidden="true"><use href="#icon-${name}" /></svg>`;

  class Controller {
    constructor(options) {
      this.options = options;
      this.threadId = null;
      this.generation = 0;
      this.selection = 0;
      this.nodes = [];
      this.collapsed = new Set();
      this.cache = new Map();
      this.canvasView = true;
      this.dialog = element("#task-graph");
      element("#graph-toggle").onclick = () => this.open();
      element("#graph-close").onclick = () => this.dialog.close();
      element("#graph-refresh").onclick = () => this.refresh(true);
      element("#graph-search").oninput = () => this.renderTree();
      element("#graph-filter").onchange = () => this.renderTree();
      element("#graph-view-canvas").onclick = () => this.setView(true);
      element("#graph-view-list").onclick = () => this.setView(false);
      element("#graph-zoom-in").onclick = () => this.zoom(1.25);
      element("#graph-zoom-out").onclick = () => this.zoom(0.8);
      element("#graph-fit").onclick = () => this.fit();
      this.canvasResize = new ResizeObserver(([entry]) => {
        if (!this.cy || !this.dialog.open || !entry.contentRect.width || !entry.contentRect.height) return;
        const size = `${Math.round(entry.contentRect.width)}:${Math.round(entry.contentRect.height)}`;
        this.cy.resize();
        if (this.canvasSize && this.canvasSize !== size) this.fit();
        this.canvasSize = size;
      });
      this.canvasResize.observe(element("#graph-canvas"));
      new MutationObserver(() => this.styleCanvas()).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
      element("#graph-canvas").addEventListener("keydown", event => {
        if (!this.cy) return;
        if (["+", "=", "-", "0"].includes(event.key)) {
          event.preventDefault();
          if (event.key === "0") this.fit(); else this.zoom(event.key === "-" ? 0.8 : 1.25);
        }
        if (["ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown"].includes(event.key)) {
          event.preventDefault();
          const nodes = this.cy.nodes();
          if (!nodes.length) return;
          const current = nodes.toArray().findIndex(node => node.data("nodeId") === this.selected);
          const index = (current + (["ArrowLeft", "ArrowUp"].includes(event.key) ? -1 : 1) + nodes.length) % nodes.length;
          this.select(nodes[index].data("nodeId"));
          this.cy.center(nodes[index]);
        }
      });
      element("#graph-default-enabled").onchange = () => this.saveDefault();
      window.addEventListener("focus", () => { if (this.connected && !this.savingDefault) this.loadDefault(); });
      element("#graph-tree").onclick = event => {
        const collapse = event.target.closest("[data-collapse]");
        if (collapse) {
          const id = collapse.dataset.collapse;
          if (this.collapsed.has(id)) this.collapsed.delete(id); else this.collapsed.add(id);
          this.renderTree();
          return;
        }
        const button = event.target.closest("[data-node]");
        if (button) this.select(button.dataset.node);
      };
      element("#graph-detail").onclick = event => {
        const agent = event.target.closest("[data-graph-agent]");
        if (agent) { this.dialog.close(); this.options.openAgent(agent.dataset.graphAgent); }
        const more = event.target.closest("[data-results-more]");
        if (more) this.results(Number(more.dataset.resultsMore));
        const section = event.target.closest("[data-section-more]");
        if (section) this.section(section.closest("details"), Number(section.dataset.sectionMore));
        if (event.target.closest("[data-detail-retry]")) this.select(this.selected, true);
      };
      element("#graph-detail").addEventListener("toggle", event => {
        const detail = event.target;
        if (!detail.open || detail.dataset.loaded || detail.dataset.loading) return;
        if (detail.dataset.result) this.result(detail);
        if (detail.dataset.section) this.section(detail, 0);
      }, true);
      this.dialog.addEventListener("close", () => { clearInterval(this.timer); this.generation += 1; this.selection += 1; this.loading = false; element("#graph-refresh").disabled = false; });
    }

    setThread(threadId, connected, running = false) {
      const changed = threadId !== this.threadId;
      this.connected = connected;
      this.running = running;
      element("#graph-toggle").disabled = !threadId;
      if (changed) {
        this.generation += 1;
        this.selection += 1;
        this.threadId = threadId || null;
        this.nodes = [];
        this.snapshot = null;
        this.selected = null;
        this.collapsed.clear();
        this.cache.clear();
        this.cy?.destroy();
        this.cy = null;
        this.canvasSize = null;
        this.canvasStructure = null;
        this.loading = false;
        element("#graph-summary").textContent = "";
        element("#graph-status").textContent = "";
        element("#graph-mode").textContent = "";
        element("#graph-search").value = "";
        element("#graph-filter").value = "";
        element("#graph-detail").textContent = "Choose a task to inspect its details and results.";
        this.renderTree();
      }
      if (this.dialog.open && changed) this.refresh(true);
    }

    connection(connected) {
      this.connected = connected;
      this.settingsTicket = (this.settingsTicket || 0) + 1;
      element("#graph-default-enabled").disabled = true;
      if (connected) this.loadDefault();
      this.options.onDefaultChange?.();
    }

    async loadDefault() {
      const ticket = ++this.settingsTicket;
      try {
        const response = await this.options.api("config/read", { includeLayers: false });
        if (ticket !== this.settingsTicket) return;
        this.defaultEnabled = response.config?.features?.task_graph === true;
        element("#graph-default-enabled").checked = this.defaultEnabled;
        element("#graph-default-enabled").disabled = !this.connected || this.savingDefault;
        element("#graph-default-status").textContent = "";
      } catch (error) {
        if (ticket === this.settingsTicket) element("#graph-default-status").textContent = error.message;
      } finally {
        this.options.onDefaultChange?.();
      }
    }

    async saveDefault() {
      const enabled = element("#graph-default-enabled").checked;
      this.savingDefault = true;
      this.settingsTicket += 1;
      element("#graph-default-enabled").disabled = true;
      this.options.onDefaultChange?.();
      try {
        await this.options.api("config/batchWrite", {
          edits: [{ keyPath: "features.task_graph", value: enabled, mergeStrategy: "replace" }],
          reloadUserConfig: false,
        });
        this.savingDefault = false;
        await this.loadDefault();
      } catch (error) {
        element("#graph-default-enabled").checked = Boolean(this.defaultEnabled);
        element("#graph-default-status").textContent = error.message;
      } finally {
        this.savingDefault = false;
        element("#graph-default-enabled").disabled = !this.connected;
        this.options.onDefaultChange?.();
      }
    }

    request(request, threadId = this.threadId) {
      return this.options.api("thread/taskGraph", { threadId, request }).then(response => response.result);
    }

    open() {
      if (!this.threadId) return;
      if (!this.dialog.open) this.dialog.showModal();
      this.cy?.resize();
      this.refresh(true);
      clearInterval(this.timer);
      this.timer = setInterval(() => {
        if (!document.hidden && this.connected && !this.loading) this.refresh();
      }, 5000);
    }

    async refresh(force = false) {
      if (!this.threadId || !this.connected || this.loading) {
        if (!this.connected) element("#graph-status").textContent = "Disconnected. Reconnect to load the graph.";
        return;
      }
      const generation = ++this.generation;
      const threadId = this.threadId;
      this.loading = true;
      element("#graph-refresh").disabled = true;
      if (!this.snapshot) element("#graph-status").textContent = "Loading task graph…";
      try {
        let snapshot, nodes;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          snapshot = await this.request({ op: "read", view: "ui", limit: 100 }, threadId);
          if (generation !== this.generation) return;
          if (!Array.isArray(snapshot?.nodes) || snapshot.total_nodes == null) throw new Error("This backend does not support the task graph viewer. Update the codex2 backend.");
          if (!force && this.snapshot?.revision === snapshot.revision) {
            this.renderStatus(snapshot);
            return;
          }
          nodes = [...snapshot.nodes];
          let offset = snapshot.next_offset;
          let consistent = true;
          while (offset != null) {
            const page = await this.request({ op: "read", view: "ui", offset, limit: 100 }, threadId);
            if (generation !== this.generation) return;
            if (page.revision !== snapshot.revision) { consistent = false; break; }
            nodes.push(...page.nodes);
            if (page.next_offset != null && page.next_offset <= offset) throw new Error("Graph pagination did not advance.");
            offset = page.next_offset;
          }
          if (consistent) break;
          if (attempt === 2) throw new Error("The graph is changing. Refresh to retry.");
        }
        this.snapshot = snapshot;
        this.nodes = nodes;
        element("#graph-mode").textContent = snapshot.enabled ? "Enabled" : "Not enabled";
        element("#graph-summary").textContent = `${nodes.length} tasks · ${nodes.filter(node => node.status === "done").length} done · Revision ${snapshot.revision}`;
        this.renderStatus(snapshot);
        this.renderTree();
        if (this.selected && !nodes.some(node => node.id === this.selected)) {
          this.selected = null;
          this.selection += 1;
          element("#graph-detail").textContent = "The selected task was removed. Choose another task.";
        } else if (this.selected) {
          const version = nodes.find(node => node.id === this.selected)?.version;
          const detail = this.cache.get(this.selected);
          if (detail?.version !== version || detail.revision !== snapshot.revision || force) await this.select(this.selected, true);
        }
      } catch (error) {
        if (generation === this.generation) element("#graph-status").textContent = /method.*not found|unknown.*method|unsupported|unavailable/i.test(error.message)
          ? `Task graph unavailable on this backend. ${error.message}` : error.message;
      } finally {
        if (generation === this.generation) {
          this.loading = false;
          element("#graph-refresh").disabled = false;
          this.setThread(this.threadId, this.connected, this.running);
        }
      }
    }

    renderStatus(snapshot) {
      element("#graph-status").textContent = snapshot.reconciliation_required ? "Review required: graph memory may differ from files or external state." : "";
    }

    setView(canvas) {
      this.canvasView = canvas;
      element("#graph-view-canvas").setAttribute("aria-pressed", String(canvas));
      element("#graph-view-list").setAttribute("aria-pressed", String(!canvas));
      element(".graph-canvas-wrap").hidden = !canvas;
      element("#graph-tree").hidden = canvas;
      for (const id of ["graph-zoom-out", "graph-zoom-in", "graph-fit"]) element(`#${id}`).disabled = !canvas;
      this.renderTree();
      this.cy?.resize();
    }

    zoom(factor) {
      if (!this.cy) return;
      this.cy.zoom({ level: Math.max(this.cy.minZoom(), Math.min(this.cy.maxZoom(), this.cy.zoom() * factor)), renderedPosition: { x: this.cy.width() / 2, y: this.cy.height() / 2 } });
    }

    fit() {
      if (!this.cy?.nodes().length) return;
      this.cy.resize();
      this.cy.fit(this.cy.elements(), 36);
      if (this.cy.zoom() > 1) this.cy.zoom(1).center();
    }

    styleCanvas() {
      if (!this.cy) return;
      const dark = document.documentElement.dataset.theme === "dark";
      this.cy.style([
        { selector: "node", style: {
          "shape": "round-rectangle", "corner-radius": 6, "width": 174, "height": 70,
          "background-color": dark ? "#202326" : "#ffffff", "border-width": 1,
          "border-color": dark ? "#62676c" : "#c6cbd0", "color": dark ? "#eeeeee" : "#262626",
          "label": "data(label)", "font-family": getComputedStyle(document.documentElement).fontFamily,
          "font-size": 11, "text-wrap": "wrap", "text-max-width": 150,
          "text-valign": "center", "text-halign": "center", "line-height": 1.5,
          "min-zoomed-font-size": 4,
        } },
        { selector: "node[review]", style: { "border-style": "dashed" } },
        { selector: 'node[state = "failed"], node[state = "blocked"]', style: { "border-color": dark ? "#d89191" : "#b54646", "border-width": 2 } },
        { selector: 'node[state = "deprecated"], node[state = "cancelled"], node[state = "skipped"]', style: { "opacity": 0.55 } },
        { selector: "node.active", style: { "border-color": dark ? "#ffffff" : "#222222", "border-width": 2.5, "background-color": dark ? "#353a3f" : "#edf0f2" } },
        { selector: "edge", style: { "curve-style": "bezier", "line-color": dark ? "#747b82" : "#9199a1", "width": 1.3, "target-arrow-shape": "triangle", "target-arrow-color": dark ? "#747b82" : "#9199a1", "arrow-scale": 0.8 } },
        { selector: "edge.dependency", style: { "line-style": "dashed", "width": 1 } },
        { selector: "edge.related", style: { "line-style": "dotted", "target-arrow-shape": "none", "opacity": 0.55 } },
      ]);
    }

    renderCanvas(visible) {
      if (!this.dialog.open || !this.canvasView) return;
      const nodes = this.nodes.filter(node => visible.has(node.id));
      for (const id of ["graph-zoom-out", "graph-zoom-in", "graph-fit"]) element(`#${id}`).disabled = nodes.length === 0;
      element("#graph-canvas-empty").hidden = nodes.length > 0;
      element("#graph-canvas-empty").textContent = this.nodes.length ? "No matching tasks." : "No tasks recorded.";
      if (!this.cy) {
        this.cy = CodexMarkdown.cytoscape({ container: element("#graph-canvas"), elements: [], layout: { name: "preset" },
          minZoom: 0.05, maxZoom: 2.5, wheelSensitivity: 1, boxSelectionEnabled: false, autounselectify: true,
          hideEdgesOnViewport: nodes.length > 500,
        });
        this.cy.on("tap", "node", event => this.select(event.target.data("nodeId")));
        this.canvasSize = `${Math.round(this.cy.width())}:${Math.round(this.cy.height())}`;
        this.styleCanvas();
      }
      const elements = nodes.map(node => ({ data: {
        id: `node:${node.id}`, nodeId: node.id,
        label: `${node.title.length > 36 ? `${node.title.slice(0, 33)}...` : node.title}\n${label(node.status)}${node.needs_review ? " · review" : ""}`,
        state: node.status, ...(node.needs_review ? { review: true } : {}),
      } }));
      const edges = new Set();
      const edge = (source, target, kind) => {
        if (!visible.has(source) || !visible.has(target) || source === target) return;
        const key = JSON.stringify([source, target, kind]);
        if (edges.has(key)) return;
        edges.add(key);
        elements.push({ data: { id: `edge:${key}`, source: `node:${source}`, target: `node:${target}` }, classes: kind });
      };
      for (const node of nodes) {
        if (node.parent) edge(node.parent, node.id, "hierarchy");
        for (const id of node.depends_on || []) edge(id, node.id, "dependency");
        for (const id of node.related_to || []) if (id < node.id || !nodes.find(other => other.id === id)?.related_to?.includes(node.id)) edge(node.id, id, "related");
      }
      const structure = JSON.stringify(elements.map(item => [item.data.id, item.data.source, item.data.target]));
      const first = this.canvasStructure == null || (!this.cy.nodes().length && nodes.length > 0);
      const pan = this.cy.pan();
      const zoom = this.cy.zoom();
      this.cy.batch(() => {
        const ids = new Set(elements.map(item => item.data.id));
        this.cy.elements().filter(item => !ids.has(item.id())).remove();
        for (const item of elements) {
          const existing = this.cy.getElementById(item.data.id);
          if (existing.length) { existing.data(item.data); if (!item.data.review) existing.removeData("review"); }
          else this.cy.add(item);
        }
        this.cy.nodes().removeClass("active");
        if (this.selected) this.cy.getElementById(`node:${this.selected}`).addClass("active");
      });
      if (this.canvasStructure !== structure) {
        this.cy.layout({ name: "dagre", rankDir: "TB", nodeSep: 30, rankSep: 70, fit: false, animate: false,
          edgeWeight: item => item.hasClass("hierarchy") ? 5 : 1,
        }).run();
        this.canvasStructure = structure;
        if (first) this.fit(); else this.cy.viewport({ pan, zoom });
      }
    }

    renderTree() {
      const query = element("#graph-search").value.trim().toLowerCase();
      const status = element("#graph-filter").value;
      const children = new Map();
      const ids = new Set(this.nodes.map(node => node.id));
      const visible = new Set();
      const byId = new Map(this.nodes.map(node => [node.id, node]));
      for (const node of this.nodes) {
        const parent = ids.has(node.parent) ? node.parent : null;
        if (!children.has(parent)) children.set(parent, []);
        children.get(parent).push(node);
        if ((!status || node.status === status) && (!query || `${node.title} ${node.id}`.toLowerCase().includes(query))) {
          let current = node;
          const chain = new Set();
          while (current && !chain.has(current.id)) { chain.add(current.id); visible.add(current.id); current = byId.get(current.parent); }
        }
      }
      const seen = new Set();
      const render = (parent, depth) => (children.get(parent) || []).sort((left, right) => left.position - right.position || left.id.localeCompare(right.id)).map(node => {
        if (seen.has(node.id) || !visible.has(node.id)) return "";
        seen.add(node.id);
        const nested = children.has(node.id);
        return `<div class="graph-row" style="--depth:${Math.min(depth, 16)}"><button class="icon-button graph-collapse" data-collapse="${escape(node.id)}" aria-label="${this.collapsed.has(node.id) ? "Expand task" : "Collapse task"}" aria-expanded="${!this.collapsed.has(node.id)}" ${nested ? "" : "disabled"}>${nested ? icon(this.collapsed.has(node.id) ? "chevron-right" : "arrow-down") : ""}</button><button class="graph-node" data-node="${escape(node.id)}" aria-current="${node.id === this.selected}"><span class="graph-node-title">${escape(node.title)}</span><span class="graph-node-meta"><span data-task-state="${escape(node.status)}">${escape(label(node.status))}</span>${node.needs_review ? " · Review required" : ""}${node.assignment ? ` · ${escape(label(node.assignment.state))}` : ""}</span></button></div>${nested && (!this.collapsed.has(node.id) || query || status) ? render(node.id, depth + 1) : ""}`;
      }).join("");
      const html = render(null, 0) || `<div class="graph-empty">${this.nodes.length ? "No matching tasks." : "No tasks recorded."}</div>`;
      if (element("#graph-tree").innerHTML !== html) element("#graph-tree").innerHTML = html;
      this.renderCanvas(visible);
    }

    async select(id, refresh = false) {
      this.selected = id;
      const selection = ++this.selection;
      const threadId = this.threadId;
      const detail = element("#graph-detail");
      this.renderTree();
      if (!refresh) detail.textContent = "Loading task…";
      try {
        const node = await this.request({ op: "read", id }, threadId);
        if (selection !== this.selection || threadId !== this.threadId) return;
        const assignment = this.nodes.find(row => row.id === id)?.assignment;
        const text = (title, value) => value ? `<section><h3>${title}</h3><div class="graph-prose">${escape(value)}</div></section>` : "";
        const html = `<h2>${escape(node.title)}</h2><div class="graph-detail-meta">${escape(label(node.status))} · ${escape(node.visibility)} · v${node.version}${node.needs_review ? " · Review required" : ""}</div><dl class="graph-facts"><dt>Node</dt><dd>${escape(node.id)}</dd><dt>Owner</dt><dd>${escape(node.owner || "Unassigned")}</dd>${assignment ? `<dt>Assignment</dt><dd>${escape(label(assignment.state))}${assignment.child_thread_id ? ` <button class="agent-conversation-link" data-graph-agent="${escape(assignment.child_thread_id)}">Open agent</button>` : ""}</dd>` : ""}</dl>${text("Summary", node.summary)}${text("Details", node.details)}${text("Result", node.result)}${text("Validation", node.validation)}${text("Next step", node.next_step)}${text("Dependencies", (node.depends_on || []).join(", "))}${text("Related tasks", (node.related_to || []).join(", "))}<section><h3>Saved results</h3><div id="graph-results">Loading results…</div></section>`;
        const previous = this.cache.get(id);
        if (!refresh || previous?.html !== html) {
          const results = refresh ? detail.querySelector("#graph-results") : null;
          detail.innerHTML = html;
          if (results) detail.querySelector("#graph-results").replaceWith(results);
          if (!refresh) detail.scrollTop = 0;
        }
        this.cache.set(id, { html, version: node.version, revision: this.snapshot?.revision });
        while (this.cache.size > 20) this.cache.delete(this.cache.keys().next().value);
        await this.results(0, selection);
      } catch (error) {
        if (selection === this.selection) detail.innerHTML = `<p class="graph-status">${escape(error.message)}</p><button class="quiet-button" data-detail-retry>Retry</button>`;
      }
    }

    async results(offset = 0, selection = this.selection) {
      const container = element("#graph-results");
      if (!container || container.dataset.loading) return;
      container.dataset.loading = "true";
      try {
        let page = await this.request({ op: "results", node_id: this.selected, offset, limit: 30 });
        if (selection !== this.selection || !container.isConnected) return;
        if (offset && container.dataset.revision !== String(page.revision)) {
          delete container.dataset.loading;
          return await this.results(0, selection);
        }
        const revision = page.revision;
        const rows = [...page.results];
        if (!offset) {
          const target = Number(container.dataset.count || 30);
          while (page.next_offset != null && rows.length < target) {
            const cursor = page.next_offset;
            page = await this.request({ op: "results", node_id: this.selected, offset: cursor, limit: 30 });
            if (selection !== this.selection || !container.isConnected) return;
            if (page.revision !== revision) throw new Error("Results changed while loading. Retry to load a consistent page.");
            if (page.next_offset != null && page.next_offset <= cursor) throw new Error("Result pagination did not advance.");
            rows.push(...page.results);
          }
        }
        const existing = new Map([...container.querySelectorAll("details[data-result]")].map(detail => [detail.dataset.result, detail]));
        const children = offset ? [...existing.values()] : [];
        for (const result of rows) {
          let detail = existing.get(result.id);
          const signature = JSON.stringify(result);
          if (!detail) {
            detail = document.createElement("details");
            detail.className = "graph-result";
            detail.dataset.result = result.id;
          }
          if (detail.dataset.signature !== signature) {
            const opened = detail.open;
            delete detail.dataset.loaded;
            detail.innerHTML = `<summary>${escape(result.title)} <span>${escape(label(result.status))}${result.needs_review ? " · Review required" : ""}</span></summary><div class="graph-result-body"></div>`;
            detail.dataset.signature = signature;
            if (opened) this.result(detail);
          }
          children.push(detail);
        }
        if (children.length !== container.children.length || children.some((child, index) => container.children[index] !== child)) container.replaceChildren(...children);
        container.dataset.count = String(children.length);
        container.dataset.revision = String(revision);
        if (!children.length) container.textContent = "No saved results.";
        if (page.next_offset != null) container.insertAdjacentHTML("beforeend", `<button class="quiet-button" data-results-more="${page.next_offset}">Load more results</button>`);
      } catch (error) {
        if (selection === this.selection && container.isConnected) {
          container.querySelector(".graph-status")?.remove();
          container.insertAdjacentHTML("beforeend", `<p class="graph-status">${escape(error.message)}</p><button class="quiet-button" data-results-more="${offset}">Retry results</button>`);
        }
      } finally { delete container.dataset.loading; }
    }

    async result(detail) {
      detail.dataset.loading = "true";
      const signature = detail.dataset.signature;
      const body = detail.querySelector(".graph-result-body");
      body.textContent = "Loading result…";
      try {
        const result = await this.request({ op: "result", result_id: detail.dataset.result });
        if (!detail.isConnected || detail.dataset.signature !== signature) return;
        body.innerHTML = `<div class="graph-prose">${escape(result.summary)}</div><dl class="graph-facts"><dt>Source</dt><dd>${escape(result.key?.canonical_source_id)}</dd><dt>Version</dt><dd>${result.version}${result.published_version ? ` · Published ${result.published_version}` : " · Draft"}</dd><dt>Validation</dt><dd>${escape(result.validation)}</dd></dl>${Object.entries(result.sections || {}).map(([id, section]) => `<details class="graph-section" data-section="${escape(id)}" data-result-id="${escape(result.id)}" data-version="${result.version}"><summary>${escape(id)} <span>${section.bytes} bytes</span></summary><pre></pre><div class="graph-section-actions"></div></details>`).join("")}`;
        detail.dataset.loaded = "true";
      } catch (error) { if (detail.dataset.signature === signature) body.textContent = `${error.message} Close and reopen to retry.`; }
      finally { if (detail.dataset.signature === signature) delete detail.dataset.loading; }
    }

    async section(detail, offset) {
      if (detail.dataset.loading) return;
      detail.dataset.loading = "true";
      const actions = detail.querySelector(".graph-section-actions");
      actions.textContent = "Loading…";
      try {
        const page = await this.request({ op: "section", result_id: detail.dataset.resultId, result_version: Number(detail.dataset.version), section_id: detail.dataset.section, offset, max_bytes: 8000 });
        if (!detail.isConnected) return;
        if (!offset) detail.querySelector("pre").textContent = "";
        detail.querySelector("pre").append(document.createTextNode(page.text));
        detail.dataset.loaded = "true";
        actions.innerHTML = page.next_offset != null ? `<button class="quiet-button" data-section-more="${page.next_offset}">Load more</button>` : "";
      } catch (error) { actions.innerHTML = `<span>${escape(error.message)}</span><button class="quiet-button" data-section-more="${offset}">Retry</button>`; }
      finally { delete detail.dataset.loading; }
    }
  }
  window.CodexGraph = { Controller };
})();
