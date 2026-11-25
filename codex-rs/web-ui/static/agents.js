(() => {
  const element = selector => document.querySelector(selector);
  const escape = value => String(value ?? "").replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
  const spawnSource = thread => thread?.source?.subAgent?.thread_spawn || thread?.source?.subAgent?.threadSpawn || {};
  const parentId = thread => thread?.parentThreadId || spawnSource(thread).parent_thread_id || spawnSource(thread).parentThreadId || null;
  const isAgent = thread => Boolean(parentId(thread) || thread?.threadSource === "subagent" || thread?.source?.subAgent || String(thread?.source || "").startsWith("subagent"));
  const nameOf = thread => thread.agentNickname || spawnSource(thread).agent_nickname || thread.name || `Agent ${thread.id.slice(0, 8)}`;
  const roleOf = thread => thread.agentRole || spawnSource(thread).agent_role || "";
  const statusOf = thread => {
    const status = thread.agentState || thread.status?.type || thread.status || "unknown";
    if (status === "active") {
      if (thread.status?.activeFlags?.includes("waitingOnApproval")) return "Approval required";
      if (thread.status?.activeFlags?.includes("waitingOnUserInput")) return "Waiting for input";
      return "Working";
    }
    return ({ pendingInit: "Starting", running: "Working", completed: "Completed", interrupted: "Interrupted", errored: "Failed", systemError: "Failed", shutdown: "Closed", notFound: "Unavailable", notLoaded: "Not loaded", idle: "Idle", deleted: "Deleted", unknown: "Status unknown" })[status] || String(status);
  };

  class Controller {
    constructor(options) {
      this.options = options;
      this.rootId = null;
      this.roots = new Map();
      this.known = new Map();
      this.pendingReads = new Map();
      this.taskReads = new Map();
      this.spawnTurns = new Map();
      this.readQueue = [];
      this.activeReads = 0;
      this.frameThreadId = null;
      this.token = null;
      this.refreshVersion = 0;
      this.revision = 0;
      this.connected = false;
      this.opened = false;
      this.renderFrame = null;
      this.refreshTimer = null;
      element("#agents-toggle").addEventListener("click", () => this.opened ? this.close() : this.open());
      element("#close-agents").addEventListener("click", () => this.close());
      element("#refresh-agents").addEventListener("click", () => this.refresh());
      element("#agent-reconnect").addEventListener("click", () => this.mount(this.current()?.selected));
      element("#agent-ask-parent").addEventListener("click", () => {
        const thread = this.known.get(this.frameThreadId);
        if (thread) this.options.askParent(thread);
      });
      element("#agents-tree").addEventListener("click", event => {
        const button = event.target.closest("[data-agent-id]");
        if (button) this.select(button.dataset.agentId);
      });
      element("#agent-tabs").addEventListener("click", event => {
        const close = event.target.closest("[data-close-agent]");
        if (close) this.closeTab(close.dataset.closeAgent);
        else {
          const button = event.target.closest("[data-agent-id]");
          if (button) this.select(button.dataset.agentId);
        }
      });
      this.bindResize();
      document.addEventListener("visibilitychange", () => { if (!document.hidden && this.opened && this.connected) this.refresh(); });
    }

    current() { return this.roots.get(this.rootId); }

    persist() {
      const current = this.current();
      if (!current) return;
      try { sessionStorage.setItem(`codex.web.agents.${this.rootId}`, JSON.stringify({ open: this.opened, tabs: current.tabs, selected: current.selected })); } catch {}
    }

    setRoot(thread) {
      if (thread?.id === this.rootId) {
        if (thread) this.known.set(thread.id, thread);
        return;
      }
      this.persist();
      this.unmount();
      this.refreshVersion += 1;
      this.rootId = thread?.id || null;
      this.opened = false;
      if (thread) {
        this.known.set(thread.id, thread);
        if (!this.roots.has(thread.id)) {
          let saved;
          try { saved = JSON.parse(sessionStorage.getItem(`codex.web.agents.${thread.id}`) || "null"); } catch {}
          this.roots.set(thread.id, { tabs: Array.isArray(saved?.tabs) ? saved.tabs.filter(id => typeof id === "string") : [], selected: saved?.selected || null, reopen: Boolean(saved?.open), loading: false, error: "", drafts: new Map() });
        }
        const current = this.current();
        this.opened = current.reopen;
        this.roots.delete(thread.id);
        this.roots.set(thread.id, current);
        while (this.roots.size > 12) this.roots.delete(this.roots.keys().next().value);
      }
      this.layout();
      this.render();
      this.scheduleRefresh();
      if (thread && this.connected) this.refresh();
    }

    connection(connected) {
      const changed = this.connected !== connected;
      this.connected = connected;
      if (changed && connected && this.rootId) this.refresh();
      if (!connected) {
        this.refreshVersion += 1;
        if (this.current()) this.current().loading = false;
      }
      this.scheduleRender();
    }

    descendants() {
      const result = [];
      const visited = new Set([this.rootId]);
      const children = new Map();
      for (const thread of this.known.values()) {
        const parent = parentId(thread);
        if (!children.has(parent)) children.set(parent, []);
        children.get(parent).push(thread);
      }
      for (const group of children.values()) group.sort((left, right) => (left.createdAt || 0) - (right.createdAt || 0) || left.id.localeCompare(right.id));
      const visit = (parent, depth) => {
        for (const thread of children.get(parent) || []) {
          if (visited.has(thread.id)) continue;
          visited.add(thread.id);
          result.push({ thread, depth });
          visit(thread.id, depth + 1);
        }
      };
      if (this.rootId) visit(this.rootId, 0);
      return result;
    }

    observeThread(thread) {
      if (!thread?.id) return;
      const previous = this.known.get(thread.id) || {};
      const updated = { ...previous, ...thread };
      if (thread.status?.type === "active") delete updated.agentState;
      if (thread.status?.type === "idle" && ["running", "pendingInit"].includes(updated.agentState)) delete updated.agentState;
      this.known.delete(thread.id);
      this.known.set(thread.id, updated);
      if (this.known.size > 2000) {
        const retained = new Set([this.rootId, ...this.descendants().map(({ thread: child }) => child.id)]);
        for (const threadId of this.known.keys()) {
          if (this.known.size <= 2000) break;
          if (!retained.has(threadId)) this.known.delete(threadId);
        }
      }
      this.scheduleRender();
    }

    readAgent(threadId) {
      if (!threadId || !this.connected) return Promise.resolve();
      if (this.pendingReads.has(threadId)) return this.pendingReads.get(threadId);
      let finish;
      const request = new Promise(resolve => { finish = resolve; });
      this.pendingReads.set(threadId, request);
      this.readQueue.push({ threadId, finish });
      this.drainReads();
      return request;
    }

    drainReads() {
      while (this.activeReads < 3 && this.readQueue.length) {
        const { threadId, finish } = this.readQueue.shift();
        this.activeReads += 1;
        this.options.api("thread/read", { threadId, includeTurns: false })
          .then(({ thread }) => this.observeThread(thread)).catch(() => {})
          .finally(() => { this.activeReads -= 1; this.pendingReads.delete(threadId); finish(); this.drainReads(); });
      }
    }

    observeItem(item, senderId, historical = false, turnId = null) {
      if (!historical && ["subAgentActivity", "collabAgentToolCall"].includes(item?.type)) {
        clearTimeout(this.discoveryTimer);
        const rootId = this.rootId;
        this.discoveryTimer = setTimeout(() => {
          if (rootId && rootId === this.rootId && this.connected && !this.current()?.loading) this.refresh();
        }, 250);
      }
      if (item?.type === "subAgentActivity" && item.agentThreadId) {
        if (item.kind === "started" && turnId) this.spawnTurns.set(item.agentThreadId, turnId);
        const previous = this.known.get(item.agentThreadId);
        this.observeThread({ id: item.agentThreadId, parentThreadId: parentId(previous) || senderId, agentNickname: previous?.agentNickname || item.agentPath, agentPath: item.agentPath, model: item.model || previous?.model, reasoningEffort: item.reasoningEffort || previous?.reasoningEffort, ...(item.kind === "started" && item.prompt ? { taskPrompt: item.prompt } : {}), ...(!historical ? { agentState: ({ started: "running", interrupted: "interrupted", completed: "completed" })[item.kind] || previous?.agentState } : {}) });
        if (!previous) this.readAgent(item.agentThreadId);
      }
      if (item?.type !== "collabAgentToolCall") return;
      for (const threadId of new Set([...(item.receiverThreadIds || []), ...Object.keys(item.agentsStates || {})])) {
        const previous = this.known.get(threadId);
        const agent = item.agentsStates?.[threadId];
        if (item.tool === "spawnAgent" || previous) {
          const update = { id: threadId };
          if (item.tool === "spawnAgent" && !parentId(previous)) update.parentThreadId = item.senderThreadId || senderId;
          if (agent && (!historical || !previous?.agentState)) update.agentState = agent.status;
          if (item.model && !previous?.model) update.model = item.model;
          if (item.reasoningEffort && !previous?.reasoningEffort) update.reasoningEffort = item.reasoningEffort;
          if (item.tool === "spawnAgent" && item.prompt) update.taskPrompt = item.prompt;
          this.observeThread(update);
        }
        if (!previous) this.readAgent(threadId);
      }
    }

    observe(method, params) {
      if (method === "thread/started") this.observeThread(params.thread);
      if (params.item) this.observeItem(params.item, params.threadId);
      if (params.item?.type === "subAgentActivity" && params.item.kind === "started") this.spawnTurns.set(params.item.agentThreadId, params.turnId);
      for (const item of params.turn?.items || []) this.observeItem(item, params.threadId);
      const thread = this.known.get(params.threadId);
      if (thread && isAgent(thread) && ["thread/status/changed", "thread/name/updated", "turn/started", "turn/completed", "thread/closed", "thread/deleted"].includes(method)) {
        if (method === "thread/status/changed") { thread.status = params.status; delete thread.agentState; }
        if (method === "thread/name/updated") thread.name = params.threadName || thread.name;
        if (method === "turn/started") thread.agentState = "running";
        if (method === "turn/completed") thread.agentState = params.turn?.status === "failed" ? "errored" : params.turn?.status === "interrupted" ? "interrupted" : "completed";
        if (method === "thread/closed") thread.agentState = "shutdown";
        if (method === "thread/deleted") { thread.agentState = "deleted"; this.closeTab(thread.id); }
        this.scheduleRender();
      }
    }

    async refresh() {
      const current = this.current();
      if (!current || !this.connected) return;
      const rootId = this.rootId;
      const version = ++this.refreshVersion;
      current.loading = true;
      current.error = "";
      this.render();
      try {
        for (const archived of [false, true]) {
          let cursor;
          let fallback = false;
          const seen = new Set();
          do {
            let response;
            const params = { limit: 100, modelProviders: [], archived, ...(fallback ? { sourceKinds: ["subAgentThreadSpawn"] } : {}), ...(cursor ? { cursor } : {}) };
            try { response = await this.options.api("thread/list", { ...params, ...(!fallback ? { ancestorThreadId: rootId } : {}) }); }
            catch (error) {
              if (fallback || !/ancestor|unknown field|unsupported|invalid.*param/i.test(error.message)) throw error;
              fallback = true;
              response = await this.options.api("thread/list", { ...params, sourceKinds: ["subAgentThreadSpawn"] });
            }
            if (version !== this.refreshVersion || rootId !== this.rootId) return;
            for (const thread of response.data || []) if (isAgent(thread)) this.observeThread(thread);
            cursor = response.nextCursor;
            if (cursor && seen.has(cursor)) throw new Error("App-server repeated the agents page cursor. Refresh to retry.");
            if (cursor) seen.add(cursor);
          } while (cursor);
        }
        const missingParents = new Set([...this.known.values()].filter(isAgent).map(parentId).filter(id => id && id !== rootId && !this.known.has(id)));
        await Promise.all([...missingParents].map(id => this.readAgent(id)));
        if (version !== this.refreshVersion) return;
        const descendants = new Set(this.descendants().map(({ thread }) => thread.id));
        current.tabs = current.tabs.filter(id => descendants.has(id) && this.known.get(id)?.agentState !== "deleted");
        if (!current.tabs.includes(current.selected)) current.selected = current.tabs[0] || null;
        if (this.opened && current.selected && !this.frameThreadId) this.mount(current.selected);
      } catch (error) {
        if (version === this.refreshVersion) current.error = error.message;
      } finally {
        if (version === this.refreshVersion) { current.loading = false; this.render(); }
      }
    }

    open() {
      if (!this.rootId) return;
      this.options.closeQuestion();
      this.options.closeSidebar();
      this.opened = true;
      this.current().reopen = true;
      this.layout();
      this.render();
      if (this.current().selected) this.mount(this.current().selected);
      this.persist();
      this.refresh();
      this.scheduleRefresh();
    }

    close() {
      this.unmount();
      this.opened = false;
      if (this.current()) this.current().reopen = false;
      this.layout();
      this.persist();
      this.scheduleRefresh();
    }

    scheduleRefresh() {
      clearInterval(this.refreshTimer);
      this.refreshTimer = null;
      if (this.opened) this.refreshTimer = setInterval(() => {
        if (this.connected && !document.hidden && !this.current()?.loading) this.refresh();
      }, 8000);
    }

    captureDraft() {
      try {
        const draft = element("#agent-frame").contentWindow?.CodexQuestionPane?.capture();
        const drafts = this.current()?.drafts;
        if (draft?.threadId === this.frameThreadId && drafts) {
          drafts.delete(draft.threadId);
          drafts.set(draft.threadId, draft);
          while (drafts.size > 12) drafts.delete(drafts.keys().next().value);
        }
      } catch {}
    }

    unmount() {
      this.captureDraft();
      this.frameThreadId = null;
      this.token = null;
      element("#agent-frame").src = "about:blank";
      element("#agent-frame").hidden = true;
    }

    select(threadId) {
      if (!this.descendants().some(({ thread }) => thread.id === threadId) || this.known.get(threadId)?.agentState === "deleted") return;
      if (!this.opened) this.open();
      if (!this.current().tabs.includes(threadId)) this.current().tabs.push(threadId);
      this.current().selected = threadId;
      this.loadTask(threadId);
      if (this.frameThreadId !== threadId) this.mount(threadId);
      this.persist();
      this.render();
    }

    async loadTask(threadId) {
      const known = this.known.get(threadId);
      if (!known || known.taskPrompt || known.taskUnavailable || this.taskReads.has(threadId)) return;
      const rootId = this.rootId;
      const request = (async () => {
        try {
          const parent = parentId(known);
          if (parent) {
            const spawnTurn = this.spawnTurns.get(threadId);
            let cursor;
            const seen = new Set();
            let pages = 0;
            do {
              const page = await this.options.api("thread/items/list", { threadId: parent, ...(spawnTurn ? { turnId: spawnTurn } : {}), sortDirection: "desc", limit: 100, ...(cursor ? { cursor } : {}) });
              if (rootId !== this.rootId) return;
              for (const record of page.data || []) this.observeItem(record.item, parent, true);
              if (this.known.get(threadId)?.taskPrompt) break;
              cursor = page.nextCursor;
              if (cursor && seen.has(cursor)) break;
              if (cursor) seen.add(cursor);
              pages += 1;
            } while (cursor && pages < 5);
          }
          const current = this.known.get(threadId);
          if (current && !current.taskPrompt) current.taskUnavailable = true;
        } catch (error) {
          if (this.known.get(threadId)) this.known.get(threadId).taskError = error.message;
        } finally { this.taskReads.delete(threadId); this.scheduleRender(); }
      })();
      this.taskReads.set(threadId, request);
    }

    async openAgent(threadId) {
      const rootId = this.rootId;
      if (!rootId) return;
      this.open();
      if (!this.descendants().some(({ thread }) => thread.id === threadId)) await this.readAgent(threadId);
      if (this.rootId !== rootId || !this.opened) return;
      if (!this.descendants().some(({ thread }) => thread.id === threadId)) {
        element("#agent-view-status").hidden = false;
        element("#agent-view-status").textContent = "This agent could not be found under the current session. Refresh agents to retry.";
        return;
      }
      this.select(threadId);
    }

    mount(threadId) {
      if (!threadId || !this.opened) return;
      this.unmount();
      this.frameThreadId = threadId;
      this.token = crypto.randomUUID();
      element("#agent-view-status").hidden = false;
      element("#agent-view-status").textContent = "Opening agent…";
      element("#agent-frame").src = `/?pane=agent&thread=${encodeURIComponent(threadId)}&view=${this.token}`;
    }

    closeTab(threadId) {
      const current = this.current();
      if (!current) return;
      const index = current.tabs.indexOf(threadId);
      current.tabs = current.tabs.filter(id => id !== threadId);
      if (current.selected === threadId) {
        current.selected = current.tabs[Math.max(0, index - 1)] || null;
        this.unmount();
        if (current.selected) this.mount(current.selected);
      }
      this.persist();
      this.render();
    }

    async handleMessage(event) {
      const message = event.data;
      if (event.origin !== location.origin || event.source !== element("#agent-frame").contentWindow || !this.frameThreadId || message?.paneToken !== this.token) return false;
      if (message.type === "codex:ready" && message.threadId === this.frameThreadId) {
        element("#agent-view-status").hidden = true;
        element("#agent-frame").hidden = false;
        if (message.thread) this.observeThread(message.thread);
        event.source.postMessage({ type: "codex:configure", paneToken: this.token, threadId: this.frameThreadId, draft: this.current()?.drafts.get(this.frameThreadId) }, location.origin);
      } else if (message.type === "codex:agent-event" && message.params?.threadId === this.frameThreadId) {
        this.observe(message.method, message.params);
      } else if (message.type === "codex:pane-error" && message.threadId === this.frameThreadId) {
        element("#agent-view-status").hidden = false;
        element("#agent-view-status").textContent = message.error;
        const retry = document.createElement("button");
        retry.className = "quiet-button";
        retry.textContent = "Retry";
        retry.onclick = () => this.mount(this.current()?.selected);
        element("#agent-view-status").append(retry);
      } else if (message.type === "codex:close-pane" && message.threadId === this.frameThreadId) this.closeTab(message.threadId);
      else if (message.type === "codex:open-agent") await this.openAgent(message.threadId);
      else if (message.type === "codex:open-main") {
        this.close();
        await this.options.openMain(message);
      }
      return true;
    }

    layout() {
      const anchor = this.options.capturePosition();
      element("#agents-pane").hidden = !this.opened;
      element("#agents-divider").hidden = !this.opened;
      element("#workspace-panes").classList.toggle("agents-open", this.opened);
      element("#agents-toggle").setAttribute("aria-expanded", String(this.opened));
      requestAnimationFrame(() => this.options.restorePosition(anchor));
    }

    scheduleRender() {
      if (!this.renderFrame) this.renderFrame = requestAnimationFrame(() => { this.renderFrame = null; this.revision += 1; this.render(); this.options.onChange?.(); });
    }

    describe(threadId) {
      return { thread: this.known.get(threadId), children: [...this.known.values()].filter(thread => parentId(thread) === threadId) };
    }

    render() {
      const current = this.current();
      const rows = this.descendants();
      const working = rows.filter(({ thread }) => ["Working", "Starting", "Approval required", "Waiting for input"].includes(statusOf(thread))).length;
      element("#agents-toggle").disabled = !this.rootId;
      element("#agents-count").textContent = String(rows.length);
      element("#agents-count").hidden = rows.length === 0;
      element("#agents-summary").textContent = rows.length ? `${rows.length} agents${working ? ` · ${working} active` : ""}` : "";
      element("#refresh-agents").disabled = !this.connected || Boolean(current?.loading);
      element("#agents-discovery-status").textContent = !this.connected ? "Disconnected. Agent states will refresh after reconnecting." : current?.error || (current?.loading ? "Loading agents…" : rows.length ? "" : "No subagents in this session yet.");
      if (!this.opened) return;
      element("#agents-tree").innerHTML = rows.map(({ thread, depth }) => `<button type="button" class="agent-row" data-agent-id="${escape(thread.id)}" style="--agent-depth:${Math.min(depth, 8)}" aria-current="${thread.id === current?.selected}" ${thread.agentState === "deleted" ? "disabled" : ""}><span class="agent-row-copy"><strong>${escape(nameOf(thread))}</strong><small>${escape(roleOf(thread) || `Agent ${thread.id.slice(0, 8)}`)}</small></span><span class="agent-state">${escape(statusOf(thread))}</span></button>`).join("");
      element("#agent-tabs").innerHTML = (current?.tabs || []).map(threadId => `<div class="question-tab-item"><button type="button" class="question-tab" role="tab" aria-controls="agent-frame" aria-selected="${threadId === current.selected}" data-agent-id="${escape(threadId)}">${escape(nameOf(this.known.get(threadId) || { id: threadId }))}</button><button type="button" class="question-tab-close" data-close-agent="${escape(threadId)}" title="Close agent tab" aria-label="Close agent tab">×</button></div>`).join("");
      const thread = this.known.get(current?.selected);
      element("#agent-selection").hidden = !thread;
      if (thread) {
        element("#agent-selection-name").textContent = nameOf(thread);
        element("#agent-selection-meta").textContent = [roleOf(thread), statusOf(thread), thread.model, thread.reasoningEffort].filter(Boolean).join(" · ");
      }
      element("#agent-task").hidden = !thread;
      element("#agent-task-text").textContent = thread?.taskPrompt || thread?.taskError || (this.taskReads.has(thread?.id) ? "Loading assigned task…" : "No readable task text is available locally. Native agent messages may arrive encrypted.");
      if (!this.frameThreadId) {
        element("#agent-view-status").hidden = false;
        element("#agent-view-status").textContent = rows.length ? "Choose an agent to inspect its conversation." : "Subagents appear here when Codex delegates work.";
      }
    }

    bindResize() {
      const divider = element("#agents-divider");
      const resize = value => {
        this.ratio = Math.max(30, Math.min(70, value));
        element("#workspace-panes").style.setProperty("--agent-ratio", `${this.ratio}fr`);
        element("#workspace-panes").style.setProperty("--agent-remainder", `${100 - this.ratio}fr`);
        divider.setAttribute("aria-valuenow", String(Math.round(this.ratio)));
        divider.setAttribute("aria-orientation", matchMedia("(max-width: 1000px)").matches ? "horizontal" : "vertical");
      };
      resize(50);
      matchMedia("(max-width: 1000px)").addEventListener("change", () => { resize(50); if (this.opened) this.options.closeSidebar(); });
      divider.addEventListener("pointerdown", event => { if (event.button === 0) { event.preventDefault(); divider.setPointerCapture(event.pointerId); document.body.classList.add("resizing-question"); } });
      divider.addEventListener("pointermove", event => {
        if (!divider.hasPointerCapture(event.pointerId)) return;
        const bounds = element("#workspace-panes").getBoundingClientRect();
        resize(100 * (matchMedia("(max-width: 1000px)").matches ? (event.clientY - bounds.top) / bounds.height : (event.clientX - bounds.left) / bounds.width));
      });
      divider.addEventListener("lostpointercapture", () => document.body.classList.remove("resizing-question"));
      divider.addEventListener("keydown", event => {
        if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        resize(event.key === "Home" ? 30 : event.key === "End" ? 70 : this.ratio + (["ArrowLeft", "ArrowUp"].includes(event.key) ? -5 : 5));
      });
    }
  }

  window.CodexAgents = { Controller, isAgent, parentId, nameOf };
})();
