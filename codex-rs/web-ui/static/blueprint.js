(() => {
  const clone = value => structuredClone(value);
  const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
  const escape = value => String(value ?? "").replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
  const nodeFields = ["kind", "title", "goal", "acceptance", "workspace", "parent", "agent"];
  const abortError = () => new DOMException("Blueprint view closed or changed", "AbortError");
  const button = (action, text, title = text) => `<button type="button" data-action="${action}" title="${title}">${text}</button>`;
  const symbols = {
    navigation: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>',
    details: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/>',
    chat: '<path d="M21 11a8 8 0 0 1-8 8H7l-5 3V11a9 9 0 0 1 19 0Z"/>',
    graph: '<rect x="9" y="2" width="6" height="5" rx="1"/><rect x="2" y="17" width="6" height="5" rx="1"/><rect x="16" y="17" width="6" height="5" rx="1"/><path d="M12 7v5M5 17v-5h14v5"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    close: '<path d="m6 6 12 12M18 6 6 18"/>',
    refresh: '<path d="M20 7v5h-5M4 17v-5h5M6 6a8 8 0 0 1 13 3M18 18A8 8 0 0 1 5 15"/>',
    node: '<rect x="5" y="5" width="14" height="14" rx="3"/>',
    execution: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
    blueprint: '<path d="M6 3h9l4 4v14H6Z M14 3v5h5M9 12h7M9 16h5"/>',
    workspaces: '<path d="M3 7V5h7l2 2h9v13H3Z"/>',
    connections: '<circle cx="5" cy="5" r="3"/><circle cx="19" cy="19" r="3"/><path d="M5 8v6a5 5 0 0 0 5 5h6"/>',
  };
  const icon = name => `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${symbols[name] || symbols.node}</svg>`;
  const field = (scope, name, label, control = "input", extra = "") => `<label>${label}<${control} data-scope="${scope}" data-field="${name}" aria-label="${label}" title="${label}" ${extra}>${control === "textarea" || control === "select" ? `</${control}>` : ""}</label>`;
  const readableName = value => String(value).replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll("_", " ").replace(/^./, character => character.toUpperCase());
  const reportedStatus = node => typeof node?.agent?.status === "string" ? node.agent.status : typeof node?.agent?.execution?.status === "string" ? node.agent.execution.status : "";
  const recordText = value => typeof value === "string" ? value : JSON.stringify(value, null, 2);
  const statusName = status => ({ waiting_approval: "Needs your review", rejected: "Changes requested", recovery_required: "Check interrupted work", needs_review: "Needs attention", done: "Completed", answered: "Answered", pending: "Waiting", queued: "Queued", starting: "Starting", running: "Running", superseded: "Replaced", cancel_requested: "Stopping" })[status] || readableName(status || "pending");
  const statusBadge = status => `<span class="bp-state" data-state="${escape(status || "pending")}"><span aria-hidden="true"></span>${escape(statusName(status))}</span>`;
  const reportCard = (report, title = "Result") => `<section class="bp-result-card"><h4>${escape(title)}</h4><p>${escape(report?.summary || "No result has been submitted yet.")}</p>${report?.validation ? `<div class="bp-validation"><strong>Validation</strong><p>${escape(report.validation)}</p></div>` : ""}${report?.artifacts?.length ? `<div class="bp-artifacts"><strong>Artifacts</strong>${report.artifacts.map(path => `<code>${escape(path)}</code>`).join("")}</div>` : ""}</section>`;

  function workerThreads(agent) {
    const ids = new Set();
    for (const source of [agent, agent?.execution]) {
      for (const name of ["agent_id", "thread_id", "worker_thread_id"]) {
        if (typeof source?.[name] === "string" && source[name].trim()) ids.add(source[name]);
      }
      for (const name of ["agent_ids", "thread_ids"]) {
        for (const id of Array.isArray(source?.[name]) ? source[name] : []) if (typeof id === "string" && id.trim()) ids.add(id);
      }
    }
    return [...ids];
  }

  function operations(base, model) {
    const result = [];
    const edgeKey = edge => JSON.stringify([edge.from, edge.to]);
    const beforeEdges = new Set(base.edges.map(edgeKey));
    const afterEdges = new Set(model.edges.map(edgeKey));
    for (const edge of base.edges) if (!afterEdges.has(edgeKey(edge))) result.push({ op: "delete_edge", ...edge });
    const beforeWorkspaces = new Map(base.workspaces.map(workspace => [workspace.id, workspace]));
    for (const workspace of model.workspaces) {
      if (!same(workspace, beforeWorkspaces.get(workspace.id))) result.push({ op: "put_workspace", workspace: clone(workspace) });
    }
    const beforeNodes = new Map(base.nodes.map(node => [node.id, node]));
    for (const node of model.nodes) {
      const before = beforeNodes.get(node.id);
      if (!before) result.push({ op: "add_node", node: clone(node) });
      else {
        const fields = Object.fromEntries(nodeFields.filter(name => !same(before[name], node[name])).map(name => [name, clone(node[name])]));
        if (Object.keys(fields).length) result.push({ op: "update_node", id: node.id, fields });
      }
    }
    const afterNodes = new Set(model.nodes.map(node => node.id));
    for (const node of base.nodes) if (!afterNodes.has(node.id)) result.push({ op: "delete_node", id: node.id });
    const afterWorkspaces = new Set(model.workspaces.map(workspace => workspace.id));
    for (const workspace of base.workspaces) if (!afterWorkspaces.has(workspace.id)) result.push({ op: "delete_workspace", id: workspace.id });
    for (const edge of model.edges) if (!beforeEdges.has(edgeKey(edge))) result.push({ op: "add_edge", ...edge });
    const fields = Object.fromEntries(["title", "goal"].filter(name => base[name] !== model[name]).map(name => [name, model[name]]));
    if (Object.keys(fields).length) result.push({ op: "update_blueprint", fields });
    return result;
  }

  function draftChanges(draft) {
    if (!draft) return [];
    return draft.cachedChanges ||= operations(draft.base, draft.model);
  }

  function overlay(snapshot, changes) {
    const model = clone(snapshot);
    for (const operation of changes) {
      if (operation.op === "update_blueprint") Object.assign(model, operation.fields);
      if (operation.op === "add_node") {
        const existing = model.nodes.find(node => node.id === operation.node.id);
        if (existing) Object.assign(existing, clone(operation.node));
        else model.nodes.push(clone(operation.node));
      }
      if (operation.op === "update_node") Object.assign(model.nodes.find(node => node.id === operation.id) || {}, operation.fields);
      if (operation.op === "delete_node") model.nodes = model.nodes.filter(node => node.id !== operation.id);
      if (operation.op === "put_workspace") {
        const index = model.workspaces.findIndex(workspace => workspace.id === operation.workspace.id);
        if (index < 0) model.workspaces.push(clone(operation.workspace));
        else model.workspaces[index] = clone(operation.workspace);
      }
      if (operation.op === "delete_workspace") model.workspaces = model.workspaces.filter(workspace => workspace.id !== operation.id);
      if (operation.op === "add_edge" && !model.edges.some(edge => edge.from === operation.from && edge.to === operation.to)) model.edges.push({ from: operation.from, to: operation.to });
      if (operation.op === "delete_edge") model.edges = model.edges.filter(edge => edge.from !== operation.from || edge.to !== operation.to);
    }
    return model;
  }

  class Controller {
    constructor(options) {
      this.options = options;
      this.connected = true;
      this.generation = 0;
      this.selection = 0;
      this.summaries = [];
      this.drafts = new Map();
      this.positions = new Map();
      this.pollInterval = Math.max(1000, Math.min(30000, Number(options.pollInterval) || 5000));
      this.connectionEpoch = 0;
      this.subscriptionQueue = Promise.resolve();
      this.conversationQueue = Promise.resolve();
      this.reading = 0;
      this.dialog = document.createElement(options.pageMode ? "section" : "dialog");
      this.dialog.id = "blueprint-dialog";
      this.dialog.className = options.pageMode ? "blueprint-dialog blueprint-page" : "blueprint-dialog";
      if (options.pageMode) {
        Object.defineProperty(this.dialog, "open", {
          get() { return this.hasAttribute("open"); },
          set(value) { this.toggleAttribute("open", Boolean(value)); this.hidden = !value; },
        });
        this.dialog.open = false;
      }
      this.dialog.setAttribute("aria-label", "Blueprint workspace");
      this.dialog.innerHTML = `
        <header class="bp-header"><div><strong>Blueprint workspace</strong><span class="bp-badge" title="Design definitions only; no tasks are executed">Design only</span><small data-role="project"></small></div>
          ${options.pageMode ? `<nav class="bp-modes" aria-label="Workspace mode"><a href="${escape(options.normalHref || "/")}">Normal mode</a><a href="/blueprints" aria-current="page">Blueprint mode</a></nav>` : ""}
          <div class="bp-actions">${button("designer", "Design conversation", "Open the bound blueprint design conversation")}${button("refresh", "Refresh", "Refresh blueprint summaries")}${options.pageMode ? "" : button("close", "Close", "Close blueprint workspace")}</div>${options.pageMode ? '<div class="bp-global-controls" data-role="global-controls"></div>' : ""}</header>
        ${options.pageMode ? `<form class="bp-project-form"><label>Project directory<input data-role="project-path" aria-label="Project directory" aria-autocomplete="list" aria-controls="blueprint-project-suggestions" autocomplete="off" required></label><button type="submit">Open project</button><div id="blueprint-project-suggestions" class="bp-project-suggestions directory-suggestions" data-role="project-suggestions" role="listbox" aria-label="Project directories" hidden></div></form>` : ""}
        <div class="bp-status" role="status" aria-live="polite"></div>
        <div class="bp-body"><aside class="bp-navigation" aria-label="Blueprint navigation">
          <div class="bp-section-heading"><strong>${options.pageMode ? "Blueprint sessions" : "Blueprints"}</strong>${button("new-blueprint", options.pageMode ? "New session" : "+ New", "Create a blueprint in this project")}</div>
          <form class="bp-create" hidden>${field("create", "title", "New blueprint title", "input", 'required maxlength="240"')}${field("create", "goal", "New blueprint goal", "textarea", 'rows="3"')}<button type="submit" title="Create blueprint">Create blueprint</button></form>
          <div class="bp-list" data-role="blueprints"></div>
          <div class="bp-section-heading"><strong>Nodes</strong>${button("add-node", "+ Node", "Add a task to the local draft")}</div><div class="bp-list" data-role="nodes"></div>
        </aside><main class="bp-main"><div class="bp-toolbar"><span data-role="revision">Choose or create a blueprint</span><div class="bp-actions">
          ${button("save", "Save", "Save all draft edits atomically")}${button("discard", "Discard", "Discard local draft edits")}${button("undo", "Undo", "Undo the latest saved design revision")}${button("publish", "Publish", "Publish the saved design; this does not start a run")}</div></div>
          <div class="bp-canvas-wrap"><div class="bp-canvas" tabindex="0" aria-label="Blueprint canvas" title="Drag nodes to save their positions; scroll to zoom"></div><p class="bp-canvas-empty">Choose or create a blueprint to start designing.</p>
            <div class="bp-canvas-tools">${button("zoom-out", "−", "Zoom out")}${button("zoom-in", "+", "Zoom in")}${button("fit", "Fit", "Fit the graph to the viewport")}</div></div>
          <section class="bp-dependencies" aria-label="Dependencies"><strong>Dependencies</strong><form class="bp-edge-form"><label>From<select data-role="edge-from" aria-label="Dependency from" title="Prerequisite node"></select></label><span aria-hidden="true">→</span><label>To<select data-role="edge-to" aria-label="Dependency to" title="Dependent node"></select></label><button type="submit" title="Add a dependency to the draft">Add dependency</button></form><div data-role="edges"></div></section>
        </main><aside class="bp-inspector" aria-label="Design inspector"><nav class="bp-tabs" aria-label="Inspector sections">
          ${button("tab-node", "Definition", "Edit the selected node definition")}${button("tab-execution", "Execution", "Inspect the selected node's saved execution records")}${button("tab-blueprint", "Blueprint", "Edit blueprint title and goal")}${button("tab-workspaces", "Workspaces", "Declare logical workspaces")}</nav>
          ${options.pageMode ? `<section data-panel="conversation"><p class="bp-conversation-status" data-role="conversation-status" role="status" aria-live="polite"></p><div class="bp-conversation-host" data-role="conversation-host" hidden></div></section>` : ""}
          <section data-panel="execution" hidden><p data-role="execution-empty">Select a node to inspect its execution records.</p><section class="bp-execution" data-role="node-execution" aria-label="Node execution" hidden></section></section>
          <section data-panel="node"><p data-role="node-empty">Select a node on the canvas or in the list.</p><fieldset data-role="node-fields" hidden><legend>Node definition</legend><small data-role="node-id"></small>
            ${field("node", "kind", "Node type", "select")}${field("node", "title", "Node title")}${field("node", "goal", "Node goal", "textarea", 'rows="5"')}${field("node", "acceptance", "Acceptance", "textarea", 'rows="4"')}${field("node", "workspace", "Node workspace", "select")}${field("node", "parent", "Parent group", "select")}
            <details><summary>Agent configuration</summary>${field("node", "agent.role", "Agent role")}<label>Agent model<div class="bp-model-input"><input data-scope="node" data-field="agent.model" aria-label="Agent model" placeholder="Inherit project model" autocomplete="off"><select data-role="agent-model-list" aria-label="Choose agent model" title="Choose from available models"><option value="__choose" disabled>Model list</option></select></div></label>${field("node", "agent.effort", "Agent reasoning effort", "select")}<p class="bp-hint" data-role="model-list-hint">Choose a model from the list or enter a custom model ID.</p><p class="bp-hint">Applies to future attempts. Empty model and effort inherit the Supervisor’s current settings.</p></details>
            ${button("delete-node", "Delete node", "Delete this node, remove its dependencies and ungroup its children")}</fieldset></section>
          <section data-panel="blueprint" hidden><fieldset><legend>Blueprint definition</legend>${field("blueprint", "title", "Blueprint title")}${field("blueprint", "goal", "Blueprint goal", "textarea", 'rows="8"')}<p class="bp-hint">Changes stay local until Save. Publishing records a design version and does not execute tasks.</p></fieldset></section>
          <section data-panel="workspaces" hidden><div class="bp-section-heading"><strong>Logical workspaces</strong>${button("add-workspace", "+ Workspace", "Declare a logical workspace in the draft")}</div><p class="bp-hint">Declarations only. Saving does not create directories or worktrees.</p><div class="bp-list" data-role="workspaces"></div><fieldset data-role="workspace-fields" hidden><legend>Workspace declaration</legend><small data-role="workspace-id"></small>
            ${field("workspace", "title", "Workspace title")}${field("workspace", "kind", "Workspace kind", "select")}${field("workspace", "path", "Workspace path", "input", 'placeholder="Optional path"')}${button("delete-workspace", "Delete workspace", "Delete the declaration and reset its node bindings to inherit")}</fieldset></section>
        </aside></div><footer class="bp-footer"><span data-role="draft">No local changes</span><span>Design only · Positions save on drag · No execution</span>${button("rebase", "Rebase draft", "Keep local edits against the latest revision; review before saving")}</footer>`;
      if (options.pageMode) this.configurePage();
      if (options.runtime) {
        this.workbenchMode = "design";
        this.element(".bp-toolbar").insertAdjacentHTML("afterend", `<nav class="bp-workspace-switch" aria-label="Blueprint stages">${button("workspace-design", '<span>1</span> Design blueprint', "Define tasks, dependencies and workspaces")}${button("workspace-execution", '<span>2</span> Manage execution', "Track progress, inspect results and direct workers")}</nav>`);
        this.element(".bp-workspace-switch").insertAdjacentHTML("afterend", '<section class="bp-run-controls" data-role="run-controls" aria-label="Workflow execution"></section>');
        this.element(".bp-canvas-wrap").insertAdjacentHTML("beforebegin", '<section class="bp-execution-overview" data-role="execution-overview" aria-label="Execution overview" hidden></section>');
        this.element('[data-panel="execution"]').insertAdjacentHTML("afterbegin", '<section class="bp-managed-execution" data-role="managed-execution" aria-label="Managed node execution"></section>');
        this.setWorkbenchMode("design");
      }
      const mount = typeof options.mount === "string" ? document.querySelector(options.mount) : options.mount;
      (options.pageMode ? mount || document.querySelector("#blueprint-page-root") || document.body : document.body).append(this.dialog);
      this.toggle = document.querySelector("#blueprint-toggle");
      this.toggleHandler = event => {
        if (!this.options.pageMode && this.options.navigate) {
          event?.preventDefault();
          event?.stopImmediatePropagation();
          return this.options.navigate();
        }
        return this.open();
      };
      this.toggle?.addEventListener("click", this.toggleHandler);
      this.dialog.addEventListener("click", event => this.click(event));
      this.dialog.addEventListener("focusin", event => {
        if (this.embedded(event.target)) return;
        if (this.snapshot && ["node", "blueprint", "workspace"].includes(event.target.dataset.scope)) this.ensureDraft();
      });
      this.dialog.addEventListener("input", event => this.input(event));
      this.dialog.addEventListener("change", event => this.input(event));
      this.role("agent-model-list").addEventListener("change", event => {
        if (event.target.value === "__choose") return;
        const control = this.element('[data-scope="node"][data-field="agent.model"]');
        control.value = event.target.value;
        event.target.value = "__choose";
        control.dispatchEvent(new Event("input", { bubbles: true }));
      });
      this.dialog.addEventListener("submit", event => {
        if (this.embedded(event.target)) return;
        event.preventDefault();
        if (event.target.matches(".bp-project-form")) this.changeProject();
        if (event.target.matches(".bp-create")) this.create();
        if (event.target.matches(".bp-edge-form")) this.addEdge();
      });
      this.dialog.addEventListener("close", () => {
        if (!this.dialog.open && !this.sessionAbort?.signal.aborted) this.disposeView();
      });
      if (options.pageMode) this.projectPickerCleanup = options.bindProjectPicker?.(this.role("project-path"), this.role("project-suggestions"));
      this.showTab(options.pageMode ? "conversation" : "node");
      this.designerState(false, "Choose or create a blueprint session to open its design conversation.");
      this.renderControls();
    }

    configurePage() {
      const navigation = this.element(".bp-navigation");
      const header = this.element(".bp-header");
      const brand = document.createElement("div");
      brand.className = "bp-brand";
      brand.innerHTML = `${icon("graph")}<strong>Blueprint studio</strong>`;
      navigation.prepend(brand, this.element(".bp-modes"));
      const projectPicker = document.createElement("details");
      projectPicker.className = "bp-project-picker";
      projectPicker.innerHTML = '<summary><span class="bp-project-name">Project</span></summary>';
      projectPicker.querySelector("summary").append(this.role("project"));
      projectPicker.append(this.element(".bp-project-form"));
      navigation.querySelector(".bp-modes").after(projectPicker);
      const outline = document.createElement("details");
      outline.className = "bp-outline";
      outline.open = true;
      outline.innerHTML = '<summary>Tasks <span data-role="node-count">0</span></summary>';
      const nodes = this.role("nodes");
      const nodesHeading = nodes.previousElementSibling;
      outline.querySelector("summary").append(this.element('[data-action="add-node"]'));
      nodesHeading.remove();
      outline.append(nodes);
      navigation.append(outline, this.globalControlsHost());
      const toolbar = this.element(".bp-toolbar");
      const heading = document.createElement("div");
      heading.className = "bp-document-heading";
      heading.innerHTML = '<strong data-role="session-title">Untitled blueprint</strong>';
      heading.append(this.role("revision"));
      const navigationToggle = document.createElement("button");
      navigationToggle.type = "button";
      navigationToggle.dataset.action = "toggle-navigation";
      navigationToggle.innerHTML = icon("navigation");
      navigationToggle.title = "Toggle sessions";
      navigationToggle.setAttribute("aria-label", "Toggle sessions");
      toolbar.prepend(navigationToggle, heading);
      toolbar.append(this.element('[data-action="refresh"]'));
      const designer = this.element('[data-action="designer"]');
      designer.textContent = "Design chat";
      toolbar.append(designer);
      toolbar.insertAdjacentHTML("beforeend", button("toggle-details", icon("details"), "Toggle details"));
      this.element('[data-action="toggle-details"]').setAttribute("aria-label", "Toggle details");
      const addTask = document.createElement("button");
      addTask.type = "button";
      addTask.dataset.action = "quick-add";
      addTask.innerHTML = `${icon("plus")}<span>Add task</span>`;
      addTask.title = "Add a task to the draft";
      addTask.setAttribute("aria-label", "Add task");
      toolbar.querySelector(".bp-actions").prepend(addTask);
      const actions = toolbar.querySelector(".bp-actions");
      const more = document.createElement("details");
      more.className = "bp-document-menu";
      more.innerHTML = '<summary aria-label="More blueprint actions" title="More blueprint actions">···</summary>';
      const menu = document.createElement("div");
      menu.className = "bp-document-menu-items";
      for (const action of ["discard", "undo", "publish"]) menu.append(this.element(`[data-action="${action}"]`));
      more.append(menu);
      actions.append(more);
      const inspector = this.element(".bp-inspector");
      const panelHeading = document.createElement("div");
      panelHeading.className = "bp-inspector-heading";
      panelHeading.innerHTML = `<strong data-role="panel-title">Design chat</strong>${button("toggle-inspector", icon("close"), "Close panel")}`;
      inspector.prepend(panelHeading);
      const viewSwitch = document.createElement("nav");
      viewSwitch.className = "bp-view-switch";
      viewSwitch.setAttribute("aria-label", "Workspace panels");
      viewSwitch.innerHTML = `${button("view-agents", "Agents", "Open the session's Blueprint agent and Supervisor conversations")}${button("view-inspector", "Inspector", "Inspect the blueprint and selected node")}`;
      panelHeading.after(viewSwitch);
      const agentHeader = document.createElement("div");
      agentHeader.className = "bp-agent-header";
      agentHeader.innerHTML = `<nav class="bp-agent-switch" aria-label="Session agents">${button("agent-designer", "Blueprint agent", "Design and edit the shared blueprint")}${button("agent-supervisor", "Supervisor", "Coordinate work and inspect progress")}</nav><div class="bp-model-controls" data-role="model-controls" role="group" aria-label="Active agent model settings"></div>`;
      viewSwitch.after(agentHeader);
      const dependencies = this.element(".bp-dependencies");
      dependencies.dataset.panel = "connections";
      dependencies.hidden = true;
      inspector.append(dependencies);
      this.element(".bp-tabs").insertAdjacentHTML("beforeend", button("tab-connections", "Connections", "Edit task dependencies"));
      for (const [tab, name] of [["node", "node"], ["execution", "execution"], ["blueprint", "blueprint"], ["workspaces", "workspaces"], ["connections", "connections"]]) {
        const control = this.element(`[data-action="tab-${tab}"]`);
        control.setAttribute("aria-label", control.textContent);
        control.innerHTML = `${icon(name)}<span>${control.textContent}</span>`;
      }
      const empty = document.createElement("div");
      empty.className = "bp-canvas-empty";
      this.element(".bp-canvas-empty").replaceWith(empty);
      const footer = this.element(".bp-footer");
      footer.querySelector("span:last-of-type").textContent = "Design only";
      this.element(".bp-main").append(footer);
      this.decorateAction("new-blueprint", "plus", "New session");
      this.decorateAction("add-node", "plus", "Add task");
      this.decorateAction("refresh", "refresh", "Refresh blueprints");
      this.decorateAction("designer", "chat", "Design chat", true);
      panelHeading.querySelector("button").setAttribute("aria-label", "Close panel");
      header.remove();
      this.setNavigation(!window.matchMedia("(max-width: 1000px)").matches);
      this.setInspector(false);
      this.mobileMedia = window.matchMedia("(max-width: 740px)");
      this.mobileHandler = event => {
        if (event.matches) { this.setNavigation(false); this.setInspector(false); }
      };
      this.mobileMedia.addEventListener("change", this.mobileHandler);
    }

    decorateAction(action, symbol, label, text = false) {
      const control = this.element(`[data-action="${action}"]`);
      control.innerHTML = `${icon(symbol)}${text ? `<span>${label}</span>` : ""}`;
      control.setAttribute("aria-label", label);
      control.title = label;
    }

    setNavigation(open) {
      if (!this.options.pageMode) return;
      this.dialog.classList.toggle("bp-navigation-collapsed", !open);
      const navigation = this.element(".bp-navigation");
      navigation.inert = !open;
      navigation.setAttribute("aria-hidden", String(!open));
      this.element('[data-action="toggle-navigation"]').setAttribute("aria-expanded", String(open));
      if (open && window.matchMedia("(max-width: 740px)").matches) this.setInspector(false);
    }

    setInspector(open) {
      if (!this.options.pageMode) return;
      this.dialog.classList.toggle("bp-inspector-collapsed", !open);
      const inspector = this.element(".bp-inspector");
      inspector.inert = !open;
      inspector.setAttribute("aria-hidden", String(!open));
      this.element('[data-action="designer"]').setAttribute("aria-expanded", String(open && this.tab === "conversation"));
      this.element('[data-action="toggle-details"]').setAttribute("aria-expanded", String(open));
      if (open && window.matchMedia("(max-width: 740px)").matches) this.setNavigation(false);
    }

    element(selector) { return this.dialog.querySelector(selector); }
    role(name) { return this.element(`[data-role="${name}"]`); }
    conversationHost() { return this.role("conversation-host"); }
    modelControlsHost() { return this.role("model-controls"); }
    globalControlsHost() { return this.role("global-controls"); }
    embedded(target) { return Boolean(this.conversationHost()?.contains(target) || this.modelControlsHost()?.contains(target) || this.globalControlsHost()?.contains(target) || this.sharedSidebar?.contains(target)); }

    refreshModels() { this.renderEditors(); }

    availableModels() { return (this.options.models?.() || []).filter(model => !model.hidden); }

    useSessionSidebar(sidebar) {
      const navigation = this.element(".bp-navigation");
      const legacy = document.createElement("div");
      legacy.hidden = true;
      legacy.append(...navigation.childNodes);
      navigation.append(legacy, sidebar);
      navigation.classList.add("bp-shared-navigation");
      this.sharedSidebar = sidebar;
      sidebar.querySelector(".brand-copy > span").textContent = "BLUEPRINT WORKSPACE";
      this.element(".bp-footer span:last-of-type").textContent = "Blueprint session";
      this.decorateAction("designer", "chat", "Agents", true);
      const agentButton = this.element('[data-action="designer"]');
      agentButton.innerHTML = `${icon("blueprint")}<span>Blueprint agent</span>`;
      agentButton.setAttribute("aria-label", "Talk to Blueprint agent");
      agentButton.title = "Design tasks together with the Blueprint agent";
      agentButton.insertAdjacentHTML("afterend", button("open-supervisor", `${icon("execution")}<span>Supervisor</span>`, "Talk to Supervisor"));
      this.element(".bp-document-menu-items").insertAdjacentHTML("beforeend", `${button("export-blueprint", "Export blueprint", "Download the current blueprint definition")}${button("import-blueprint", "Import into new session", "Import a blueprint into a project directory")}`);
      this.element('[data-action="export-blueprint"]').disabled = !this.snapshot;
    }

    renderAgentRole() {
      const role = this.conversationRole || "designer";
      for (const control of this.dialog.querySelectorAll(".bp-agent-switch button")) control.setAttribute("aria-pressed", String(control.dataset.action === `agent-${role}`));
      if (this.options.pageMode && this.tab === "conversation") this.role("panel-title").textContent = role === "supervisor" ? "Supervisor" : "Blueprint agent";
      const header = this.element(".bp-agent-header");
      if (header) {
        let description = header.querySelector(".bp-agent-description");
        if (!description) { description = document.createElement("p"); description.className = "bp-agent-description"; header.append(description); }
        description.textContent = role === "supervisor" ? "Coordinate execution, investigate blockers and direct an existing worker. You retain control of approvals and changes." : "Build and revise the task graph together. Define what each worker should do before execution starts.";
      }
    }

    setWorkbenchMode(mode) {
      this.workbenchMode = mode;
      this.dialog.dataset.workbench = mode;
      for (const control of this.dialog.querySelectorAll(".bp-workspace-switch button")) control.setAttribute("aria-pressed", String(control.dataset.action === `workspace-${mode}`));
      if (this.role("execution-overview")) this.role("execution-overview").hidden = mode !== "execution";
      this.element(".bp-footer span:last-of-type").textContent = mode === "execution" ? "Execution follows the saved plan" : "Design tasks before starting execution";
      if (mode === "execution") this.renderRun();
      requestAnimationFrame(() => { if (this.cy) { this.cy.resize(); this.fitCanvas(); } });
    }

    executionReason(node, state) {
      if (state?.message) return state.message;
      if (state?.status === "waiting_approval") return "Review the evidence and approve or request changes.";
      if (state?.status === "running") return "The worker is executing this task. Open its conversation to inspect or intervene.";
      if (state?.status === "done") return state.summary || "The task has completed.";
      const pending = (this.snapshot?.edges || []).filter(edge => edge.to === node.id).map(edge => this.run?.nodes.find(source => source.id === edge.from)).filter(source => source?.status !== "done");
      if (pending.length) return `Waiting for ${pending.map(source => this.snapshot?.nodes.find(item => item.id === source?.id)?.title || source?.id || "prerequisite").join(", ")}.`;
      return this.run?.status === "paused" ? "Dispatch is paused." : this.run ? "Waiting for dispatch." : "Save the blueprint, then start a run.";
    }

    async openAgent(role) {
      if (!this.snapshot || !this.connected || this.switchingAgent) return;
      this.switchingAgent = true;
      this.conversationRole = role;
      this.showTab("conversation");
      this.renderAgentRole();
      this.renderControls();
      try { await this.openDesigner(); }
      finally { this.switchingAgent = false; this.renderControls(); }
    }

    designerState(ready, message) {
      const host = this.conversationHost();
      if (!host) return;
      host.hidden = !ready;
      host.inert = !ready;
      const status = this.role("conversation-status");
      status.textContent = message ?? (ready ? "" : "Loading design conversation…");
      status.hidden = !status.textContent;
      this.element('[data-panel="conversation"]').setAttribute("aria-busy", String(!ready && !message));
    }

    async changeProject() {
      const path = this.role("project-path").value.trim();
      if (!path || !this.options.changeProject || this.changingProject) return;
      this.changingProject = true;
      const submit = this.element('.bp-project-form button[type="submit"]');
      submit.disabled = true;
      try { await this.options.changeProject(path); }
      catch (error) { if (!this.destroyed) this.report(error); }
      finally { this.changingProject = false; submit.disabled = false; }
    }

    queueConversation(callback, scope = this.scope()) {
      const pending = this.conversationQueue.then(async () => {
        if (!this.current(scope)) return;
        try { await callback(); }
        catch (error) {
          if (this.current(scope)) {
            this.designerState(false, `${error.message || error} Retry Design conversation.`);
            this.report(error);
          }
        }
      });
      this.conversationQueue = pending.catch(() => {});
      return pending;
    }

    selectionChanged() {
      if (!this.pendingSelection || !this.snapshot) return;
      this.pendingSelection = false;
      const snapshot = clone(this.snapshot);
      const scope = this.scope();
      return this.queueConversation(async () => {
        if (!this.options.onSelect) {
          this.designerState(false, "Open Design conversation for this blueprint session.");
          return;
        }
        await this.options.onSelect(snapshot, this.conversationRole || "designer");
      }, scope);
    }
    get draft() { return this.drafts.get(this.id); }
    changes() { return draftChanges(this.draft); }
    model() { return this.snapshot ? overlay(this.snapshot, this.changes()) : null; }

    scope(selected = true) {
      return { generation: this.generation, selection: selected ? this.selection : null, signal: (selected ? this.selectionAbort : this.sessionAbort)?.signal };
    }

    current(scope) {
      return this.dialog.open && !scope.signal?.aborted && scope.generation === this.generation && (scope.selection == null || scope.selection === this.selection);
    }

    request(request, scope = this.scope()) {
      if (!this.current(scope)) return Promise.reject(abortError());
      return new Promise((resolve, reject) => {
        const abort = () => reject(abortError());
        scope.signal?.addEventListener("abort", abort, { once: true });
        Promise.resolve().then(() => {
          if (!this.current(scope)) throw abortError();
          return this.options.api("workflow", { request }).then(response => response.result);
        }).then(result => {
          if (!this.current(scope)) throw abortError();
          resolve(result);
        }).catch(reject).finally(() => scope.signal?.removeEventListener("abort", abort));
      });
    }

    connection(connected) {
      const changed = this.connected !== Boolean(connected);
      this.connected = Boolean(connected);
      if (!connected) {
        this.runBusy = false;
        this.stopSync(false);
        this.connectionEpoch += 1;
        this.subscriptionQueue = Promise.resolve();
        this.generation += 1;
        this.sessionAbort?.abort();
        this.selectionAbort?.abort();
        this.busy = false;
        this.positionBusy = false;
        this.reading = 0;
      }
      if (!this.dialog.open) return;
      if (!connected) this.message("Disconnected. Local drafts are kept; reconnect to synchronize.");
      else if (changed || !this.subscription) {
        this.sessionAbort = new AbortController();
        this.selectionAbort = new AbortController();
        this.message("");
        this.startSync();
        this.flushPositions();
      }
      this.renderControls();
    }

    subscriptionRequest(request, subscription) {
      const pending = this.subscriptionQueue.then(() => {
        if (!this.connected || subscription.epoch !== this.connectionEpoch) return;
        if (request.action === "subscribe") {
          if (subscription.cancelled) return;
          subscription.started = true;
        } else if (!subscription.started) return;
        return this.options.api("workflow", { request }).then(response => response.result);
      });
      this.subscriptionQueue = pending.catch(() => {});
      return pending;
    }

    startSync() {
      if (!this.dialog.open || !this.project || !this.connected || this.subscription) return;
      this.subscription = { epoch: this.connectionEpoch, project: this.project, cancelled: false, started: false, subscribed: false };
      return this.poll();
    }

    stopSync(unsubscribe = true) {
      clearTimeout(this.timer);
      clearTimeout(this.updateTimer);
      this.updateTimer = null;
      this.pendingUpdate = false;
      this.resyncRequired = false;
      this.polling = false;
      this.refreshing = false;
      this.syncing = false;
      const subscription = this.subscription;
      this.subscription = null;
      if (!subscription) return;
      subscription.cancelled = true;
      if (unsubscribe && this.connected) this.subscriptionRequest({ action: "unsubscribe" }, subscription).catch(() => {});
    }

    updated(params) {
      if (!this.dialog.open || !this.connected || params?.project !== this.project) return;
      this.pendingUpdate = true;
      this.resyncRequired ||= Boolean(params.resyncRequired || params.id == null);
      this.scheduleUpdate();
    }

    scheduleUpdate() {
      if (!this.pendingUpdate || !this.dialog.open || !this.connected || this.updateTimer != null || this.syncing || this.refreshing || this.reading || this.busy || this.positionBusy) return;
      const scope = this.scope(false);
      this.updateTimer = setTimeout(() => {
        this.updateTimer = null;
        if (this.current(scope)) this.refresh();
      }, 0);
    }

    async open(force = false) {
      if (!this.options.pageMode && this.options.navigate) return this.options.navigate();
      if (this.destroyed) return;
      if (force) this.close();
      if (this.dialog.open) return;
      const project = this.options.project();
      if (!project && !this.options.pageMode) { this.options.onError?.(new Error("Choose a project directory before opening blueprints.")); return; }
      this.project = project;
      this.generation += 1;
      this.sessionAbort = new AbortController();
      this.selectionAbort = new AbortController();
      this.role("project").textContent = project || "No project selected";
      if (this.options.pageMode) {
        this.role("project-path").value = project || "";
        this.role("project").title = project || "Choose a project directory";
        this.element(".bp-project-picker").open = !project;
        this.dialog.open = true;
        this.showTab("conversation");
        this.setInspector(false);
        this.designerState(false, "Choose or create a blueprint session to open its design conversation.");
      } else this.dialog.showModal();
      this.themeObserver = new MutationObserver(() => this.styleCanvas());
      this.themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
      this.resizeObserver = new ResizeObserver(() => this.cy?.resize());
      this.resizeObserver.observe(this.element(".bp-canvas"));
      this.id = null;
      this.initialId = this.options.initialId || null;
      this.initialMissing = false;
      this.pendingSelection = false;
      this.snapshot = null;
      this.runBusy = false;
      this.run = null;
      this.nodeRuntime = null;
      this.selected = null;
      this.workspace = null;
      this.renderAll();
      this.message("");
      if (!project) { this.message("Choose a project directory to load blueprint sessions."); return; }
      if (!this.connected) this.message("Disconnected. Reconnect to load blueprints.");
      await this.startSync();
    }

    close() {
      if (this.dialog.open) {
        if (this.options.pageMode) this.dialog.open = false;
        else this.dialog.close();
        this.disposeView();
      }
    }

    reopen() { return this.open(true); }

    disposeView() {
      this.stopSync();
      this.generation += 1;
      this.selection += 1;
      this.sessionAbort?.abort();
      this.selectionAbort?.abort();
      this.themeObserver?.disconnect();
      this.resizeObserver?.disconnect();
      this.cy?.destroy();
      this.cy = null;
      this.positions.clear();
      this.summaries = [];
      this.busy = false;
      this.positionBusy = false;
      this.reading = 0;
      this.pendingSelection = false;
      this.designerState(false, "Blueprint workspace closed.");
    }

    destroy() {
      this.close();
      this.disposeView();
      this.destroyed = true;
      this.toggle?.removeEventListener("click", this.toggleHandler);
      this.mobileMedia?.removeEventListener("change", this.mobileHandler);
      if (typeof this.projectPickerCleanup === "function") this.projectPickerCleanup();
      this.dialog.remove();
      this.drafts.clear();
    }

    async poll() {
      if (!this.dialog.open || !this.connected || this.polling || !this.subscription) return;
      clearTimeout(this.timer);
      const scope = this.scope(false);
      const subscription = this.subscription;
      this.polling = true;
      try {
        if (!subscription.subscribed) {
          this.syncing = true;
          try {
            const result = await this.subscriptionRequest({ action: "subscribe", project: subscription.project }, subscription);
            if (!this.current(scope) || this.subscription !== subscription) return;
            subscription.subscribed = result?.subscribed === true;
          } catch (error) {
            if (!this.current(scope) || this.subscription !== subscription) return;
          }
          this.syncing = false;
        }
        if (!document.hidden || this.pendingUpdate) await this.refresh();
      }
      finally {
        if (this.current(scope) && this.subscription === subscription) {
          this.syncing = false;
          this.polling = false;
          if (this.connected) this.timer = setTimeout(() => this.poll(), subscription.subscribed ? 30000 : this.pollInterval);
          this.scheduleUpdate();
        }
      }
    }

    async refresh() {
      if (!this.dialog.open || !this.connected) return;
      if (this.options.project() !== this.project) {
        this.close();
        return this.open();
      }
      if (this.syncing || this.refreshing || this.reading || this.busy || this.positionBusy) { this.pendingUpdate = true; return; }
      clearTimeout(this.updateTimer);
      this.updateTimer = null;
      const resyncRequired = this.resyncRequired;
      this.pendingUpdate = false;
      this.resyncRequired = false;
      this.refreshing = true;
      const scope = this.scope(false);
      const ticket = this.refreshTicket = (this.refreshTicket || 0) + 1;
      try {
        const result = await this.request({ action: "list", project: this.project }, scope);
        if (!this.current(scope) || ticket !== this.refreshTicket) return;
        this.summaries = result.blueprints;
        this.renderLists();
        if (!this.id && this.initialId) {
          if (this.summaries.some(blueprint => blueprint.id === this.initialId)) await this.select(this.initialId);
          else {
            const message = `Blueprint session "${this.initialId}" was not found in this project. Choose a session or open its project.`;
            this.designerState(false, message);
            if (!this.initialMissing) { this.initialMissing = true; this.report(new Error(message)); }
          }
        }
        else if (!this.id && this.summaries.length && !this.options.sessionNavigation) await this.select(this.summaries[0].id);
        else {
          const summary = this.summaries.find(blueprint => blueprint.id === this.id);
          if (summary && (!this.snapshot || resyncRequired || summary.revision > this.snapshot.revision)) await this.read();
        }
        if (this.id && this.options.runtime) await this.readRun();
      } catch (error) { if (this.current(scope)) this.report(error); }
      finally {
        if (this.current(scope)) { this.refreshing = false; this.scheduleUpdate(); }
      }
    }

    async select(id, snapshot) {
      if (!this.dialog.open || !this.connected) return;
      if (this.id === id && (this.snapshot || this.reading)) return;
      const changed = this.id !== id;
      this.selection += 1;
      this.selectionAbort?.abort();
      this.selectionAbort = new AbortController();
      this.id = id;
      this.conversationRole = "designer";
      this.initialId = null;
      this.pendingSelection = true;
      this.snapshot = null;
      this.run = null;
      this.nodeRuntime = null;
      this.runBusy = false;
      this.selected = this.draft?.selected || null;
      this.workspace = null;
      this.positions.clear();
      this.busy = false;
      this.positionBusy = false;
      this.reading = 0;
      this.cy?.destroy();
      this.cy = null;
      this.message("");
      if (this.options.pageMode) {
        this.showTab("conversation");
        this.designerState(false);
      }
      const scope = this.scope();
      if (changed) {
        try { this.options.onSelectionChange?.(id); }
        catch (error) { if (this.current(scope)) this.report(error); }
      }
      if (!this.current(scope)) return;
      this.renderAll();
      if (snapshot) this.accept(snapshot);
      else await this.read();
      if (this.options.runtime) await this.readRun();
      this.scheduleUpdate();
    }

    async read() {
      const scope = this.scope();
      this.reading += 1;
      try {
        const result = await this.request({ action: "read", id: this.id }, scope);
        if (this.current(scope)) this.accept(result.blueprint);
      } catch (error) {
        if (this.current(scope)) {
          this.designerState(false, `${error.message || error} Refresh to retry loading this session.`);
          this.report(error);
        }
      }
      finally {
        if (this.current(scope)) { this.reading -= 1; this.scheduleUpdate(); }
      }
    }

    async readRun() {
      if (!this.options.runtime || !this.id || !this.connected) return;
      const scope = this.scope();
      const selected = this.selected;
      const ticket = this.runReadTicket = (this.runReadTicket || 0) + 1;
      try {
        const result = await this.request({ action: "run_read", blueprint_id: this.id }, scope);
        if (!this.current(scope) || ticket !== this.runReadTicket) return;
        const changed = !same(this.run?.nodes?.map(node => [node.id, node.status]), result?.run?.nodes?.map(node => [node.id, node.status]));
        this.run = result?.run || null;
        if (selected && this.run) {
          const detail = await this.request({ action: "run_read", id: this.run.id, node_id: selected }, scope);
          if (!this.current(scope) || this.selected !== selected || ticket !== this.runReadTicket) return;
          this.nodeRuntime = detail.run;
        } else this.nodeRuntime = null;
        this.renderRun();
        if (changed) this.renderCanvas();
      } catch (error) { if (this.current(scope)) this.report(error); }
    }

    async runAction(action) {
      if (this.runBusy || !this.connected || !this.snapshot) return;
      const scope = this.scope();
      const nodeId = this.selected;
      const nodeRuntime = this.nodeRuntime;
      const runId = this.run?.id;
      this.runBusy = true;
      this.renderRun();
      try {
        if (["run-resume", "run-retry"].includes(action) && this.options.ensureSupervisor) {
          const tab = this.tab;
          const supervisor = await this.options.ensureSupervisor(clone(this.snapshot));
          if (!this.current(scope)) return;
          this.showTab(tab);
          if (supervisor !== this.run?.supervisor_thread_id) throw new Error("The run's original Supervisor is unavailable. Cancel this run before starting with a replacement Supervisor.");
        }
        if (action === "run-start") {
          if (this.changes().length) throw new Error("Save or discard your draft before starting execution.");
          const supervisor = await this.options.ensureSupervisor?.(clone(this.snapshot));
          if (!this.current(scope)) return;
          if (!supervisor) throw new Error("Open the Supervisor before starting execution.");
          await this.request({ action: "run_start", id: this.id, supervisor_thread_id: supervisor }, scope);
        } else if (action === "run-approve" || action === "run-reject") {
          const note = this.role("gate-note")?.value || "";
          await this.request({ action: "run_gate_decide", id: runId, node_id: nodeId, review_key: nodeRuntime?.runtime?.review_key, decision: action === "run-approve" ? "approved" : "rejected", note }, scope);
        } else if (action === "run-steer") {
          const input = this.role("worker-intervention");
          const text = input?.value || "";
          await this.request({ action: "run_steer", id: runId, attempt_id: nodeRuntime?.runtime?.attempt_id, text }, scope);
          if (this.current(scope) && input?.isConnected && input.value === text) input.value = "";
        } else if (action === "run-reconcile") {
          if (this.changes().length) throw new Error("Save the revised definition first.");
          await this.request({ action: "run_reconcile", id: runId }, scope);
        } else {
          await this.request({ action: "run_control", id: runId, control: action.slice(4), ...(nodeId ? { node_id: nodeId } : {}) }, scope);
        }
        if (this.current(scope)) await this.readRun();
        if (action === "run-start" && this.current(scope)) this.setWorkbenchMode("execution");
      } catch (error) { if (this.current(scope)) this.report(error); }
      finally { if (this.current(scope)) { this.runBusy = false; this.renderRun(); } }
    }

    renderRun() {
      if (!this.options.runtime) return;
      const controls = this.role("run-controls");
      const run = this.run;
      const ended = !run || ["completed", "cancelled"].includes(run.status);
      const tasks = (this.snapshot?.nodes || []).filter(node => node.kind !== "group");
      const completed = run?.nodes.filter(node => node.status === "done").length || 0;
      const total = run?.nodes.length || tasks.length;
      const needsReview = run?.nodes.some(node => node.status === "waiting_approval");
      const controlMarkup = `<div class="bp-run-heading"><span class="bp-section-label">EXECUTION</span><strong>${escape(needsReview ? "Waiting for your review" : run ? readableName(run.status) : "Ready when you are")}</strong>${run ? `<small>${completed} of ${total} nodes completed · Cycle ${run.cycle} · ${run.total_tokens.toLocaleString()} / ${run.policy.token_budget.toLocaleString()} tokens</small>` : '<small>Define the blueprint with its agent, then let the runtime dispatch each task.</small>'}${run?.reason ? `<small>${escape(readableName(run.reason))}</small>` : ""}</div><div class="bp-actions">${ended ? button("run-start", run ? "New run" : "Start run") : `${button(run.status === "running" ? "run-pause" : "run-resume", run.status === "running" ? "Pause dispatch" : "Resume")}${button("run-cancel", "Cancel run")}${run.definition_changed ? button("run-reconcile", "Apply saved plan", "Stop affected attempts and apply the saved definition; then resume") : ""}`}</div>${run ? `<progress max="${Math.max(1, total)}" value="${completed}" aria-label="Completed workflow nodes"></progress>` : ""}`;
      if (controls.innerHTML !== controlMarkup) controls.innerHTML = controlMarkup;
      for (const control of controls.querySelectorAll("button")) control.disabled = this.runBusy || !this.connected || !this.snapshot;
      const overview = this.role("execution-overview");
      if (overview) {
        const filter = this.executionFilter || "all";
        const activeStatuses = ["running", "starting", "queued", "cancel_requested"];
        const attentionStatuses = ["waiting_approval", "rejected", "failed", "blocked", "needs_review", "recovery_required"];
        const rows = tasks.map(node => ({ node, state: run?.nodes.find(state => state.id === node.id) }));
        const filtered = rows.filter(({ state }) => filter === "all" || (filter === "active" ? activeStatuses : attentionStatuses).includes(state?.status));
        const visibleRows = filtered.slice(0, this.executionVisibleLimit || 60);
        const taskRows = visibleRows.map(({ node, state }) => `<button type="button" class="bp-run-task" data-node="${escape(node.id)}" aria-pressed="${node.id === this.selected}"><span class="bp-task-kind">${icon(node.kind === "gate" ? "execution" : "node")}</span><span class="bp-task-copy"><strong>${escape(node.title)}</strong><small>${escape(this.executionReason(node, state))}</small></span>${statusBadge(state?.status)}</button>`).join("") || '<p class="bp-overview-empty">No tasks in this view.</p>';
        const markup = `<header class="bp-overview-heading"><div><h2>Execution overview</h2><p>Choose a task to inspect its result, follow its conversation or direct the next step.</p></div><div class="bp-task-filters" role="group" aria-label="Filter execution tasks">${[["all", `All tasks · ${rows.length}`], ["active", `Working · ${rows.filter(({ state }) => activeStatuses.includes(state?.status)).length}`], ["attention", `Needs attention · ${rows.filter(({ state }) => attentionStatuses.includes(state?.status)).length}`]].map(([value, label]) => `<button type="button" data-execution-filter="${value}" aria-pressed="${filter === value}">${escape(label)}</button>`).join("")}</div></header><div class="bp-run-task-list">${taskRows}${filtered.length > visibleRows.length ? button("execution-more", `Show more tasks · ${filtered.length - visibleRows.length} remaining`) : ""}</div>`;
        if (overview.markup !== markup) { const scroll = overview.scrollTop; overview.innerHTML = markup; overview.markup = markup; overview.scrollTop = scroll; }
      }
      this.options.onRuntimeUpdate?.();
      const root = this.role("managed-execution");
      const detail = this.nodeRuntime;
      if (!detail || detail.node?.id !== this.selected) {
        root.innerHTML = !this.run ? "" : this.selected ? '<div class="bp-execution-loading" role="status">Loading this node’s execution…</div>' : '<div class="bp-execution-loading"><h3>Choose a task</h3><p>Select a node on the graph or in the execution overview to inspect its work.</p></div>';
        root.runtimeKey = null;
        return;
      }
      this.role("node-execution").hidden = true;
      const key = JSON.stringify([detail.node, detail.runtime, detail.inputs, detail.attempts, this.connected]);
      if (root.runtimeKey !== key) {
        const focused = root.contains(document.activeElement) ? document.activeElement.dataset.role : null;
        const caret = focused ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
        const panel = this.element('[data-panel="execution"]');
        const scroll = panel.scrollTop;
        const sameNode = root.dataset.nodeId === this.selected && root.dataset.runId === this.run?.id;
        const text = sameNode ? this.role("worker-intervention")?.value || "" : "";
        const note = sameNode ? this.role("gate-note")?.value || "" : "";
        const question = sameNode ? this.role("supervisor-question")?.value || "" : "";
        const opened = new Set([...root.querySelectorAll("details[open]")].map(element => element.dataset.attempt || element.dataset.executionSection));
        const state = detail.runtime || {};
        const latest = detail.attempts?.find(attempt => attempt.id === state.attempt_id);
        const node = detail.node;
        const attempts = detail.attempts || [];
        const workspace = latest?.workspace_path || this.snapshot?.workspaces.find(workspace => workspace.id === node.workspace)?.path || this.project;
        root.innerHTML = `<header class="bp-node-runtime-heading"><span class="bp-section-label">${node.kind === "gate" ? "HUMAN REVIEW" : "TASK EXECUTION"}</span><h3>${escape(node.title || node.id)}</h3>${statusBadge(state.status)}<p>${escape(this.executionReason(node, state))}</p></header>
          ${node.goal ? `<section class="bp-node-contract"><h4>Task</h4><p>${escape(node.goal)}</p></section>` : ""}
          ${latest?.thread_id ? `<section class="bp-node-conversation-entry"><button type="button" class="bp-primary-action" data-managed-worker="${escape(latest.thread_id)}" data-managed-running="${latest.status === "running"}">${icon("chat")}<span>Open node conversation</span></button><p>Read the full history, send instructions or continue completed work. Use <code>/btw</code> for a temporary question.</p></section>` : ""}
          ${node.kind === "task" ? `<dl class="bp-node-facts"><div><dt>Working directory</dt><dd>${escape(workspace || "Project directory")}</dd></div><div><dt>Model</dt><dd>${escape(node.agent?.model || "Inherits Supervisor")}${node.agent?.effort ? ` · ${escape(node.agent.effort)}` : ""}</dd></div><div><dt>Work attempts</dt><dd>${attempts.filter(attempt => attempt.conversation?.mode !== "question").length}</dd></div></dl>` : ""}
          ${state.decision ? `<section class="bp-result-card bp-review-receipt"><h4>Your review</h4><strong>${state.decision.decision === "approved" ? "Approved" : "Changes requested"}</strong>${state.decision.note ? `<p>${escape(state.decision.note)}</p>` : ""}</section>` : ""}
          ${state.status === "waiting_approval" ? `<section class="bp-gate-review"><h4>Human review required</h4><p>Approve the evidence below to release downstream tasks, or reject it with the changes you need.</p><div class="bp-acceptance"><strong>Acceptance criteria</strong><p>${escape(node.acceptance || "Review the completed prerequisite results.")}</p></div><label>Review note<textarea data-role="gate-note" rows="3" placeholder="Describe missing evidence or the changes you require"></textarea></label><div class="bp-actions">${button("run-approve", "Approve")}${button("run-reject", "Reject")}</div></section>` : ""}
          ${latest?.report ? reportCard(latest.report) : latest?.error ? `<section class="bp-result-card bp-runtime-error"><h4>What needs attention</h4><p>${escape(latest.error)}</p></section>` : ""}
          ${detail.inputs?.length ? `<section class="bp-prerequisite-results"><h4>Prerequisite results</h4>${detail.inputs.map(input => reportCard(input.report, this.snapshot?.nodes.find(node => node.id === input.node_id)?.title || input.node_id)).join("")}</section>` : ""}
          ${latest?.status === "running" ? `<details class="bp-direct-control" data-execution-section="intervene"><summary>Send instructions to this worker</summary><p>These instructions join the active task and are saved in its conversation.</p><label>Instructions<textarea data-role="worker-intervention" rows="3" placeholder="Describe the adjustment for this task"></textarea></label>${button("run-steer", "Send intervention")}${button("run-stop", "Stop node")}</details>` : ""}
          ${node.kind === "task" ? `<details class="bp-direct-control" data-execution-section="retry"><summary>Retry and recovery</summary><p>Preserve unrelated completed work. Retrying this task also rechecks its affected dependants.</p>${button("run-retry", state.status === "recovery_required" ? "Acknowledge effects and retry" : "Retry node and dependants")}</details>` : ""}
          ${attempts.length ? `<section class="bp-attempt-history"><h4>Activity & attempts <span>${attempts.length}</span></h4>${attempts.slice().reverse().map((attempt, index) => `<details data-attempt="${escape(attempt.id)}"><summary><span>${attempt.conversation?.mode === "question" ? "Saved discussion" : `Work attempt ${attempts.slice(0, attempts.length - index).filter(attempt => attempt.conversation?.mode !== "question").length}`}</span>${statusBadge(attempt.status)}</summary><p>${escape(attempt.error || attempt.report?.summary || attempt.conversation?.answer || "Waiting for the worker’s result.")}</p>${attempt.report ? reportCard(attempt.report, "Reported outcome") : ""}<button type="button" data-managed-worker="${escape(attempt.thread_id)}" data-managed-running="${attempt.status === "running"}">View attempt conversation</button>${(attempt.interventions || []).map(message => `<div class="bp-intervention-receipt"><small>${escape(readableName(message.delivery))} · ${escape(readableName(message.actor))}</small><p>${escape(message.text)}</p>${message.reason ? `<small>${escape(message.reason)}</small>` : ""}</div>`).join("")}<details class="bp-technical-record"><summary>Technical details</summary><dl><dt>Attempt</dt><dd>${escape(attempt.id)}</dd><dt>Worker</dt><dd>${escape(attempt.thread_id)}</dd><dt>Working directory</dt><dd>${escape(attempt.workspace_path || workspace)}</dd></dl></details></details>`).join("")}</section>` : ""}
          ${this.options.askSupervisor ? `<section class="bp-supervisor-control"><h4>Coordinate with Supervisor</h4><p>Ask for an explanation or delegate an intervention. The Supervisor can contact this worker and manage affected tasks.</p><label>Message to Supervisor<textarea data-role="supervisor-question" rows="3" placeholder="Explain what you want to understand or change"></textarea></label>${button("ask-supervisor", "Send to Supervisor")}</section>` : ""}`;
        const questionInput = this.role("supervisor-question");
        if (questionInput) questionInput.value = question;
        const input = this.role("worker-intervention");
        if (input) input.value = text;
        const noteInput = this.role("gate-note");
        if (noteInput) noteInput.value = note;
        for (const technical of root.querySelectorAll(".bp-technical-record")) technical.dataset.executionSection = `technical-${technical.closest("[data-attempt]").dataset.attempt}`;
        for (const element of root.querySelectorAll("details[data-attempt], details[data-execution-section]")) element.open = opened.has(element.dataset.attempt || element.dataset.executionSection);
        root.runtimeKey = key;
        root.dataset.nodeId = this.selected;
        root.dataset.runId = this.run?.id || "";
        if (focused && this.role(focused)) {
          this.role(focused).focus({ preventScroll: true });
          if (caret) this.role(focused).setSelectionRange(...caret);
        }
        panel.scrollTop = scroll;
      }
      for (const control of root.querySelectorAll("button")) control.disabled = this.runBusy || !this.connected || ended;
      for (const control of root.querySelectorAll("[data-managed-worker]")) control.disabled = !this.connected;
      const supervisorControl = root.querySelector('[data-action="ask-supervisor"]');
      if (supervisorControl) supervisorControl.disabled = this.runBusy || !this.connected;
    }

    accept(snapshot) {
      if (snapshot.id !== this.id || this.snapshot && snapshot.revision < this.snapshot.revision) return;
      this.snapshot = clone(snapshot);
      const summary = this.summaries.find(blueprint => blueprint.id === snapshot.id);
      const { id, title, project, revision, published_revision, updated_at } = snapshot;
      const nextSummary = { id, title, project, revision, published_revision, updated_at };
      if (summary) Object.assign(summary, nextSummary);
      else this.summaries.unshift(nextSummary);
      const changes = this.changes();
      if (changes.length && !changes.some(operation => operation.op === "update_node" && !snapshot.nodes.some(node => node.id === operation.id)) && !operations(snapshot, overlay(snapshot, changes)).length) this.drafts.delete(this.id);
      if (this.draft && this.draft.base.revision < snapshot.revision && this.changes().length && !this.draft.conflict) this.message("A newer revision is available. Your draft and its original editing revision are kept.");
      if (this.draft?.conflict && !this.element(".bp-status").textContent) this.message("This draft has a conflict. Your local edits are kept; review and rebase before saving.");
      this.renderAll();
      this.selectionChanged();
    }

    ensureDraft() {
      if (!this.snapshot) return null;
      if (!this.draft) this.drafts.set(this.id, { base: clone(this.snapshot), model: clone(this.snapshot), selected: this.selected });
      return this.draft;
    }

    edit(change) {
      if (!this.snapshot || this.busy) return;
      const draft = this.ensureDraft();
      change(draft.model);
      draft.cachedChanges = null;
      this.renderAll();
    }

    input(event) {
      if (this.embedded(event.target)) return;
      const { scope, field: name } = event.target.dataset;
      if (!name || !this.snapshot || this.busy) return;
      if (!["node", "blueprint", "workspace"].includes(scope)) return;
      const draft = this.ensureDraft();
      const target = scope === "node" ? draft.model.nodes.find(node => node.id === this.selected)
        : scope === "workspace" ? draft.model.workspaces.find(workspace => workspace.id === this.workspace) : draft.model;
      if (!target) return;
      if (scope === "node" && name.startsWith("agent.")) {
        const property = name.slice(6);
        target.agent ||= {};
        if (event.target.value) target.agent[property] = event.target.value;
        else delete target.agent[property];
      } else target[name] = ["workspace", "parent", "path"].includes(name) ? event.target.value || null : event.target.value;
      draft.cachedChanges = null;
      if (name === "agent.model") this.renderEditors();
      if (name === "goal" || name === "acceptance" || name.startsWith("agent.")) this.renderControls();
      else this.renderAll();
    }

    click(event) {
      if (this.embedded(event.target)) return;
      if (this.options.pageMode && !event.target.closest(".bp-document-menu")) this.element(".bp-document-menu").open = false;
      const target = event.target.closest("button");
      if (!target || target.disabled) return;
      if (target.dataset.executionFilter) { this.executionFilter = target.dataset.executionFilter; this.executionVisibleLimit = 60; this.renderRun(); return; }
      if (target.dataset.blueprint) { this.select(target.dataset.blueprint); return; }
      if (target.dataset.node) { this.selectNode(target.dataset.node); return; }
      if (target.dataset.workspace) {
        if (this.draft && !this.changes().length) this.drafts.delete(this.id);
        this.workspace = target.dataset.workspace;
        this.renderEditors();
        this.renderLists();
        this.renderControls();
        if (!this.editable("workspace")) this.message("This workspace was added after your draft began. Save or rebase your draft before editing it.");
        return;
      }
      if (target.dataset.edge) {
        const [from, to] = JSON.parse(target.dataset.edge);
        this.edit(model => { model.edges = model.edges.filter(edge => edge.from !== from || edge.to !== to); });
        return;
      }
      const action = target.dataset.action;
      if (action === "execution-more") { this.executionVisibleLimit = (this.executionVisibleLimit || 60) + 60; this.renderRun(); return; }
      if (action === "workspace-design" || action === "workspace-execution") { this.setWorkbenchMode(action.slice(10)); return; }
      if (action === "open-supervisor") { this.openAgent("supervisor"); return; }
      if (action?.startsWith("run-")) { this.runAction(action); return; }
      if (action === "ask-supervisor") {
        const question = this.role("supervisor-question")?.value.trim();
        if (question && this.options.askSupervisor) this.options.askSupervisor(clone(this.snapshot), `Concerning workflow ${this.run?.id}, node ${this.selected}: ${question}`).catch(error => this.report(error));
        return;
      }
      if (target.dataset.managedWorker) {
        const attempt = this.nodeRuntime?.attempts?.find(attempt => attempt.thread_id === target.dataset.managedWorker);
        if (attempt) this.options.inspectWorker?.(attempt.thread_id, this.nodeRuntime.node, { managed: true, running: attempt.status === "running" });
        return;
      }
      if (action === "view-agents") { this.showTab("conversation"); return; }
      if (action === "view-inspector") { this.showTab(this.inspectorTab || "node"); return; }
      if (target.dataset.workerThread) {
        const node = this.snapshot?.nodes.find(node => node.id === this.selected);
        if (node && workerThreads(node.agent).includes(target.dataset.workerThread)) this.options.inspectWorker?.(target.dataset.workerThread, node);
        return;
      }
      if (action === "copy-execution") {
        const node = this.snapshot?.nodes.find(node => node.id === this.selected);
        if (node) {
          Promise.resolve().then(() => navigator.clipboard.writeText(JSON.stringify(node.agent, null, 2)))
            .then(() => this.message("Execution record copied."))
            .catch(error => this.report(error));
        }
        return;
      }
      if (target.closest(".bp-document-menu")) this.element(".bp-document-menu").open = false;
      if (action === "toggle-navigation") { this.setNavigation(this.dialog.classList.contains("bp-navigation-collapsed")); return; }
      if (action === "toggle-inspector" || action === "toggle-details") {
        const open = this.dialog.classList.contains("bp-inspector-collapsed");
        if (!open) this.element('[data-action="toggle-details"]').focus();
        this.setInspector(open);
        return;
      }
      if (action === "choose-project") {
        if (this.options.newSession) { this.options.newSession(); return; }
        this.setNavigation(true);
        this.element(".bp-project-picker").open = true;
        this.role("project-path").focus();
        return;
      }
      if (action === "empty-new") { this.element('[data-action="new-blueprint"]').click(); return; }
      if (action === "agent-designer" || action === "agent-supervisor") { this.openAgent(action.slice(6)); return; }
      if (action === "export-blueprint") { this.options.exportBlueprint?.(this.model()); return; }
      if (action === "import-blueprint") { this.options.importBlueprint?.(); return; }
      if (action === "quick-add" || action === "empty-add") { this.addNode(); return; }
      if (action === "empty-designer") {
        this.openAgent("designer").then(() => this.conversationHost()?.querySelector("textarea")?.focus());
        return;
      }
      if (action?.startsWith("tab-")) { this.showTab(action.slice(4)); return; }
      if (action === "close" && !this.options.pageMode) this.close();
      if (action === "refresh") this.refresh();
      if (action === "new-blueprint") {
        if (this.options.newSession) { this.options.newSession(); return; }
        this.setNavigation(true);
        const form = this.element(".bp-create");
        form.hidden = !form.hidden;
        if (!form.hidden) form.querySelector("input").focus();
      }
      if (action === "add-node") this.addNode();
      if (action === "delete-node") this.deleteNode();
      if (action === "add-workspace") this.addWorkspace();
      if (action === "delete-workspace") this.deleteWorkspace();
      if (action === "save") this.save();
      if (action === "undo" || action === "publish") this.commit(action);
      if (action === "designer") {
        if (this.options.pageMode) this.showTab("conversation");
        this.openDesigner();
      }
      if (action === "discard") {
        this.drafts.delete(this.id);
        this.message("");
        this.renderAll();
      }
      if (action === "rebase") this.rebase();
      if (action === "fit") this.fitCanvas();
      if (action === "zoom-in" || action === "zoom-out") {
        if (this.cy) this.cy.zoom({ level: Math.min(this.cy.maxZoom(), Math.max(this.cy.minZoom(), this.cy.zoom() * (action === "zoom-in" ? 1.2 : 1 / 1.2))), renderedPosition: { x: this.cy.width() / 2, y: this.cy.height() / 2 } });
      }
    }

    showTab(tab) {
      this.tab = tab;
      if (tab !== "conversation") this.inspectorTab = tab;
      for (const panel of this.dialog.querySelectorAll(".bp-inspector > [data-panel]")) panel.hidden = panel.dataset.panel !== tab;
      for (const tabButton of this.dialog.querySelectorAll('.bp-tabs button')) tabButton.setAttribute("aria-pressed", String(tabButton.dataset.action === `tab-${tab}`));
      if (this.options.pageMode) {
        const conversation = tab === "conversation";
        this.element(".bp-agent-header").hidden = !conversation;
        this.element(".bp-tabs").hidden = conversation;
        this.element('[data-action="view-agents"]').setAttribute("aria-pressed", String(conversation));
        this.element('[data-action="view-inspector"]').setAttribute("aria-pressed", String(!conversation));
        this.role("panel-title").textContent = { conversation: "Agents", node: "Node definition", execution: "Node execution", blueprint: "Blueprint", workspaces: "Workspaces", connections: "Connections" }[tab] || tab;
        this.setInspector(true);
        this.renderAgentRole();
      }
    }

    selectNode(id) {
      if (this.draft && !this.changes().length) this.drafts.delete(this.id);
      this.selected = id;
      if (this.options.runtime) { this.nodeRuntime = null; void this.readRun(); }
      if (this.draft) this.draft.selected = id;
      this.showTab(this.workbenchMode === "execution" || this.inspectorTab === "execution" ? "execution" : "node");
      this.renderEditors();
      this.renderLists();
      this.renderCanvas();
      this.renderControls();
      if (!this.editable("node")) this.message("This node was added after your draft began. Save or rebase your draft before editing it.");
    }

    shortId(prefix) { return `${prefix}-${crypto.randomUUID().slice(0, 8)}`; }

    addNode() {
      const id = this.shortId("node");
      this.selected = id;
      this.showTab("node");
      this.edit(model => {
        const rendered = this.cy ? { x: this.cy.width() / 2, y: this.cy.height() / 2 } : { x: 300, y: 200 };
        const pan = this.cy?.pan() || { x: 0, y: 0 };
        const zoom = this.cy?.zoom() || 1;
        const offset = model.nodes.length % 5 * 24;
        model.nodes.push({ id, kind: "task", title: "Untitled task", goal: "", acceptance: "", workspace: null, parent: null, position: { x: (rendered.x - pan.x) / zoom + offset, y: (rendered.y - pan.y) / zoom + offset }, agent: {} });
        this.draft.selected = id;
      });
      this.element('[data-scope="node"][data-field="title"]').focus();
    }

    deleteNode() {
      const id = this.selected;
      this.edit(model => {
        model.nodes = model.nodes.filter(node => node.id !== id);
        for (const node of model.nodes) if (node.parent === id) node.parent = null;
        model.edges = model.edges.filter(edge => edge.from !== id && edge.to !== id);
        this.positions.delete(id);
        this.selected = null;
      });
    }

    addWorkspace() {
      const id = this.shortId("workspace");
      this.workspace = id;
      this.edit(model => model.workspaces.push({ id, title: "Untitled workspace", kind: "read_only", path: null }));
      this.element('[data-scope="workspace"][data-field="title"]').focus();
    }

    deleteWorkspace() {
      const id = this.workspace;
      this.edit(model => {
        model.workspaces = model.workspaces.filter(workspace => workspace.id !== id);
        for (const node of model.nodes) if (node.workspace === id) node.workspace = null;
        this.workspace = null;
      });
    }

    addEdge() {
      if (!this.snapshot || this.busy) return;
      const from = this.role("edge-from").value;
      const to = this.role("edge-to").value;
      if (!from || !to || from === to) { this.message("Choose two different nodes for a dependency."); return; }
      if (this.draft && !this.changes().length) this.drafts.delete(this.id);
      if (this.draft && [from, to].some(id => !this.draft.model.nodes.some(node => node.id === id))) { this.message("A dependency endpoint was added after your draft began. Save or rebase your draft before connecting it."); return; }
      this.edit(model => { if (!model.edges.some(edge => edge.from === from && edge.to === to)) model.edges.push({ from, to }); });
    }

    async create() {
      if (!this.connected || this.busy) return;
      const title = this.element('[data-scope="create"][data-field="title"]').value.trim();
      const goal = this.element('[data-scope="create"][data-field="goal"]').value;
      if (!title) return;
      const scope = this.scope();
      this.busy = true;
      this.renderControls();
      try {
        const result = await this.request({ action: "create", project: this.project, title, goal }, scope);
        if (!this.current(scope)) return;
        this.element(".bp-create").reset();
        this.element(".bp-create").hidden = true;
        await this.select(result.blueprint.id, result.blueprint);
      } catch (error) { if (this.current(scope)) this.report(error); }
      finally { if (this.current(scope)) { this.busy = false; this.renderControls(); this.scheduleUpdate(); } }
    }

    async save() {
      const changes = this.changes();
      if (!changes.length) return;
      await this.commit("apply", { operations: changes, base_revision: this.draft.base.revision });
    }

    async commit(action, fields = {}) {
      if (!this.snapshot || this.busy || this.positionBusy || !this.connected) return;
      if (action !== "apply" && this.changes().length) { this.message("Save or discard local changes before undoing or publishing."); return; }
      const scope = this.scope();
      this.busy = true;
      this.message(action === "apply" ? "Saving draft…" : `${action === "publish" ? "Publishing" : "Undoing"} design…`);
      this.renderControls();
      try {
        const result = await this.request({ action, id: this.id, base_revision: this.snapshot.revision, ...fields }, scope);
        if (!this.current(scope)) return;
        this.drafts.delete(this.id);
        this.accept(result.blueprint);
        this.message(action === "publish" ? "Design published. No tasks were started." : action === "undo" ? "Design revision undone." : "Draft saved.");
      } catch (error) {
        if (this.current(scope)) {
          this.report(error);
          if (this.isConflict(error)) await this.read();
        }
      } finally {
        if (this.current(scope)) { this.busy = false; this.renderControls(); this.flushPositions(); this.scheduleUpdate(); }
      }
    }

    rebase() {
      if (!this.draft || !this.snapshot || this.busy) return;
      const model = this.model();
      const missing = this.changes().some(operation => operation.op === "update_node" && !this.snapshot.nodes.some(node => node.id === operation.id));
      if (missing) { this.message("A node you edited was deleted externally. Copy its draft text before discarding, or restore the node externally."); return; }
      this.drafts.set(this.id, { base: clone(this.snapshot), model, selected: this.selected });
      this.message("Draft rebased. Review your local edits before saving against the latest revision.");
      this.renderAll();
    }

    async openDesigner() {
      if (!this.options.openDesigner || !this.snapshot || !this.connected || this.busy) return;
      if (!this.options.pageMode && this.changes().length) { this.message("Save or discard local changes before opening the design conversation."); return; }
      const scope = this.scope();
      if (this.options.pageMode) {
        const snapshot = clone(this.snapshot);
        const role = this.conversationRole || "designer";
        this.showTab("conversation");
        this.designerState(false);
        return this.queueConversation(async () => {
          await this.options.openDesigner(snapshot, role);
          if (this.current(scope)) this.designerState(true);
        }, scope);
      }
      this.busy = true;
      this.renderControls();
      try {
        await this.options.openDesigner(clone(this.snapshot));
        if (this.current(scope)) this.close();
      } catch (error) { if (this.current(scope)) this.report(error); }
      finally { if (this.current(scope)) { this.busy = false; this.renderControls(); this.scheduleUpdate(); } }
    }

    async flushPositions() {
      if (!this.positions.size || this.positionBusy || this.busy || !this.connected || !this.snapshot || !this.dialog.open) return;
      const scope = this.scope();
      const positions = new Map(this.positions);
      this.positions.clear();
      this.positionBusy = true;
      this.renderControls();
      try {
        const changes = Array.from(positions, ([id, position]) => ({ op: "update_node", id, fields: { position } }));
        const result = await this.request({ action: "apply", id: this.id, base_revision: this.snapshot.revision, operations: changes }, scope);
        if (this.current(scope)) this.accept(result.blueprint);
      } catch (error) {
        if (this.current(scope)) {
          for (const [id, position] of positions) if (!this.positions.has(id)) this.positions.set(id, position);
          this.report(error, "Position was not saved. Drag again to retry.");
          return;
        }
      } finally { if (this.current(scope)) { this.positionBusy = false; this.renderControls(); this.scheduleUpdate(); } }
      if (this.current(scope)) this.flushPositions();
    }

    message(text) { this.element(".bp-status").textContent = text; }

    isConflict(error) { return error.code === "conflict" || error.data?.kind === "conflict" || Boolean(error.details?.conflicts || error.data?.details?.conflicts); }

    report(error, prefix = "") {
      if (error.name === "AbortError") return;
      const conflicts = error.details?.conflicts || error.data?.details?.conflicts || [];
      if (this.draft && this.isConflict(error)) this.draft.conflict = true;
      this.message(`${prefix ? `${prefix} ` : ""}${this.isConflict(error) ? "Conflict. " : ""}${error.message || String(error)}${conflicts.length ? ` Fields: ${conflicts.map(conflict => conflict.path).join(", ")}.` : ""}${this.draft ? " Your local draft is kept." : ""}`);
      this.options.onError?.(error);
      this.renderControls();
    }

    renderAll() {
      this.renderLists();
      this.renderCanvas();
      this.renderDependencies();
      this.renderEditors();
      this.renderControls();
    }

    renderLists() {
      const model = this.model();
      const list = (role, items, attribute, selected, caption) => {
        const container = this.role(role);
        const existing = new Map(Array.from(container.children, item => [item.dataset.key, item]));
        for (const item of items) {
          let row = existing.get(item.id);
          if (!row) { row = document.createElement("button"); row.type = "button"; row.dataset.key = item.id; row.dataset[attribute] = item.id; container.append(row); }
          row.textContent = caption(item);
          row.title = item.title || item.id;
          row.setAttribute("aria-pressed", String(item.id === selected));
          existing.delete(item.id);
        }
        for (const row of existing.values()) row.remove();
      };
      if (!this.sharedSidebar) {
        list("blueprints", this.summaries, "blueprint", this.id, blueprint => `${blueprint.title}${draftChanges(this.drafts.get(blueprint.id)).length ? " *" : ""}`);
        list("nodes", model?.nodes || [], "node", this.selected, node => `${node.kind === "group" ? "▤" : node.kind === "gate" ? "◇" : "□"} ${node.title || "Untitled"}`);
      }
      list("workspaces", model?.workspaces || [], "workspace", this.workspace, workspace => `${workspace.title} · ${workspace.kind.replaceAll("_", " ")}`);
      if (this.options.pageMode) this.role("node-count").textContent = model?.nodes.length || "0";
    }

    setOptions(select, entries, value = select.value) {
      const markup = entries.map(([id, title]) => `<option value="${escape(id)}">${escape(title)}</option>`).join("");
      if (select.innerHTML !== markup) select.innerHTML = markup;
      select.value = value;
      if (select.selectedIndex < 0 && select.options.length) select.selectedIndex = 0;
    }

    renderEditors() {
      const model = this.model();
      const draft = this.draft?.model;
      const node = model?.nodes.find(item => item.id === this.selected) || draft?.nodes.find(item => item.id === this.selected);
      const workspace = model?.workspaces.find(item => item.id === this.workspace) || draft?.workspaces.find(item => item.id === this.workspace);
      this.role("node-fields").hidden = !node;
      this.role("node-empty").hidden = Boolean(node);
      this.role("workspace-fields").hidden = !workspace;
      this.role("node-id").textContent = node?.id || "";
      this.role("execution-empty").hidden = Boolean(node);
      this.renderExecution(node);
      this.role("workspace-id").textContent = workspace?.id || "";
      const models = this.availableModels();
      this.setOptions(this.role("agent-model-list"), [["__choose", "Model list"], ["", "Inherit project model"], ...models.map(model => [model.id, model.displayName && model.displayName !== model.id ? `${model.displayName} · ${model.id}` : model.id])], "__choose");
      this.role("agent-model-list").options[0].disabled = true;
      this.role("model-list-hint").textContent = models.length ? "Choose a model from the list or enter a custom model ID." : "No model list available. You can enter a custom model ID.";
      for (const control of this.dialog.querySelectorAll("[data-scope][data-field]")) {
        if (this.embedded(control)) continue;
        const { scope, field: name } = control.dataset;
        if (scope === "create") continue;
        if (scope === "node" && name.startsWith("agent.")) {
          const value = node?.agent?.[name.slice(6)] || "";
          if (name === "agent.effort") {
            const selectedModel = models.find(model => model.id === node?.agent?.model);
            const supported = selectedModel ? (selectedModel.supportedReasoningEfforts || []) : models.flatMap(model => model.supportedReasoningEfforts || []);
            const efforts = supported.length ? [...new Set(supported.map(item => item.reasoningEffort))] : selectedModel ? [] : ["minimal", "low", "medium", "high", "xhigh"];
            const entries = [["", "Inherit"], ...efforts.map(effort => [effort, effort])];
            if (value && !entries.some(([id]) => id === value)) entries.push([value, value]);
            this.setOptions(control, entries, control === document.activeElement ? control.value : value);
          } else if (control !== document.activeElement && control.value !== value) control.value = value;
          continue;
        }
        const source = scope === "node" ? node : scope === "workspace" ? workspace : model;
        if (control.tagName === "SELECT") {
          let entries = [];
          if (name === "kind") entries = (scope === "node" ? ["task", "gate", "group"] : ["read_only", "worktree", "directory", "shared", "existing"]).map(kind => [kind, kind.replaceAll("_", " ")]);
          if (name === "workspace") entries = [["", "Inherit"], ...(model?.workspaces || []).map(item => [item.id, item.title])];
          if (name === "parent") entries = [["", "None"], ...(model?.nodes || []).filter(item => item.kind === "group" && item.id !== this.selected).map(item => [item.id, item.title])];
          if (source?.[name] && !entries.some(([id]) => id === source[name])) entries.push([source[name], `${source[name]} (removed externally)`]);
          this.setOptions(control, entries, control === document.activeElement ? control.value : source?.[name] || "");
        } else if (control !== document.activeElement && control.value !== (source?.[name] || "")) control.value = source?.[name] || "";
      }
    }

    renderExecution(selected) {
      const root = this.role("node-execution");
      root.hidden = !selected;
      if (!selected) { root.replaceChildren(); root.executionKey = null; return; }
      const node = this.snapshot?.nodes.find(node => node.id === selected.id);
      const agent = node?.agent || {};
      const workspace = this.snapshot?.workspaces.find(workspace => workspace.id === node?.workspace);
      const key = JSON.stringify([this.id, selected.id, node?.agent, workspace, this.connected]);
      if (root.executionKey === key) return;
      const sameNode = root.dataset.nodeId === selected.id && root.dataset.blueprintId === this.id;
      const disclosures = sameNode ? new Map([...root.querySelectorAll("details[data-runtime-disclosure]")].map(detail => [detail.dataset.runtimeDisclosure, detail.open])) : new Map();
      const scrollPositions = sameNode ? [...root.querySelectorAll(".bp-execution-value, pre")].map(element => element.scrollTop) : [];
      const fields = Object.entries(agent).filter(([name]) => !["status", "role", "model", "effort", "tools", "instructions"].includes(name));
      const status = reportedStatus(node);
      const workers = workerThreads(agent);
      root.innerHTML = `<header class="bp-execution-heading"><strong>${escape(node?.title || selected.title || selected.id)}</strong><span class="bp-execution-status">${escape(status ? readableName(status) : "No reported status")}</span></header>
        <p class="bp-hint">${node ? "Agent-reported records saved in the shared blueprint. Worker activity is available in its conversation." : "Save this node before execution records can be recorded."}</p>
        ${workspace ? `<div class="bp-execution-workspace"><span>Declared workspace</span><code>${escape(workspace.path || workspace.title)}</code></div>` : ""}
        ${fields.length ? `<dl class="bp-execution-fields">${fields.map(([name, value]) => `<div><dt>${escape(readableName(name))}</dt><dd class="bp-execution-value">${escape(recordText(value))}</dd></div>`).join("")}</dl>` : `<p class="bp-hint">No execution details recorded for this node.</p>`}
        ${workers.length && this.options.inspectWorker ? `<div class="bp-execution-workers">${workers.map(id => `<button type="button" data-worker-thread="${escape(id)}" title="View the worker's recorded conversation" ${!this.connected ? "disabled" : ""}>${icon("chat")}<span>View worker conversation</span><small>${escape(id)}</small></button>`).join("")}</div>` : ""}
        <details data-runtime-disclosure="metadata"><summary>Saved agent metadata</summary><pre>${escape(JSON.stringify(agent, null, 2))}</pre>${button("copy-execution", "Copy record", "Copy the saved agent metadata")}</details>`;
      root.executionKey = key;
      root.dataset.nodeId = selected.id;
      root.dataset.blueprintId = this.id;
      for (const detail of root.querySelectorAll("details[data-runtime-disclosure]")) if (disclosures.has(detail.dataset.runtimeDisclosure)) detail.open = disclosures.get(detail.dataset.runtimeDisclosure);
      root.querySelectorAll(".bp-execution-value, pre").forEach((element, index) => { element.scrollTop = scrollPositions[index] || 0; });
    }

    renderDependencies() {
      const model = this.model();
      const entries = (model?.nodes || []).map(node => [node.id, node.title || node.id]);
      this.setOptions(this.role("edge-from"), entries);
      this.setOptions(this.role("edge-to"), entries);
      const names = new Map(entries);
      const markup = (model?.edges || []).map(edge => `<div class="bp-edge"><span>${escape(names.get(edge.from) || edge.from)} → ${escape(names.get(edge.to) || edge.to)}</span><button type="button" data-edge="${escape(JSON.stringify([edge.from, edge.to]))}" title="Remove dependency" aria-label="Remove dependency ${escape(names.get(edge.from))} to ${escape(names.get(edge.to))}">×</button></div>`).join("");
      if (this.role("edges").innerHTML !== markup) this.role("edges").innerHTML = markup;
    }

    renderControls() {
      this.renderRun();
      const dirty = this.changes().length;
      const blocked = !this.snapshot || this.busy;
      for (const control of this.dialog.querySelectorAll("[data-scope]:not([data-scope='create']), .bp-edge-form select, .bp-edge-form button, [data-edge]")) {
        if (!this.embedded(control)) control.disabled = blocked || !this.editable(control.dataset.scope);
      }
      for (const action of ["add-node", "delete-node", "add-workspace", "delete-workspace", "discard", "save", "undo", "publish", "designer", "rebase"]) {
        let disabled = blocked;
        if (["save", "undo", "publish", "designer"].includes(action)) disabled ||= !this.connected || this.positionBusy;
        if (["save", "discard", "rebase"].includes(action)) disabled ||= !dirty;
        if (["undo", "publish"].includes(action) || action === "designer" && !this.options.pageMode) disabled ||= Boolean(dirty);
        if (action === "designer") disabled ||= !this.options.openDesigner;
        if (action === "delete-node") disabled ||= !this.editable("node");
        if (action === "delete-workspace") disabled ||= !this.editable("workspace");
        this.element(`[data-action="${action}"]`).disabled = disabled;
      }
      this.element('[data-action="refresh"]').disabled = !this.connected;
      this.role("agent-model-list").disabled = blocked || !this.selected || !this.editable("node");
      const exportControl = this.element('[data-action="export-blueprint"]');
      if (exportControl) exportControl.disabled = !this.snapshot;
      for (const control of this.dialog.querySelectorAll(".bp-agent-switch button")) control.disabled = blocked || !this.connected || Boolean(this.switchingAgent);
      if (this.options.pageMode) {
        this.role("session-title").textContent = this.model()?.title || this.summaries.find(item => item.id === this.id)?.title || "New blueprint";
        this.element('[data-action="quick-add"]').disabled = blocked;
        this.element('[data-action="new-blueprint"]').disabled = !this.project || !this.connected || this.busy;
        for (const control of this.dialog.querySelectorAll('[data-action="empty-add"]')) control.disabled = blocked;
        for (const control of this.dialog.querySelectorAll('[data-action="empty-new"]')) control.disabled = !this.project || !this.connected || this.busy;
      }
      for (const control of this.element(".bp-create").elements) control.disabled = !this.connected || this.busy;
      this.cy?.autoungrabify(Boolean(this.busy));
      this.role("revision").textContent = this.snapshot ? `Draft r${this.snapshot.revision} · Published ${this.snapshot.published_revision == null ? "—" : `r${this.snapshot.published_revision}`}` : this.id ? "Loading blueprint…" : "Choose or create a blueprint";
      this.role("draft").textContent = dirty ? `${dirty} unsaved change${dirty === 1 ? "" : "s"} · Editing from r${this.draft.base.revision}` : this.positionBusy ? "Saving position…" : "No local changes";
      this.element('[data-action="rebase"]').hidden = !dirty || !this.snapshot || this.draft.base.revision === this.snapshot.revision;
    }

    editable(scope) {
      if (!this.draft || !["node", "workspace"].includes(scope)) return true;
      return scope === "node" ? this.draft.model.nodes.some(node => node.id === this.selected) : this.draft.model.workspaces.some(workspace => workspace.id === this.workspace);
    }

    styleCanvas() {
      if (!this.cy) return;
      const dark = document.documentElement.dataset.theme !== "light";
      const text = dark ? "#f4f4f4" : "#171717";
      const line = dark ? "#555555" : "#c2c5ca";
      this.cy.style([
        { selector: "node", style: { "shape": "round-rectangle", "width": 190, "height": 76, "background-color": dark ? "#242424" : "#ffffff", "border-color": line, "border-width": 1, "color": text, "label": "data(label)", "font-family": 'Inter, system-ui, sans-serif', "font-size": 12, "font-weight": 500, "text-wrap": "wrap", "text-max-width": 164, "text-valign": "center", "line-height": 1.6, "min-zoomed-font-size": 5 } },
        { selector: 'node[kind="gate"]', style: { "shape": "diamond", "width": 180, "height": 110, "text-max-width": 105 } },
        { selector: 'node[kind="group"]', style: { "border-style": "dashed" } },
        { selector: "node.active", style: { "border-color": text, "border-width": 2, "background-color": dark ? "#303030" : "#f5f5f5" } },
        { selector: "edge", style: { "curve-style": "bezier", "width": 1.5, "line-color": dark ? "#747474" : "#a0a4ab", "target-arrow-color": dark ? "#747474" : "#a0a4ab", "target-arrow-shape": "triangle", "arrow-scale": 0.8 } },
      ]);
    }

    fitCanvas() {
      if (!this.cy) return;
      this.cy.fit(undefined, 48);
      if (this.cy.zoom() > 1.2) { this.cy.zoom(1.2); this.cy.center(); }
    }

    renderCanvas() {
      if (!this.dialog.open) return;
      const model = this.model();
      this.element(".bp-canvas-empty").hidden = Boolean(model?.nodes.length);
      if (this.options.pageMode) {
        const kind = model ? "empty" : this.id ? "loading" : this.project ? "welcome" : "project";
        const empty = this.element(".bp-canvas-empty");
        if (empty.dataset.kind !== kind) {
          empty.dataset.kind = kind;
          const content = {
            empty: ["Describe your workflow", "Tell the Blueprint agent your goal. It can create tasks and dependencies on this canvas. Select any task to inspect or edit it.", `${button("empty-designer", "Plan with Blueprint agent")}${button("empty-add", "Add task manually")}`],
            welcome: ["A clear plan starts here", "Create a blueprint session to map out tasks, dependencies and workspaces.", `${button("empty-new", "New session")}${button("choose-project", "Change project")}`],
            project: ["Your project, mapped out", "Start a session in a project directory. Build the plan with the Blueprint agent and coordinate work with the Supervisor.", button("choose-project", "New session")],
            loading: ["Opening blueprint…", "Loading the saved design and conversation.", ""],
          }[kind];
          empty.innerHTML = `<div class="bp-empty-icon">${icon("graph")}</div><h2>${content[0]}</h2><p>${content[1]}</p><div class="bp-empty-actions">${content[2]}</div>`;
        }
      } else this.element(".bp-canvas-empty").textContent = model ? "Add a node to start designing. Changes stay local until Save." : "Choose or create a blueprint to start designing.";
      if (!model) return;
      if (!this.cy) {
        const cytoscape = this.options.cytoscape || window.CodexMarkdown?.cytoscape;
        if (!cytoscape) { this.message("Canvas unavailable. Load the Cytoscape vendor asset to use the graph."); return; }
        this.cy = cytoscape({ container: this.element(".bp-canvas"), elements: [], layout: { name: "preset" }, minZoom: 0.1, maxZoom: 3, boxSelectionEnabled: false, autounselectify: true });
        this.canvasFitted = false;
        this.styleCanvas();
        this.cy.on("tap", "node", event => this.selectNode(event.target.data("nodeId")));
        this.cy.on("dragfree", "node", event => {
          const id = event.target.data("nodeId");
          const position = clone(event.target.position());
          if (this.draft && !this.draft.base.nodes.some(node => node.id === id)) {
            const node = this.draft.model.nodes.find(node => node.id === id);
            if (node) node.position = position;
            this.draft.cachedChanges = null;
            this.renderControls();
          } else { this.positions.set(id, position); this.flushPositions(); }
        });
      }
      const desired = new Set();
      const savedNodes = new Map((this.snapshot?.nodes || []).map(node => [node.id, node]));
      this.cy.batch(() => {
        model.nodes.forEach((node, index) => {
          const id = `node:${node.id}`;
          desired.add(id);
          const status = this.run?.nodes?.find(state => state.id === node.id)?.status || reportedStatus(savedNodes.get(node.id));
          const label = `${node.title || "Untitled"}\n${node.kind}${status ? ` · ${readableName(status)}` : ""}${node.parent ? " · grouped" : ""}`;
          const data = { id, nodeId: node.id, label, kind: node.kind };
          const existing = this.cy.getElementById(id);
          if (!existing.length) this.cy.add({ data, position: node.position || { x: 150 + index % 3 * 220, y: 100 + Math.floor(index / 3) * 130 } });
          else {
            if (existing.data("label") !== label || existing.data("kind") !== node.kind) existing.data(data);
            if (!existing.grabbed() && !this.positionBusy && !this.positions.has(node.id) && node.position && !same(existing.position(), node.position)) existing.position(node.position);
          }
          this.cy.getElementById(id).toggleClass("active", node.id === this.selected);
        });
        const nodeIds = new Set(model.nodes.map(node => node.id));
        for (const edge of model.edges) {
          if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) continue;
          const id = `edge:${JSON.stringify([edge.from, edge.to])}`;
          desired.add(id);
          if (!this.cy.getElementById(id).length) this.cy.add({ data: { id, source: `node:${edge.from}`, target: `node:${edge.to}` } });
        }
        this.cy.elements().filter(item => !desired.has(item.id())).remove();
      });
      if (!this.canvasFitted && this.cy.nodes().length) {
        this.fitCanvas();
        this.canvasFitted = true;
      }
    }
  }

  window.CodexBlueprint = { Controller, statusLabel: statusName };
})();
