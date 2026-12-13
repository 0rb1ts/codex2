const embeddedAgent = window.parent !== window && new URLSearchParams(location.search).get("pane") === "agent";
const embeddedHistoryOnly = embeddedAgent && new URLSearchParams(location.search).get("readonly") === "1";
const managedWorkerPane = embeddedAgent && new URLSearchParams(location.search).get("managed") === "1";
const HIDDEN_PROJECTS_KEY = "codex.web.hiddenProjects";
const COLLAPSED_PROJECTS_KEY = "codex.web.collapsedProjects";
const pageParameters = new URLSearchParams(location.search);
const threadBindings = new Map();
const managedWorkflowThreads = new Set();
const transientThreads = new Set();
const embeddedThreadId = window.parent !== window && ["question", "agent"].includes(new URLSearchParams(location.search).get("pane"))
  ? new URLSearchParams(location.search).get("thread") : null;
const embeddedPaneToken = new URLSearchParams(location.search).get("view");
const postToParent = message => window.parent.postMessage({ ...message, paneToken: embeddedPaneToken }, location.origin);
const SESSION_CACHE_LIMIT = 12;
const DRAFT_STORAGE_PREFIX = "codex.web.draft.";
const TURN_HYDRATION_CONCURRENCY = 2;
const TURN_HYDRATION_PAGE_SIZE = 100;
const MATH_FORMAT_INSTRUCTIONS = "For mathematical expressions in answers, use $...$ for inline math and $$...$$ for display math with valid LaTeX. Do not use backticks or code fences to format mathematics. Keep actual code in code fences and code identifiers in backticks. This is a presentation preference, not a request to add mathematics to non-mathematical answers.";
if (embeddedThreadId) document.body.classList.add("embedded-question", "sidebar-collapsed");
if (embeddedAgent) document.body.classList.add("embedded-agent");
if (embeddedHistoryOnly) document.body.classList.add("history-only");

function readCollapsedProjects() {
  try {
    const saved = JSON.parse(localStorage.getItem(COLLAPSED_PROJECTS_KEY) || "[]");
    return new Set(Array.isArray(saved) ? saved : []);
  } catch {
    return new Set();
  }
}

function readHiddenProjects() {
  try {
    const saved = JSON.parse(localStorage.getItem(HIDDEN_PROJECTS_KEY) || "[]");
    return new Set((Array.isArray(saved) ? saved : []).filter((path) => typeof path === "string" && path.trim()).map(normalizeProjectPath));
  } catch {
    return new Set();
  }
}

const state = {
  socket: null,
  rpc: null,
  threads: [],
  threadsNextCursor: null,
  archived: false,
  threadsQueryVersion: 0,
  threadsLoadingMore: false,
  threadTurnsCursor: null,
  loadingOlderTurns: false,
  olderTurnsPromise: null,
  threadOpenRequestId: 0,
  threadOpenTarget: null,
  searchTimer: null,
  models: [],
  activeThread: null,
  activeThreadArchived: false,
  items: [],
  running: false,
  turnId: null,
  runtimes: new Map(),
  renderFrame: null,
  activityTimer: null,
  reconnectTimer: null,
  reconnectDelay: 1000,
  connected: false,
  disposing: false,
  account: null,
  accountKnown: false,
  requiresOpenaiAuth: null,
  accountReadVersion: 0,
  accountError: "",
  login: null,
  loginBusy: false,
  loginError: "",
  loginNotice: "",
  loginCompletions: new Map(),
  allowedLoginMethods: null,
  creating: false,
  diff: "",
  pendingImages: [],
  approval: null,
  approvals: [],
  activity: [],
  activitySeq: 0,
  activityFilter: "all",
  activityScope: "session",
  activityQuery: "",
  activityExpanded: new Set(),
  search: "",
  collapsedProjects: readCollapsedProjects(),
  hiddenProjects: readHiddenProjects(),
  branches: {},
  branchRevision: 0,
  historyBusy: new Set(),
  forkOperation: null,
  drafts: new Map(),
  turnHydrationQueue: [],
  turnHydrationActive: 0,
  turnHydrationSequence: 0,
  messageIndexGeneration: 0,
  messageIndex: null,
  questionContext: null,
  expandWorking: localStorage.getItem("codex.web.expandWorking") === "true",
  mathInInlineCode: localStorage.getItem("codex.web.mathInInlineCode") === "true",
  mathInCodeBlocks: localStorage.getItem("codex.web.mathInCodeBlocks") === "true",
  mathOutputFormat: localStorage.getItem("codex.web.mathOutputFormat") !== "false",
  approvalPolicy: localStorage.getItem("codex.web.approvalPolicy") || "",
  newSessionPermissions: localStorage.getItem("codex.web.permissions") || "",
  newSessionModel: localStorage.getItem("codex.web.newSessionModel") || "",
  newSessionEffort: localStorage.getItem("codex.web.newSessionEffort") || "",
};

const permissionPresets = [
  { id: ":read-only", label: "Read Only", sandbox: "readOnly", approval: "on-request", detail: "Read files. Ask before editing files or accessing the network." },
  { id: ":workspace", label: "Default", sandbox: "workspaceWrite", approval: "on-request", detail: "Read, edit and run commands in the workspace. Ask for additional access." },
  { id: ":danger-full-access", label: "Full Access", sandbox: "dangerFullAccess", approval: "never", detail: "Read, edit and run commands outside the workspace and access the network without asking." },
];
const pendingPermissionUpdates = new Map();

const $ = (selector) => document.querySelector(selector);
const icon = (name, className = "") => `<svg class="ui-icon${className ? ` ${className}` : ""}" aria-hidden="true"><use href="#icon-${name}" /></svg>`;
const esc = (value = "") => String(value).replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char]));
CodexTranscript.setMathOptions({ inlineCode: state.mathInInlineCode, codeBlocks: state.mathInCodeBlocks });
const transcript = new CodexTranscript.View($("#conversation"), $("#follow-latest"));

function touchCacheEntry(cache, key, value) {
  cache.delete(key);
  cache.set(key, value);
  return value;
}

function runtimeIsBusy(runtime) {
  return Boolean(runtime.running || runtime.sending || runtime.stopping || runtime.inflight
    || runtime.activeItems.size || runtime.pending.size || runtime.pendingSteers.size);
}

function protectedThreadIds() {
  return new Set([
    state.activeThread?.thread?.id,
    state.threadOpenTarget,
    embeddedThreadId,
    questionPane?.threadId,
    ...questionTabs(),
  ].filter(Boolean));
}

function persistDraft(threadId, draft) {
  try {
    sessionStorage.setItem(`${DRAFT_STORAGE_PREFIX}${threadId}`, JSON.stringify(draft));
    return true;
  } catch {
    return false;
  }
}

function saveSessionDraft(threadId, draft) {
  if (!threadId) return;
  const hasContent = Boolean(draft?.text || draft?.images?.length);
  if (!hasContent) {
    state.drafts.delete(threadId);
    try { sessionStorage.removeItem(`${DRAFT_STORAGE_PREFIX}${threadId}`); } catch {}
    return;
  }
  touchCacheEntry(state.drafts, threadId, draft);
  persistDraft(threadId, draft);
  pruneSessionCaches();
}

function loadSessionDraft(threadId) {
  if (!threadId) return null;
  const cached = state.drafts.get(threadId);
  if (cached) {
    touchCacheEntry(state.drafts, threadId, cached);
    pruneSessionCaches();
    return cached;
  }
  try {
    const saved = JSON.parse(sessionStorage.getItem(`${DRAFT_STORAGE_PREFIX}${threadId}`) || "null");
    if (saved && (saved.text || saved.images?.length)) {
      touchCacheEntry(state.drafts, threadId, saved);
      pruneSessionCaches();
      return saved;
    }
  } catch {}
  return null;
}

function pruneSessionCaches() {
  const protectedIds = protectedThreadIds();
  for (const [threadId, runtime] of state.runtimes) {
    if (state.runtimes.size <= SESSION_CACHE_LIMIT) break;
    if (!protectedIds.has(threadId) && !runtimeIsBusy(runtime)) state.runtimes.delete(threadId);
  }
  for (const [threadId, draft] of state.drafts) {
    if (state.drafts.size <= SESSION_CACHE_LIMIT) break;
    if (!protectedIds.has(threadId) && persistDraft(threadId, draft)) state.drafts.delete(threadId);
  }
}

function unsubscribeInactiveThread(threadId) {
  if (!threadId || threadId === state.activeThread?.thread?.id || threadId === state.threadOpenTarget) return;
  api("thread/unsubscribe", { threadId }).catch((error) => console.warn(`thread/unsubscribe failed for ${threadId}`, error));
}

function runtimeFor(threadId = state.activeThread?.thread?.id) {
  if (!threadId) return null;
  if (!state.runtimes.has(threadId)) state.runtimes.set(threadId, {
    running: false, sending: false, stopping: false, turnId: null, startedAt: null,
    phase: "working", detail: "", activeItems: new Map(), completedTurns: new Set(), pending: new Map(), pendingSteers: new Map(), turns: new Map(), turnHydration: new Map(), tokenUsage: null,
  });
  const runtime = touchCacheEntry(state.runtimes, threadId, state.runtimes.get(threadId));
  pruneSessionCaches();
  return runtime;
}

function syncRuntime() {
  const runtime = runtimeFor();
  state.running = Boolean(runtime?.running || runtime?.sending);
  state.turnId = runtime?.turnId || null;
}

function rememberTurn(runtime, turn) {
  const previous = runtime.turns.get(turn.id) || {};
  const startedAt = turn.startedAt != null ? turn.startedAt * 1000 : previous.startedAt ?? (turn.status === "inProgress" ? Date.now() : null);
  const completedAt = turn.completedAt != null ? turn.completedAt * 1000 : previous.completedAt ?? (turn.status !== "inProgress" && previous.status === "inProgress" ? Date.now() : null);
  runtime.turns.set(turn.id, { status: turn.status, startedAt, completedAt, error: turn.error ?? previous.error, itemsView: turn.itemsView || previous.itemsView,
    durationMs: turn.durationMs ?? previous.durationMs ?? (startedAt != null && completedAt != null ? completedAt - startedAt : null) });
}

function activityPhase(item) {
  return ({ reasoning: "thinking", agentMessage: "responding", plan: "planning",
    commandExecution: "command", fileChange: "files", mcpToolCall: "tools",
    dynamicToolCall: "tools", collabAgentToolCall: "agents", contextCompaction: "compacting",
    webSearch: "searching", imageGeneration: "images", sleep: "waiting" })[item?.type] || "working";
}

function pushActivity(method, params) {
  const at = Date.now();
  const streamKey = method.includes("delta")
    ? [method, params?.threadId || params?.thread?.id || "", params?.turnId || params?.turn?.id || "", params?.itemId || params?.item?.id || ""].join("|")
    : "";
  if (streamKey) {
    const index = state.activity.findIndex(event => event.streamKey === streamKey && at - event.at < 5_000);
    if (index >= 0) {
      const [event] = state.activity.splice(index, 1);
      event.at = at;
      event.params = params;
      event.count = (event.count || 1) + 1;
      state.activity.unshift(event);
      return;
    }
  }
  state.activity.unshift({ id: ++state.activitySeq, method, params, at, streamKey, count: 1 });
  state.activity.length = Math.min(state.activity.length, 240);
}

function renderActivity() {
  const runtime = runtimeFor();
  const active = Boolean(runtime?.running || runtime?.sending);
  const approval = state.approvals.some((request) => request.params?.threadId === state.activeThread?.thread?.id);
  const phase = !state.rpc ? "offline" : approval ? "approval" : runtime?.stopping ? "stopping" : runtime?.sending && !runtime?.running ? "sending" : runtime?.phase || "working";
  const labels = { working: "Working", thinking: "Thinking", responding: "Writing response", planning: "Planning", command: "Running command", files: "Applying changes", tools: "Using tools", agents: "Working with agents", compacting: "Compacting context", searching: "Searching", images: "Generating image", waiting: "Waiting", sending: "Sending message", stopping: "Stopping", approval: "Waiting for approval", offline: "Disconnected", retrying: "Retrying" };
  $("#run-state").hidden = !active && !approval;
  $("#run-state").dataset.phase = phase;
  $("#run-state-label").textContent = labels[phase] || "Working";
  const detail = phase === "offline" ? "Run state will sync after reconnecting" : runtime?.detail || "";
  $("#run-state-detail").textContent = detail;
  $("#run-state-detail").title = detail;
  $("#run-state-time").textContent = active && runtime?.startedAt ? CodexTranscript.duration(Date.now() - runtime.startedAt) : "";
  $("#conversation").setAttribute("aria-busy", String(active));
  transcript.updateWorkLabels(runtime?.turns);
  if (active && !document.hidden && !state.activityTimer) state.activityTimer = setInterval(renderActivity, 1000);
  if ((!active || document.hidden) && state.activityTimer) { clearInterval(state.activityTimer); state.activityTimer = null; }
}

function scheduleChatRender() {
  if (state.renderFrame != null) return;
  state.renderFrame = requestAnimationFrame(() => {
    state.renderFrame = null;
    renderConversation();
    renderActivity();
  });
}

function turnErrorText(error) {
  if (!error) return "";
  if (typeof error === "string") return error;
  const info = error.codexErrorInfo === "other" ? null : error.codexErrorInfo;
  return [error.message, error.additionalDetails, info ? JSON.stringify(info, null, 2) : ""].filter(Boolean).join("\n\n");
}

function hydrateTurnItems(turns, { placeholders = false } = {}) {
  return turns.flatMap((turn) => {
    let sawUserMessage = false;
    const items = (turn.items || []).map((item, index, all) => {
      const steer = item.type === "userMessage" && sawUserMessage;
      if (item.type === "userMessage") sawUserMessage = true;
      return {
        item: turn.status !== "inProgress" && item.status === "inProgress" ? { ...item, status: turn.status } : item, turnId: turn.id,
        live: turn.status === "inProgress" && (item.status === "inProgress" || (index === all.length - 1 && ["reasoning", "agentMessage"].includes(item.type))),
        interrupted: turn.status === "interrupted" && index === all.length - 1,
        steer,
      };
    });
    if (placeholders && turn.itemsView === "summary") {
      const finalIndex = items.findIndex((entry) => entry.item.type === "agentMessage");
      const placeholder = {
        turnId: turn.id,
        lazy: true,
        item: { id: `work-placeholder-${turn.id}`, type: "workPlaceholder", hydrationStatus: "idle" },
      };
      items.splice(finalIndex >= 0 ? finalIndex : items.length, 0, placeholder);
    }
    if (["failed", "interrupted"].includes(turn.status)) items.push({ turnId: turn.id, item: { id: `turn-status-${turn.id}`, type: "turnStatus", status: turn.status, message: turnErrorText(turn.error) } });
    return items;
  });
}

function workPlaceholder(threadId, turnId) {
  if (threadId !== state.activeThread?.thread?.id) return null;
  return state.items.find((entry) => entry.turnId === turnId && entry.item.type === "workPlaceholder") || null;
}

function setTurnHydrationStatus(threadId, turnId, status, error = "") {
  const runtime = state.runtimes.get(threadId);
  runtime?.turnHydration.set(turnId, status);
  const placeholder = workPlaceholder(threadId, turnId);
  if (placeholder) {
    placeholder.item = { ...placeholder.item, hydrationStatus: status, error };
    placeholder.revision = (placeholder.revision || 0) + 1;
  }
}

function replaceHydratedTurn(threadId, turnId, items) {
  if (threadId !== state.activeThread?.thread?.id) return;
  const runtime = state.runtimes.get(threadId);
  if (!runtime?.turns.has(turnId)) return;
  const metadata = runtime.turns.get(turnId) || {};
  const hydrated = hydrateTurnItems([{
    id: turnId,
    status: metadata.status || "completed",
    startedAt: metadata.startedAt == null ? null : metadata.startedAt / 1000,
    completedAt: metadata.completedAt == null ? null : metadata.completedAt / 1000,
    durationMs: metadata.durationMs,
    error: metadata.error,
    itemsView: "full",
    items,
  }]);
  const current = state.items.filter((entry) => entry.turnId === turnId && entry.item.type !== "workPlaceholder");
  const currentById = new Map(current.map((entry) => [entry.item.clientId || entry.item.id, entry]));
  const merged = hydrated.map((entry) => {
    const existing = currentById.get(entry.item.clientId || entry.item.id);
    if (!existing) return entry;
    currentById.delete(entry.item.clientId || entry.item.id);
    return existing.live || existing.pending || existing.revision != null || runtime.activeItems.has(existing.item.id)
      ? existing
      : entry;
  });
  for (const entry of current.filter((entry) => currentById.has(entry.item.clientId || entry.item.id))) {
    const finalIndex = merged.findIndex((candidate) => candidate.item.type === "agentMessage" && candidate.item.phase === "final_answer");
    if (entry.item.type === "userMessage" && !entry.steer) merged.unshift(entry);
    else merged.splice(finalIndex >= 0 ? finalIndex : merged.length, 0, entry);
  }
  const firstIndex = state.items.findIndex((entry) => entry.turnId === turnId);
  const retained = state.items.filter((entry) => entry.turnId !== turnId);
  const insertionIndex = firstIndex < 0
    ? retained.length
    : state.items.slice(0, firstIndex).filter((entry) => entry.turnId !== turnId).length;
  retained.splice(insertionIndex, 0, ...merged);
  state.items = retained;
  runtime.turns.set(turnId, { ...metadata, itemsView: "full" });
  runtime.turnHydration.set(turnId, "full");
  renderConversation(true);
  if (!$("#inspector").hidden) renderInspector();
}

function isCurrentTurnHydration(task) {
  return task.threadId === state.activeThread?.thread?.id
    && task.requestId === state.threadOpenRequestId
    && task.runtime === state.runtimes.get(task.threadId)
    && Boolean(workPlaceholder(task.threadId, task.turnId));
}

async function fetchTurnItems(task) {
  const items = [];
  let cursor = null;
  const seen = new Set();
  do {
    if (!isCurrentTurnHydration(task)) return null;
    const response = await api("thread/items/list", {
      threadId: task.threadId,
      turnId: task.turnId,
      limit: TURN_HYDRATION_PAGE_SIZE,
      sortDirection: "asc",
      ...(cursor ? { cursor } : {}),
    });
    if (!isCurrentTurnHydration(task)) return null;
    items.push(...(response.data || []).map((entry) => entry.item));
    const nextCursor = response.nextCursor || null;
    if (nextCursor && seen.has(nextCursor)) throw new Error("App-server returned a repeated item cursor");
    if (nextCursor) seen.add(nextCursor);
    cursor = nextCursor;
  } while (cursor);
  return items;
}

function pumpTurnHydrationQueue() {
  state.turnHydrationQueue.sort((left, right) => right.priority - left.priority || left.sequence - right.sequence);
  while (state.turnHydrationActive < TURN_HYDRATION_CONCURRENCY && state.turnHydrationQueue.length) {
    const task = state.turnHydrationQueue.shift();
    if (!isCurrentTurnHydration(task)) continue;
    state.turnHydrationActive += 1;
    setTurnHydrationStatus(task.threadId, task.turnId, "loading");
    renderConversation(true);
    fetchTurnItems(task)
      .then((items) => {
        if (items && isCurrentTurnHydration(task)) replaceHydratedTurn(task.threadId, task.turnId, items);
      })
      .catch((error) => {
        if (isCurrentTurnHydration(task)) {
          setTurnHydrationStatus(task.threadId, task.turnId, "failed", error.message);
          renderConversation(true);
          console.warn(`Could not load activity for ${task.turnId}`, error);
        }
      })
      .finally(() => {
        state.turnHydrationActive -= 1;
        pumpTurnHydrationQueue();
      });
  }
}

function requestTurnHydration(turnId, priority = 50) {
  const threadId = state.activeThread?.thread?.id;
  const runtime = runtimeFor(threadId);
  if (!threadId || !runtime || !workPlaceholder(threadId, turnId)) return;
  const status = runtime.turnHydration.get(turnId);
  if (status === "failed" && priority < 100) return;
  if (["queued", "loading", "full"].includes(status)) {
    const queued = state.turnHydrationQueue.find((task) => task.threadId === threadId && task.turnId === turnId && isCurrentTurnHydration(task));
    if (queued) queued.priority = Math.max(queued.priority, priority);
    return;
  }
  runtime.turnHydration.set(turnId, "queued");
  state.turnHydrationQueue.push({ threadId, turnId, runtime, requestId: state.threadOpenRequestId, priority, sequence: state.turnHydrationSequence++ });
  pumpTurnHydrationQueue();
}

function hydrateLoadedTurnDetails(priority = 70) {
  const turnIds = [...new Set(state.items.filter((entry) => entry.item.type === "workPlaceholder").map((entry) => entry.turnId))];
  turnIds.reverse().forEach((turnId, index) => requestTurnHydration(turnId, priority - index));
}

function prefetchRecentTurnDetails(turns) {
  const threadId = state.activeThread?.thread?.id;
  const requestId = state.threadOpenRequestId;
  const recent = [...turns].reverse().filter((turn) => turn.itemsView === "summary").slice(0, 3).map((turn) => turn.id);
  const schedule = window.requestIdleCallback || ((callback) => window.setTimeout(callback, 80));
  schedule(() => {
    if (threadId === state.activeThread?.thread?.id && requestId === state.threadOpenRequestId) recent.forEach((turnId, index) => requestTurnHydration(turnId, 20 - index));
  });
}

class JsonRpc {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Set();
    socket.addEventListener("message", (event) => this.receive(event.data));
    socket.addEventListener("close", () => {
      for (const entry of this.pending.values()) entry.reject(new Error("Connection closed"));
      this.pending.clear();
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  notify(method, params) {
    this.socket.send(JSON.stringify(params === undefined ? { method } : { method, params }));
  }

  respond(id, result) {
    this.socket.send(JSON.stringify({ id, result }));
  }

  reject(id, code, message) {
    this.socket.send(JSON.stringify({ id, error: { code, message } }));
  }

  receive(raw) {
    let message;
    try { message = JSON.parse(raw); } catch { return; }
    if (message.type === "bridgeError") {
      setConnection("error", message.message || "Local app-server is unavailable");
      return;
    }
    if (message.id !== undefined && message.method) {
      handleServerRequest(message);
      return;
    }
    if (message.id !== undefined) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      if (message.error) entry.reject(Object.assign(new Error(message.error.message || `${entry.method} failed`), { code: message.error.code, data: message.error.data }));
      else entry.resolve(message.result);
      return;
    }
    if (message.method) handleNotification(message.method, message.params || {});
  }
}

function setConnection(mode, label) {
  state.connected = mode === "online";
  if (!state.connected) {
    for (const pending of pendingPermissionUpdates.values()) pending.reject(new Error("Disconnected before permissions were confirmed. Reconnect and check the session settings."));
    pendingPermissionUpdates.clear();
  }
  agentsView.connection(state.connected);
  graphView.connection(state.connected);
  const dot = $("#connection-dot");
  dot.className = `status-dot ${mode}`;
  $("#connection-label").textContent = label || (mode === "online" ? "Connected" : "Connecting");
  renderAccount();
  renderBackendNotice();
  renderLoginDialog();
}

function syncThemeControl() {
  const dark = document.documentElement.dataset.theme === "dark";
  const label = `Switch to ${dark ? "light" : "dark"} theme`;
  const button = $("#theme-toggle");
  button.querySelector("use")?.setAttribute("href", dark ? "#icon-sun" : "#icon-moon");
  button.title = label;
  button.setAttribute("aria-label", label);
  button.setAttribute("aria-pressed", String(dark));
  syncGlobalSettings();
}

function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem("codex.web.theme", theme); } catch {}
  syncThemeControl();
}

function toggleTheme() {
  setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
}

function syncWorkViewControl() {
  const button = $("#work-view-toggle");
  const label = state.expandWorking ? "Collapse all Working sections" : "Expand all Working sections";
  button.title = label;
  button.setAttribute("aria-label", label);
  button.setAttribute("aria-pressed", String(state.expandWorking));
  syncGlobalSettings();
}

function setWorkView(expanded) {
  if (state.expandWorking === expanded) return;
  state.expandWorking = expanded;
  syncWorkViewControl();
  renderConversation();
  if (state.expandWorking) hydrateLoadedTurnDetails();
}

function toggleWorkView() {
  setWorkView(!state.expandWorking);
  try { localStorage.setItem("codex.web.expandWorking", String(state.expandWorking)); } catch {}
}

function toast(message, kind = "info") {
  const node = document.createElement("div");
  node.className = `toast ${kind}`;
  node.setAttribute("role", kind === "error" ? "alert" : "status");
  node.innerHTML = `<span class="toast-message"></span><div class="toast-actions"><button type="button" class="icon-button" data-toast-copy title="Copy message" aria-label="Copy message">${icon("copy")}</button><button type="button" class="icon-button" data-toast-close title="Dismiss notification" aria-label="Dismiss notification">${icon("close")}</button></div>`;
  const text = String(message);
  node.querySelector(".toast-message").textContent = text;
  node.querySelector("[data-toast-copy]").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(text);
      button.title = "Copied";
      button.setAttribute("aria-label", "Copied");
    } catch {
      button.title = "Could not copy. Select the message and copy it manually.";
      button.setAttribute("aria-label", button.title);
    }
  });
  node.querySelector("[data-toast-close]").addEventListener("click", () => node.remove());
  const modal = [...document.querySelectorAll("dialog:modal")].at(-1);
  let root = modal ? modal.querySelector(":scope > .toast-root") : $("#toast-root");
  if (!root) {
    root = document.createElement("div");
    root.className = "toast-root";
    root.setAttribute("aria-live", "polite");
    modal.append(root);
    modal.addEventListener("close", () => {
      $("#toast-root").append(...root.children);
      root.remove();
    }, { once: true });
  }
  root.append(node);
  if (kind !== "error") window.setTimeout(() => node.remove(), 4200);
}

function isMissingThread(error) {
  return [-32600, -32602].includes(error.code)
    && /\bthread\b.*\b(?:not loaded|not found|does not exist)\b|\bunknown thread\b|\bno rollout found for thread\b/i.test(error.message);
}

function api(method, params) {
  if (!state.rpc) return Promise.reject(new Error("Not connected to the local app-server"));
  return state.rpc.request(method, params);
}

function reconnect() {
  if (state.disposing || state.reconnectTimer) return;
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    connect().catch(() => reconnect());
  }, state.reconnectDelay);
  state.reconnectDelay = Math.min(state.reconnectDelay * 2, 15000);
}

async function connect() {
  setConnection("connecting", "Connecting");
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(`${protocol}//${location.host}/ws`);
  state.socket = socket;
  socket.addEventListener("close", () => {
    if (state.socket !== socket) return;
    setConnection("error", "Disconnected");
    state.rpc = null;
    state.approvals = [];
    state.approval = null;
    renderApproval();
    renderHeader();
    reconnect();
  });
  try {
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", () => reject(new Error("Could not open the local bridge")), { once: true });
      socket.addEventListener("close", () => reject(new Error("Local bridge closed before connecting")), { once: true });
    });
    state.rpc = new JsonRpc(socket);
    await api("initialize", {
      clientInfo: { name: "codex-web-ui", title: "Codex Web", version: "0.1.0" },
      capabilities: { experimentalApi: true, requestAttestation: false, mcpServerOpenaiFormElicitation: true },
    });
    state.rpc.notify("initialized");
  } catch (error) {
    if (state.socket === socket) state.rpc = null;
    socket.close();
    renderHeader();
    throw error;
  }
  state.reconnectDelay = 1000;
  setConnection("online", "Connected");
  loadLoginRequirements();
  renderHeader();
  if (state.activeThread) await openThread(state.activeThread.thread.id, true);
  await loadBranchLinks();
  if (embeddedThreadId && !state.activeThread) await openThread(embeddedThreadId);
  await Promise.allSettled([loadModels(), refreshThreads(), loadAccount()]);
  if (!embeddedThreadId) {
    recoverLoadedForks().catch(error => toast(error.message, "error"));
    const previousThread = sessionStorage.getItem("codex.web.normalThread");
    if (!state.activeThread && previousThread) await openThread(previousThread);
  }
}

class TemporaryQuestion {
  constructor() { this.ticket = 0; this.entries = new Map(); this.turns = new Map(); }

  async release(threadId, turnId) {
    if (!threadId) return;
    if (turnId) { try { await api("turn/interrupt", { threadId, turnId }); } catch {} }
    try { await api("thread/unsubscribe", { threadId }); } catch {}
  }

  close() {
    this.ticket += 1;
    void this.release(this.threadId, this.running ? this.turnId : null);
    this.view?.destroy();
    this.root?.remove();
    this.root = null;
    this.view = null;
    this.threadId = null;
    this.turnId = null;
    this.running = false;
    this.entries.clear();
    this.turns.clear();
  }

  async open(source, question = "") {
    this.close();
    const ticket = this.ticket;
    this.sourceId = source.id;
    this.root = document.createElement("section");
    this.root.className = "btw-panel";
    this.root.setAttribute("role", "region");
    this.root.setAttribute("aria-label", "Temporary question");
    this.root.innerHTML = `<header><div><span class="eyebrow">/BTW</span><h2>Temporary question</h2></div><button type="button" class="quiet-button" data-btw-close aria-label="Close temporary question">${icon("close")}</button></header><p class="btw-explanation">Uses a snapshot of this conversation. Messages are not saved in session history or sent to the original task. Closing discards this question.</p><div class="btw-transcript conversation"></div><button type="button" class="follow-latest" data-btw-follow hidden><span>Back to bottom</span></button><div class="btw-status" role="status">Preparing temporary context…</div><form><textarea rows="2" aria-label="Temporary question message" placeholder="Ask about this task without changing it…"></textarea><button type="submit" class="quiet-button" disabled>Ask</button></form>`;
    document.body.append(this.root);
    const area = this.root.querySelector(".btw-transcript");
    this.view = new CodexTranscript.View(area, this.root.querySelector("[data-btw-follow]"));
    this.root.querySelector("[data-btw-close]").onclick = () => this.close();
    this.root.querySelector("[data-btw-follow]").onclick = () => this.view?.pin();
    this.root.querySelector("form").onsubmit = event => { event.preventDefault(); void this.submit(); };
    const input = this.root.querySelector("textarea");
    input.value = question;
    input.addEventListener("keydown", event => { if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); void this.submit(); } });
    try {
      const created = await api("thread/fork", {
        threadId: source.id, ephemeral: true, excludeTurns: true, threadSource: "web_btw", sandbox: "read-only", approvalPolicy: "never",
        config: { "thread_unload_delay_secs": 1, "features.multi_agent": false, "features.multi_agent_v2": false },
        developerInstructions: "Answer only the temporary side question using the inherited conversation snapshot. The original task continues separately. Do not repeat or continue its work, edit files, perform external writes, manage workflows, or report outcomes for the source task. This conversation is temporary and must not store user preferences or task memory.",
      });
      transientThreads.add(created.thread.id);
      while (transientThreads.size > 256) transientThreads.delete(transientThreads.values().next().value);
      if (ticket !== this.ticket) { void this.release(created.thread.id); return; }
      this.threadId = created.thread.id;
      this.view.reset(this.threadId);
      this.root.querySelector("button[type=submit]").disabled = false;
      this.root.querySelector(".btw-status").textContent = "Temporary · original task unchanged";
      input.focus();
      if (question.trim()) await this.submit();
    } catch (error) {
      if (ticket === this.ticket && this.root) this.root.querySelector(".btw-status").textContent = error.message;
    }
  }

  async submit() {
    if (!this.root || !this.threadId || this.running) return;
    const input = this.root.querySelector("textarea");
    const text = input.value.trim();
    if (!text) return;
    const ticket = this.ticket, threadId = this.threadId;
    this.running = true;
    this.root.querySelector("button[type=submit]").disabled = true;
    this.root.querySelector(".btw-status").textContent = "Thinking…";
    try {
      const response = await api("turn/start", { threadId, input: [{ type: "text", text }], clientUserMessageId: crypto.randomUUID() });
      if (ticket !== this.ticket) { void this.release(threadId, response.turn?.id); return; }
      this.turnId = response.turn?.id || this.turnId;
      if (input.value.trim() === text) input.value = "";
    } catch (error) {
      if (ticket !== this.ticket || !this.root) return;
      this.running = false;
      this.root.querySelector(".btw-status").textContent = error.message;
      this.root.querySelector("button[type=submit]").disabled = false;
    }
  }

  notification(method, params) {
    if (!this.threadId || params.threadId !== this.threadId) return false;
    if (method === "turn/started") {
      this.turnId = params.turn.id;
      this.turns.set(params.turn.id, { ...params.turn, startedAt: Date.now() });
    }
    if (method === "item/started" || method === "item/completed") this.entries.set(params.item.id, { item: params.item, turnId: params.turnId });
    if (method === "item/agentMessage/delta") {
      const entry = this.entries.get(params.itemId) || { item: { id: params.itemId, type: "agentMessage", text: "" }, turnId: params.turnId };
      entry.item.text = (entry.item.text || "") + params.delta;
      entry.revision = (entry.revision || 0) + 1;
      this.entries.set(params.itemId, entry);
    }
    if (method === "item/commandExecution/outputDelta") {
      const entry = this.entries.get(params.itemId);
      if (entry) { entry.item.aggregatedOutput = (entry.item.aggregatedOutput || "") + params.delta; entry.revision = (entry.revision || 0) + 1; }
    }
    if (method === "turn/completed") {
      this.running = false;
      this.turns.set(params.turn.id, params.turn);
      for (const item of params.turn.items || []) this.entries.set(item.id, { item, turnId: params.turn.id });
      this.root.querySelector(".btw-status").textContent = params.turn.error?.message || "Temporary · close to discard";
      this.root.querySelector("button[type=submit]").disabled = false;
    }
    if (method === "error") this.root.querySelector(".btw-status").textContent = params.error?.message || "The temporary request failed.";
    this.view.render([...this.entries.values()], { threadId: this.threadId, turns: this.turns, running: this.running });
    return true;
  }
}

const temporaryQuestion = new TemporaryQuestion();
window.addEventListener("pagehide", () => temporaryQuestion.close());
const questionPane = { ticket: 0, threadId: null, rootId: null, tabsByRoot: new Map(), closedByRoot: new Map(), drafts: new Map(), argument: "", token: null, configured: false };
const graphView = new CodexGraph.Controller({ api, openAgent: threadId => agentsView.openAgent(threadId), onDefaultChange: syncGlobalSettings });
const agentsView = new CodexAgents.Controller({
  api,
  onChange: () => { if (state.items.some(entry => ["subAgentActivity", "collabAgentToolCall"].includes(entry.item.type))) renderConversation(true); },
  closeQuestion: closeQuestionPane,
  closeSidebar: closeMobileSidebar,
  capturePosition: () => ({ threadId: state.activeThread?.thread?.id, anchor: transcript.captureAnchor(), follow: transcript.follow }),
  restorePosition: position => { if (position.threadId === state.activeThread?.thread?.id) transcript.restorePosition(position.follow, position.anchor); },
  askParent: thread => {
    state.questionContext = { label: "Selected agent", quote: `Subagent: ${CodexAgents.nameOf(thread)}\nThread: ${thread.id}\nRole: ${thread.agentRole || "unspecified"}`, pending: true, threadId: state.activeThread?.thread?.id };
    renderQuestionContext();
    $("#composer-input").focus();
  },
  openMain: async message => {
    if (message.draft) saveSessionDraft(message.threadId, message.draft);
    if (message.fork) await createIndependentFork({ sourceId: state.activeThread?.thread?.id, targetId: message.threadId });
    else await openThread(message.threadId);
    await refreshThreads();
  },
});

function questionRootId(threadId) {
  let rootId = state.branches[threadId]?.parentId;
  const visited = new Set([threadId]);
  while (state.branches[rootId]?.kind === "question" && !visited.has(rootId)) {
    visited.add(rootId);
    rootId = state.branches[rootId].parentId;
  }
  return rootId;
}

function questionTabs(rootId = questionPane.rootId) {
  if (!rootId) return [];
  if (!questionPane.tabsByRoot.has(rootId)) questionPane.tabsByRoot.set(rootId, []);
  return questionPane.tabsByRoot.get(rootId);
}

function syncQuestionTabs(rootId) {
  const tabs = questionTabs(rootId);
  const available = tabs.filter(threadId => state.branches[threadId]?.kind === "question" && questionRootId(threadId) === rootId);
  tabs.splice(0, tabs.length, ...available);
  const closed = questionPane.closedByRoot.get(rootId) || new Set();
  for (const link of Object.values(state.branches)) {
    if (link.kind === "question" && questionRootId(link.threadId) === rootId && !closed.has(link.threadId) && !tabs.includes(link.threadId)) tabs.push(link.threadId);
  }
  return tabs;
}

function registerQuestionTab(threadId, rootId = questionPane.rootId) {
  if (!rootId) return;
  questionPane.closedByRoot.get(rootId)?.delete(threadId);
  const tabs = questionTabs(rootId);
  if (!tabs.includes(threadId)) tabs.push(threadId);
}

function renderQuestionTabs() {
  const tabs = $("#question-tabs");
  tabs.replaceChildren(...questionTabs().map((threadId, index) => {
    const threadName = state.threads.find(thread => thread.id === threadId)?.name?.replace(/^Question:\s*/, "") || "Question";
    const name = `${index + 1}. ${threadName}`;
    const item = document.createElement("div");
    item.className = "question-tab-item";
    const button = document.createElement("button");
    button.className = "question-tab";
    button.type = "button";
    button.role = "tab";
    button.setAttribute("aria-selected", String(threadId === questionPane.threadId));
    button.setAttribute("aria-controls", "question-frame");
    button.dataset.questionThreadId = threadId;
    button.title = name;
    button.textContent = name;
    const close = document.createElement("button");
    close.className = "question-tab-close";
    close.type = "button";
    close.dataset.closeQuestionThreadId = threadId;
    close.title = `Close ${name}`;
    close.setAttribute("aria-label", `Close ${name}`);
    close.innerHTML = icon("close");
    item.append(button, close);
    return item;
  }));
  requestAnimationFrame(() => tabs.querySelector('.question-tab[aria-selected="true"]')?.closest(".question-tab-item")?.scrollIntoView({ block: "nearest", inline: "nearest" }));
}

function rememberQuestionDraft() {
  const frame = $("#question-frame");
  if (questionPane.threadId && frame.contentWindow?.CodexQuestionPane) {
    const draft = frame.contentWindow.CodexQuestionPane.capture();
    if (draft.threadId === questionPane.threadId) questionPane.drafts.set(questionPane.threadId, draft);
  }
}

function closeQuestionPane() {
  const anchor = transcript.captureAnchor(), follow = transcript.follow;
  const sourceId = state.activeThread?.thread?.id;
  rememberQuestionDraft();
  questionPane.ticket += 1;
  questionPane.threadId = null;
  questionPane.rootId = null;
  $("#question-frame").src = "about:blank";
  $("#question-frame").hidden = true;
  $("#question-pane").hidden = true;
  $("#question-divider").hidden = true;
  $("#workspace-panes").classList.remove("question-open");
  renderThreads();
  requestAnimationFrame(() => { if (state.activeThread?.thread?.id === sourceId) transcript.restorePosition(follow, anchor); });
}

function beginQuestionPane() {
  agentsView.close();
  const anchor = transcript.captureAnchor(), follow = transcript.follow;
  const sourceId = state.activeThread?.thread?.id;
  rememberQuestionDraft();
  questionPane.threadId = null;
  const rootId = state.activeThread?.thread?.id;
  questionPane.rootId = rootId;
  syncQuestionTabs(rootId);
  renderQuestionTabs();
  const ticket = ++questionPane.ticket;
  $("#question-frame").src = "about:blank";
  $("#question-frame").hidden = true;
  $("#question-pane").hidden = false;
  $("#question-divider").hidden = false;
  $("#workspace-panes").classList.add("question-open");
  $("#question-pane-status").hidden = false;
  $("#question-pane-status").textContent = "Opening question branch...";
  $("#question-pane-title").textContent = "";
  closeMobileSidebar();
  closeDialog();
  requestAnimationFrame(() => { if (state.activeThread?.thread?.id === sourceId) transcript.restorePosition(follow, anchor); });
  return ticket;
}

function mountQuestionThread(threadId, ticket, argument = "", autoSend = false) {
  if (questionPane.ticket !== ticket || questionPane.rootId !== state.activeThread?.thread?.id) return;
  rememberQuestionDraft();
  registerQuestionTab(threadId);
  questionPane.threadId = threadId;
  questionPane.argument = argument;
  questionPane.autoSend = autoSend;
  questionPane.token = crypto.randomUUID();
  questionPane.configured = false;
  $("#question-frame").src = `/?pane=question&thread=${encodeURIComponent(threadId)}&view=${questionPane.token}`;
  renderQuestionTabs();
  renderThreads();
}

function selectQuestionTab(threadId) {
  if (!questionTabs().includes(threadId) || questionPane.threadId === threadId) return;
  const ticket = beginQuestionPane();
  mountQuestionThread(threadId, ticket);
}

function closeQuestionTab(threadId) {
  const rootId = questionPane.rootId;
  const tabs = questionTabs(rootId);
  const index = tabs.indexOf(threadId);
  if (index < 0) return;
  if (threadId === questionPane.threadId) rememberQuestionDraft();
  tabs.splice(index, 1);
  if (!questionPane.closedByRoot.has(rootId)) questionPane.closedByRoot.set(rootId, new Set());
  questionPane.closedByRoot.get(rootId).add(threadId);
  if (threadId !== questionPane.threadId) { renderQuestionTabs(); return; }
  const next = tabs[Math.min(index, tabs.length - 1)];
  if (!next) { closeQuestionPane(); return; }
  mountQuestionThread(next, beginQuestionPane());
}

function sideForkParams(threadId) {
  return { threadId, excludeTurns: true, deferGoalContinuation: true, sandbox: "read-only", approvalPolicy: "on-request", developerInstructions: "This is an independent side question about the inherited conversation snapshot. The original task continues separately; new updates from it are not included automatically. Answer the user's question, do not continue or repeat the original task, control workflow runs, or report results for the source worker. Read-only investigation is allowed; do not edit files or perform external writes unless the user explicitly authorizes that action in this side conversation." };
}

async function openQuestionBranch(source, entry, argument = "", operation = {}) {
  if (embeddedThreadId) {
    postToParent({ type: "codex:ask", source, entry, argument });
    return;
  }
  const ticket = beginQuestionPane();
  try {
    const created = operation.created || await api("thread/fork", entry ? { threadId: source.id, lastTurnId: entry.turnId, excludeTurns: true, deferGoalContinuation: true } : sideForkParams(source.id));
    operation.created = created;
    upsertThread(created.thread);
    if (!state.branches[created.thread.id]) await saveBranchLink(created.thread.id, source.id, entry, "question");
    const rootId = questionRootId(created.thread.id);
    registerQuestionTab(created.thread.id, rootId);
    if (questionPane.rootId === rootId) renderQuestionTabs();
    try {
      const name = `Question: ${(entry ? recordText(entry) : argument).replace(/\s+/g, " ").slice(0, 80) || "Current task"}`;
      await api("thread/name/set", { threadId: created.thread.id, name });
      const thread = state.threads.find(item => item.id === created.thread.id);
      if (thread) thread.name = name;
      renderQuestionTabs();
    } catch (error) { toast(`Question branch created; naming failed: ${error.message}`, "error"); }
    renderBranchBar();
    mountQuestionThread(created.thread.id, ticket, argument, !entry && Boolean(argument));
    refreshThreads();
  } catch (error) {
    if (questionPane.ticket !== ticket) return;
    $("#question-pane-status").textContent = error.message;
    const retry = document.createElement("button");
    retry.className = "quiet-button";
    retry.textContent = "Retry";
    retry.onclick = () => openQuestionBranch(source, entry, argument, operation);
    $("#question-pane-status").append(retry);
  }
}

async function selectThread(threadId) {
  if (embeddedThreadId) { await openThread(threadId); return; }
  const link = state.branches[threadId];
  if (link?.kind !== "question") { await openThread(threadId); return; }
  if (questionPane.threadId === threadId && !$("#question-pane").hidden) { closeDialog(); return; }
  const rootId = questionRootId(threadId);
  if (state.activeThread?.thread?.id !== rootId) await openThread(rootId);
  if (state.activeThread?.thread?.id !== rootId) return;
  registerQuestionTab(threadId, rootId);
  mountQuestionThread(threadId, beginQuestionPane());
}

async function restoreQuestionContext() {
  const link = state.branches[embeddedThreadId];
  if (!link || link.kind !== "question") return;
  let entry = state.items.find(row => row.item.id === link.itemId);
  if (!entry) {
    const response = await api("thread/items/read", { threadId: embeddedThreadId, turnId: link.turnId, itemIds: [link.itemId] });
    entry = response.data?.[0];
  }
  const lastTurn = state.items.at(-1)?.turnId;
  state.questionContext = { quote: recordText(entry), pending: lastTurn === link.turnId, threadId: embeddedThreadId, persistent: true };
  renderQuestionContext();
}

function renderQuestionContext() {
  const context = state.questionContext;
  const visible = Boolean(context?.quote && context.threadId === state.activeThread?.thread?.id);
  $("#question-context").hidden = !visible;
  $("#question-context blockquote").textContent = visible ? context.quote : "";
  $("#question-context summary").textContent = context?.label || "Selected record";
}

function renderPendingSteers() {
  const root = $("#pending-steers");
  const pending = [...(runtimeFor()?.pendingSteers?.values() || [])];
  root.hidden = pending.length === 0;
  if (!pending.length) { root.replaceChildren(); return; }
  root.innerHTML = `<div class="pending-steers-header">${icon("message")}<span>Queued for this turn (${pending.length})</span></div>${pending.map((entry) => `<div class="pending-steer" data-pending-steer="${esc(entry.item.clientId)}"><span class="pending-steer-text" title="${esc(entry.displayText)}">${esc(entry.displayText)}</span><span class="pending-steer-state">Waiting</span></div>`).join("")}`;
}

function selectRecordContext(entry) {
  state.questionContext = { quote: recordText(entry), pending: true, threadId: state.activeThread.thread.id, persistent: false };
  renderQuestionContext();
  $("#composer-input").focus();
}

window.CodexQuestionPane = {
  capture: () => ({ threadId: state.activeThread?.thread?.id, text: $("#composer-input").value, images: state.pendingImages }),
};

window.addEventListener("message", async event => {
  if (event.origin !== location.origin || !event.data) return;
  const message = event.data;
  if (await agentsView.handleMessage(event)) return;
  if (embeddedThreadId) {
    if (event.source !== window.parent || message.type !== "codex:configure" || message.threadId !== embeddedThreadId || message.paneToken !== embeddedPaneToken) return;
    if (message.draft) {
      $("#composer-input").value = message.draft.text || "";
      state.pendingImages = message.draft.images || [];
    }
    if (message.argument && !$("#composer-input").value) $("#composer-input").value = message.argument;
    renderImageAttachments();
    resizeComposer();
    $("#composer-input").focus();
    if (message.autoSend && message.argument) await sendTurn(message.argument);
    return;
  }
  if (event.source !== $("#question-frame").contentWindow || !questionPane.threadId || message.paneToken !== questionPane.token) return;
  if (message.type === "codex:ready" && message.threadId === questionPane.threadId) {
    $("#question-pane-status").hidden = true;
    $("#question-frame").hidden = false;
    $("#question-pane-title").textContent = message.name || "";
    if (!questionPane.configured) {
      questionPane.configured = true;
      event.source.postMessage({ type: "codex:configure", paneToken: questionPane.token, threadId: questionPane.threadId, draft: questionPane.drafts.get(questionPane.threadId), argument: questionPane.argument, autoSend: questionPane.autoSend }, location.origin);
      questionPane.argument = "";
      questionPane.autoSend = false;
    }
  } else if (message.type === "codex:open-main") {
    if (message.draft) saveSessionDraft(message.threadId, message.draft);
    closeQuestionPane();
    if (message.fork) {
      await createIndependentFork({ sourceId: state.activeThread?.thread?.id, targetId: message.threadId });
    } else {
      await openThread(message.threadId);
      await refreshThreads();
    }
  } else if (message.type === "codex:close-pane" && message.threadId === questionPane.threadId) {
    closeQuestionTab(message.threadId);
    await loadBranchLinks();
    await refreshThreads();
  } else if (message.type === "codex:ask" && message.source?.id === questionPane.threadId) {
    openQuestionBranch(message.source, message.entry, message.argument);
  } else if (message.type === "codex:pane-error" && message.threadId === questionPane.threadId) {
    $("#question-pane-status").hidden = false;
    $("#question-pane-status").textContent = message.error;
    const retry = document.createElement("button");
    retry.className = "quiet-button";
    retry.textContent = "Retry";
    retry.onclick = () => mountQuestionThread(questionPane.threadId, questionPane.ticket, questionPane.argument);
    $("#question-pane-status").append(retry);
  }
});

async function loadBranchLinks() {
  const revision = state.branchRevision;
  try {
    const response = await fetch("/api/branches", { cache: "no-store" });
    if (!response.ok) throw new Error("Could not load session branches");
    const links = await response.json();
    if (state.branchRevision !== revision) return;
    state.branches = links;
    for (const [rootId, tabs] of questionPane.tabsByRoot) {
      questionPane.tabsByRoot.set(rootId, tabs.filter(threadId => state.branches[threadId]?.kind === "question" && questionRootId(threadId) === rootId));
    }
    renderThreads();
    renderBranchBar();
    renderQuestionTabs();
  } catch (error) { toast(error.message, "error"); }
}

async function saveBranchLink(threadId, sourceId, entry, kind) {
  const link = { threadId, parentId: sourceId, turnId: entry?.turnId || "", itemId: entry?.item?.id || "", kind };
  const response = await fetch("/api/branches", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(link),
  });
  if (!response.ok) throw new Error(`Session ${threadId} created, but its branch relationship could not be saved. Retry to save it.`);
  state.branches[threadId] = link;
  state.branchRevision += 1;
}

async function forgetBranchLinks(threadId) {
  if (!state.branches[threadId] && !Object.values(state.branches).some(link => link.parentId === threadId)) return;
  try {
    const response = await fetch(`/api/branches?threadId=${encodeURIComponent(threadId)}`, { method: "DELETE" });
    if (!response.ok) throw new Error("Could not clean up the deleted session's branch links");
    delete state.branches[threadId];
    for (const link of Object.values(state.branches)) if (link.parentId === threadId) link.kind = "independent";
    state.branchRevision += 1;
    renderThreads();
    renderBranchBar();
  } catch (error) { toast(error.message, "error"); }
}

function branchFor(threadId) {
  const link = state.branches[threadId];
  return link?.kind === "question" ? link : null;
}

async function recoverLoadedForks() {
  // Older Web UI versions created forks without registering them. Recover those
  // still loaded by the daemon; never resume a thread or start a turn here.
  let cursor;
  const seen = new Set();
  do {
    const response = await api("thread/loaded/list", { limit: 100, ...(cursor ? { cursor } : {}) });
    for (const threadId of response.data || []) {
      if (state.branches[threadId]) continue;
      const { thread } = await api("thread/read", { threadId, includeTurns: false });
      agentsView.observeThread(thread);
      if (CodexAgents.isAgent(thread)) continue;
      if (!thread?.forkedFromId || thread.ephemeral) continue;
      // A split may have registered its relationship while the read was pending.
      if (!state.branches[threadId]) await saveBranchLink(threadId, thread.forkedFromId, null, "independent");
    }
    cursor = response.nextCursor;
    if (seen.has(cursor)) break;
    seen.add(cursor);
  } while (cursor);
  await refreshThreads();
}

async function readRegisteredThreads(params, listed = []) {
  const known = new Set(listed.map(thread => thread.id));
  const links = Object.values(state.branches).filter(link => !known.has(link.threadId));
  const rows = [];
  // Bound metadata reads so a large branch collection doesn't flood the daemon.
  for (let offset = 0; offset < links.length; offset += 6) {
    const results = await Promise.allSettled(links.slice(offset, offset + 6).map(link =>
      api("thread/read", { threadId: link.threadId, includeTurns: false })));
    for (const result of results) {
      if (result.status !== "fulfilled" || !result.value?.thread) continue;
      const thread = result.value.thread;
      if (!state.branches[thread.id] || thread.ephemeral) continue;
      // Local app-server exposes archive membership through the rollout path,
      // not a Thread.archived field. Read it afresh to honor changes made by CLI.
      const archived = String(thread.path || "").split(/[\\/]/).includes("archived_sessions");
      if (archived !== Boolean(params.archived)) continue;
      if (params.cwd && normalizeProjectPath(thread.cwd) !== normalizeProjectPath(params.cwd)) continue;
      const label = `${thread.name || ""} ${thread.preview || ""} ${thread.cwd || ""}`.toLowerCase();
      if (params.searchTerm && !label.includes(params.searchTerm.toLowerCase())) continue;
      rows.push(thread);
    }
  }
  return rows;
}

function orderedSessions(threads) {
  const ids = new Set(threads.map(thread => thread.id));
  const result = [], visited = new Set();
  function visit(thread, depth) {
    if (visited.has(thread.id)) return;
    visited.add(thread.id);
    result.push({ ...thread, branchDepth: depth });
    for (const child of threads) if (branchFor(child.id)?.parentId === thread.id) visit(child, depth + 1);
  }
  for (const thread of threads) if (!ids.has(branchFor(thread.id)?.parentId)) visit(thread, 0);
  for (const thread of threads) visit(thread, 0);
  return result;
}

function renderBranchBar() {
  const bar = $("#branch-bar");
  const id = state.activeThread?.thread?.id;
  const link = branchFor(id);
  const children = Object.values(state.branches).filter(branch => branch.kind === "question" && branch.parentId === id);
  bar.hidden = !id || (!link && !children.length);
  bar.innerHTML = `${link ? `<button class="quiet-button" data-thread-id="${esc(link.parentId)}" title="Return to parent session">${icon("chevron-left")}<span>Parent session</span></button><span>Question branch</span>` : ""}${children.length ? `<button class="quiet-button" id="show-branches">${icon("fork")}<span>Branches (${children.length})</span></button>` : ""}`;
}

async function showBranches() {
  const sourceId = state.activeThread?.thread?.id;
  const links = Object.values(state.branches).filter(link => link.kind === "question" && link.parentId === sourceId);
  const results = await Promise.allSettled(links.map(link => api("thread/read", { threadId: link.threadId, includeTurns: false })));
  if (state.activeThread?.thread?.id !== sourceId) return;
  showDialog(`<div class="dialog-heading"><h2>Session branches</h2></div><div class="action-menu">${links.map((link, index) => {
    const result = results[index];
    if (result.status !== "fulfilled" || !result.value?.thread) return "";
    const thread = result.value.thread;
    return `<button data-thread-id="${esc(link.threadId)}"><span>${esc(thread.name || thread.preview || "Question branch")}</span><small>Question</small></button>`;
  }).join("") || '<p class="muted">No available branches</p>'}</div><div class="dialog-actions"><button class="quiet-button" data-close-dialog>Close</button></div>`);
}

function recordText(entry) {
  const item = entry?.item;
  if (!item) return "";
  if (item.type === "userMessage") return (item.content || []).filter(part => part.type === "text").map(part => part.text).join("\n");
  return item.text || item.command || (item.summary || []).join("\n") || JSON.stringify(item, null, 2);
}

function userMessageIndexText(item) {
  const text = (item.content || []).filter((part) => part.type === "text").map((part) => part.text).join("\n").trim();
  if (text) return text;
  const images = (item.content || []).filter((part) => ["image", "inputImage"].includes(part.type)).length;
  return images ? `${images} image attachment${images === 1 ? "" : "s"}` : "User message";
}

function addUserMessageIndexEntry(index, turnId, item, order, steer) {
  const id = item.clientId || item.id;
  if (!id) return;
  const existing = index.byId.get(id);
  const entry = { id, turnId, item, text: userMessageIndexText(item), order, steer };
  if (existing) Object.assign(existing, entry);
  else {
    index.byId.set(id, entry);
    index.messages.push(entry);
  }
}

function renderUserMessageIndex() {
  const index = state.messageIndex;
  const root = $("#user-message-index-list");
  const status = $("#user-message-index-status");
  if (!index || !root || !status) return;
  const query = ($("#user-message-index-search")?.value || "").trim().toLowerCase();
  const messages = [...index.messages]
    .sort((left, right) => left.order - right.order)
    .filter((entry) => !query || entry.text.toLowerCase().includes(query));
  status.textContent = index.error
    ? index.error
    : index.navigating
      ? "Loading message location"
      : index.complete
        ? `${index.messages.length} user messages`
        : `Scanning history · ${index.messages.length} found`;
  status.dataset.state = index.error ? "error" : index.complete ? "complete" : "loading";
  root.innerHTML = messages.length
    ? messages.map((entry, position) => `<button type="button" class="user-message-index-item" data-user-message-id="${esc(entry.id)}" ${index.navigating ? "disabled" : ""}><span class="user-message-index-number">${position + 1}</span><span class="user-message-index-copy"><strong>${entry.steer ? "Added during turn" : "You"}</strong><span>${esc(shorten(entry.text.replace(/\s+/g, " "), 180))}</span><small>${esc(entry.turnId)}</small></span></button>`).join("")
    : `<div class="user-message-index-empty">${index.complete ? "No user messages" : "Scanning messages…"}</div>`;
}

async function scanUserMessageIndex(index) {
  let cursor = null;
  let order = 0;
  let reviewMode = false;
  const userMessagesByTurn = new Map();
  const seenCursors = new Set();
  try {
    do {
      const response = await api("thread/items/list", {
        threadId: index.threadId,
        limit: 100,
        sortDirection: "asc",
        ...(cursor ? { cursor } : {}),
      });
      if (state.messageIndex !== index || index.cancelled || state.activeThread?.thread?.id !== index.threadId) return;
      for (const row of response.data || []) {
        const item = row.item;
        if (item.type === "enteredReviewMode") { reviewMode = true; continue; }
        if (item.type === "exitedReviewMode") { reviewMode = false; continue; }
        if (item.type !== "userMessage" || reviewMode) continue;
        const count = userMessagesByTurn.get(row.turnId) || 0;
        addUserMessageIndexEntry(index, row.turnId, item, order++, count > 0);
        userMessagesByTurn.set(row.turnId, count + 1);
      }
      index.pages += 1;
      renderUserMessageIndex();
      const nextCursor = response.nextCursor || null;
      if (nextCursor && seenCursors.has(nextCursor)) throw new Error("App-server returned a repeated message cursor");
      if (nextCursor) seenCursors.add(nextCursor);
      cursor = nextCursor;
      await new Promise((resolve) => requestAnimationFrame(resolve));
    } while (cursor);
    if (state.messageIndex === index && !index.cancelled) {
      index.complete = true;
      renderUserMessageIndex();
    }
  } catch (error) {
    if (state.messageIndex === index && !index.cancelled) {
      index.error = `Could not finish scanning: ${error.message}`;
      renderUserMessageIndex();
    }
  }
}

function appendLiveUserMessageToIndex(threadId, turnId, item) {
  const index = state.messageIndex;
  if (!index || index.cancelled || index.threadId !== threadId || item.type !== "userMessage") return;
  const resolvedTurnId = turnId || runtimeFor(threadId)?.turnId;
  const count = index.messages.filter((entry) => entry.turnId === resolvedTurnId).length;
  addUserMessageIndexEntry(index, resolvedTurnId, item, Number.MAX_SAFE_INTEGER - 1, count > 0);
  renderUserMessageIndex();
}

async function waitForIndexedMessage(entry, index, timeoutMs = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (index.cancelled || state.messageIndex !== index || state.activeThread?.thread?.id !== index.threadId) return null;
    const found = state.items.find((candidate) => candidate.turnId === entry.turnId && (candidate.item.clientId || candidate.item.id) === entry.id);
    if (found) return found;
    const status = runtimeFor()?.turnHydration.get(entry.turnId);
    if (status === "failed") break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return null;
}

async function navigateToIndexedUserMessage(entry) {
  const index = state.messageIndex;
  if (!index || index.navigating || index.threadId !== state.activeThread?.thread?.id) return;
  index.navigating = true;
  index.navigationText = "Loading message location";
  renderUserMessageIndex();
  try {
    const stillActive = () => state.messageIndex === index && !index.cancelled
      && state.activeThread?.thread?.id === index.threadId;
    const seenCursors = new Set();
    while (!state.items.some((candidate) => candidate.turnId === entry.turnId) && state.threadTurnsCursor) {
      const cursor = state.threadTurnsCursor;
      if (seenCursors.has(cursor)) throw new Error("History pagination repeated before reaching this message");
      seenCursors.add(cursor);
      const result = await loadOlderTurns();
      if (!stillActive()) return;
      if (result?.error) throw result.error;
      if (result?.superseded || state.activeThread?.thread?.id !== index.threadId) throw new Error("Session changed while loading this message");
      if (!result?.loaded && state.threadTurnsCursor === cursor) throw new Error("History loading stopped before reaching this message");
    }
    let target = state.items.find((candidate) => candidate.turnId === entry.turnId && (candidate.item.clientId || candidate.item.id) === entry.id);
    if (!target) {
      const runtime = runtimeFor();
      if (workPlaceholder(index.threadId, entry.turnId) && runtime.turnHydration.get(entry.turnId) === "full") runtime.turnHydration.set(entry.turnId, "idle");
      requestTurnHydration(entry.turnId, 120);
      target = await waitForIndexedMessage(entry, index);
    }
    if (!stillActive()) return;
    if (!target) throw new Error("This message could not be loaded into the transcript");
    const key = target.item.clientId || target.item.id;
    renderConversation(true);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    if (!stillActive()) return;
    const node = document.querySelector(`[data-entry="${CSS.escape(key)}"]`);
    if (!node) throw new Error("The message loaded but could not be rendered");
    const work = node.closest(".chat-work");
    if (work) { work.open = true; work.dataset.manualOpen = "true"; }
    closeDialog();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    if (state.activeThread?.thread?.id !== index.threadId || state.messageIndex !== index) return;
    transcript.jumpToRecord(key);
    node.classList.add("message-jump-highlight");
    window.setTimeout(() => node.classList.remove("message-jump-highlight"), 1800);
  } catch (error) {
    if (index.cancelled || state.messageIndex !== index || state.activeThread?.thread?.id !== index.threadId) return;
    index.error = error.message;
    index.navigating = false;
    renderUserMessageIndex();
  }
}

function openUserMessageIndex() {
  const threadId = state.activeThread?.thread?.id;
  if (!threadId) { toast("Select a session first", "error"); return; }
  const index = {
    threadId,
    generation: ++state.messageIndexGeneration,
    messages: [],
    byId: new Map(),
    pages: 0,
    complete: false,
    cancelled: false,
    navigating: false,
    error: "",
  };
  state.messageIndex = index;
  let seedOrder = Number.MAX_SAFE_INTEGER / 2;
  const userMessagesByTurn = new Map();
  for (const entry of state.items.filter((entry) => entry.item.type === "userMessage")) {
    const count = userMessagesByTurn.get(entry.turnId) || 0;
    addUserMessageIndexEntry(index, entry.turnId, entry.item, seedOrder++, entry.steer || count > 0);
    userMessagesByTurn.set(entry.turnId, count + 1);
  }
  showDialog(`<div class="dialog-heading"><div><span class="eyebrow">SESSION INDEX</span><h2>User messages</h2></div><button type="button" class="icon-button" data-close-dialog title="Close" aria-label="Close user messages">${icon("close")}</button></div><input id="user-message-index-search" class="dialog-input" type="search" placeholder="Search user messages" aria-label="Search user messages" /><div id="user-message-index-status" class="user-message-index-status" role="status"></div><div id="user-message-index-list" class="user-message-index-list"></div>`);
  const dialog = $(".modal-dialog");
  dialog.classList.add("user-message-index-dialog");
  dialog.addEventListener("close", () => { index.cancelled = true; }, { once: true });
  $("#user-message-index-search").addEventListener("input", renderUserMessageIndex);
  $("#user-message-index-list").addEventListener("click", (event) => {
    const button = event.target.closest("[data-user-message-id]");
    const entry = index.byId.get(button?.dataset.userMessageId);
    if (entry) navigateToIndexedUserMessage(entry);
  });
  renderUserMessageIndex();
  scanUserMessageIndex(index);
}

function formatTokenCount(value) {
  if (value == null) return "Unavailable";
  const number = Number(value);
  return Number.isFinite(number) ? new Intl.NumberFormat().format(number) : "Unavailable";
}

function formatTotalTokenUsage(usage) {
  const total = formatTokenCount(usage?.total?.totalTokens);
  if (usage?.last?.totalTokens == null || usage?.modelContextWindow == null) return total;
  const used = Number(usage.last.totalTokens);
  const windowSize = Number(usage.modelContextWindow);
  if (!Number.isFinite(used) || used < 0 || !Number.isFinite(windowSize) || windowSize <= 0) return total;
  const percent = Math.round(Math.min(1, used / windowSize) * 1000) / 10;
  return `${total} (${percent}% context used)`;
}

async function refreshSavedTokenUsage(thread, requestId = state.threadOpenRequestId, expectedUsage = undefined) {
  const runtime = state.runtimes.get(thread.id);
  if (!runtime || !thread.path) return;
  const usageBeforeRead = expectedUsage === undefined ? runtime.tokenUsage : expectedUsage;
  if (runtime.tokenUsage !== usageBeforeRead) return;
  try {
    const query = new URLSearchParams({ threadId: thread.id, path: thread.path });
    const response = await fetch(`/api/session-usage?${query}`, { cache: "no-store" });
    if (!response.ok) return;
    const saved = await response.json();
    if (saved.tokenUsage && requestId === state.threadOpenRequestId
      && state.activeThread?.thread?.id === thread.id
      && state.runtimes.get(thread.id) === runtime && runtime.tokenUsage === usageBeforeRead
      && !(runtime.tokenUsageSource === "live"
        && saved.tokenUsage.total?.totalTokens < runtime.tokenUsage?.total?.totalTokens)) {
      runtime.tokenUsage = saved.tokenUsage;
      runtime.tokenUsageSource = "saved";
      renderSessionStatus();
    }
  } catch (error) {
    console.warn("Saved Session usage could not be loaded", error);
  }
}

function renderSessionStatus() {
  const data = state.activeThread;
  const thread = data?.thread;
  const root = $(".session-status-dialog .session-status-grid");
  if (!thread || !root || root.dataset.threadId !== thread.id) return;
  const runtime = runtimeFor(thread.id);
  const usage = runtime.tokenUsage;
  const sandbox = data.sandbox?.type || data.sandbox?.mode || (typeof data.sandbox === "string" ? data.sandbox : "Server default");
  const rows = [
    ["Session", thread.name || thread.preview || "Untitled session"],
    ["Session ID", thread.id],
    ["Working directory", data.cwd || thread.cwd || "Unavailable"],
    ["Model", data.model || thread.model || "Server default"],
    ["Reasoning", data.reasoningEffort || thread.reasoningEffort || "Default"],
    ["Provider", data.modelProvider || thread.modelProvider || "Unavailable"],
    ["Approval", policyLabel(data.approvalPolicy)],
    ["Sandbox", sandbox],
    ["Run state", runtime.running ? "Working" : "Ready"],
    ["Loaded turns", String(runtime.turns.size)],
    ["Total tokens", formatTotalTokenUsage(usage)],
    ["Input tokens", formatTokenCount(usage?.total?.inputTokens)],
    ["Output tokens", formatTokenCount(usage?.total?.outputTokens)],
    ["Context window", formatTokenCount(usage?.modelContextWindow)],
    ["Last request tokens", formatTokenCount(usage?.last?.totalTokens)],
  ];
  root.innerHTML = rows.map(([label, value]) => `<div><span>${esc(label)}</span><strong>${esc(value)}</strong></div>`).join("");
}

function showSessionStatus() {
  const thread = state.activeThread?.thread;
  if (!thread) { toast("Select a session first", "error"); return; }
  showDialog(`<div class="dialog-heading"><div><span class="eyebrow">SESSION</span><h2>Status</h2></div><button type="button" class="icon-button" data-close-dialog title="Close" aria-label="Close status">${icon("close")}</button></div><div class="session-status-grid" data-thread-id="${esc(thread.id)}"></div><div class="dialog-actions"><button class="quiet-button" data-close-dialog>Close</button></div>`);
  $(".modal-dialog").classList.add("session-status-dialog");
  renderSessionStatus();
  if (!runtimeFor(thread.id)?.tokenUsage) void refreshSavedTokenUsage(thread);
}

function latestRecord(userOnly = false) {
  return [...state.items].reverse().find(entry => entry.turnId && !entry.pending && !entry.failed &&
    (userOnly ? entry.item.type === "userMessage" : entry.item.type === "agentMessage"));
}

function renderForkOperation() {
  const root = $("#fork-operation");
  const operation = state.forkOperation;
  root.hidden = !operation;
  if (!operation) return;
  const busy = state.historyBusy.has(operation.sourceId);
  root.innerHTML = `${busy ? '<span class="run-spinner" aria-hidden="true"></span>' : icon(operation.error ? "alert" : "fork")}<div><strong>${esc(operation.phase)}</strong>${operation.error ? `<span role="alert">${esc(operation.error)}</span>` : ""}</div>${!busy ? `<button class="quiet-button" data-fork-retry>${operation.targetId ? "Open fork" : "Retry"}</button><button class="icon-button" data-fork-dismiss title="Dismiss" aria-label="Dismiss fork status">${icon("close")}</button>` : ""}`;
}

async function createIndependentFork(operation) {
  if (state.historyBusy.has(operation.sourceId)) return;
  state.forkOperation = operation;
  state.historyBusy.add(operation.sourceId);
  operation.error = "";
  operation.phase = operation.targetId ? "Opening fork..." : "Forking session...";
  const ticket = state.threadOpenRequestId;
  const sourceId = state.activeThread?.thread?.id;
  renderHeader();
  const waitTimer = setTimeout(() => {
    if (state.forkOperation !== operation) return;
    operation.phase = operation.targetId ? "Waiting for fork to open..." : "Waiting for app-server to create the fork...";
    renderForkOperation();
  }, 10000);
  try {
    if (!operation.targetId) {
      const result = await api("thread/fork", { threadId: operation.sourceId, excludeTurns: true, deferGoalContinuation: true });
      operation.targetId = result.thread.id;
      upsertThread(result.thread);
      operation.phase = "Opening fork...";
      renderForkOperation();
      // Naming is optional; a successful fork must remain usable when renaming fails.
      if (operation.name) {
        try { await api("thread/name/set", { threadId: operation.targetId, name: operation.name }); }
        catch (error) { toast(`Fork created, but its name could not be saved: ${error.message}`, "error"); }
      }
    }
    if (!state.branches[operation.targetId]) await saveBranchLink(operation.targetId, operation.sourceId, null, "independent");
    if (sourceId === state.activeThread?.thread?.id && ticket === state.threadOpenRequestId) {
      const opened = await openThread(operation.targetId);
      if (!opened || (!embeddedThreadId && state.activeThread?.thread?.id !== operation.targetId)) throw new Error("The fork was created, but could not be opened. Use Open fork to retry without creating another session.");
      if (state.forkOperation === operation) state.forkOperation = null;
      if (!embeddedThreadId) toast("已切换到独立会话");
    } else operation.phase = "Fork created";
    await refreshThreads();
  } catch (error) {
    operation.phase = operation.targetId ? "Fork created; opening failed" : "Fork failed";
    operation.error = error.message;
  } finally {
    clearTimeout(waitTimer);
    state.historyBusy.delete(operation.sourceId);
    renderHeader();
  }
}

function historyAction(operation, entry = null, argument = "") {
  const source = state.activeThread?.thread;
  if (!source) { toast("Select a session first", "error"); return; }
  if (state.activeThreadArchived) { toast("Unarchive this session first", "error"); return; }
  const sourceId = source.id;
  const runtime = runtimeFor(sourceId);
  if ((!["ask", "context"].includes(operation) && (runtime.running || runtime.sending || runtime.inflight)) || state.historyBusy.has(sourceId)) {
    toast("Wait for the current operation to finish, or stop the turn first", "error"); return;
  }
  if (operation !== "fork" && !entry) { toast("No completed record selected", "error"); return; }
  if (entry && (!entry.turnId || entry.pending || entry.failed || entry.live || runtime.turns.get(entry.turnId)?.status === "inProgress")) {
    toast("This record is not ready yet", "error"); return;
  }
  if (operation === "context") { selectRecordContext(entry); return; }
  if (operation === "ask") { openQuestionBranch(source, entry, argument); return; }
  if (operation === "fork") {
    closeDialog();
    createIndependentFork({ sourceId, name: argument || `Fork of ${source.name || "session"}`, targetId: null });
    return;
  }
  const quote = recordText(entry);
  const draft = recordText(state.items.find(row => row.turnId === entry.turnId && row.item.type === "userMessage"));
  let ticket = state.threadOpenRequestId;
  let reverted = false;
  showDialog(`<div class="dialog-heading"><h2>Rewind to this turn</h2></div><form id="history-form">
    ${entry ? `<blockquote class="history-quote">${esc(quote.slice(0, 4000))}</blockquote>` : ""}
    <p class="history-scope">This turn and all later turns will be removed from this session. The selected prompt will return to the composer. Workspace files will not be reverted.</p>
    <div class="dialog-error" id="history-error" role="alert"></div><div class="dialog-actions"><button type="button" class="quiet-button" data-close-dialog>Cancel</button><button class="approval-primary" type="submit">Rewind</button></div></form>`, async form => {
    const button = form.querySelector('[type="submit"]');
    if (state.historyBusy.has(sourceId)) return;
    const currentRuntime = state.runtimes.get(sourceId);
    if (currentRuntime?.running || currentRuntime?.sending || currentRuntime?.inflight) { $("#history-error").textContent = "Stop the current turn first."; return; }
    state.historyBusy.add(sourceId);
    button.disabled = true;
    button.textContent = "Working...";
    renderHeader();
    try {
      if (!reverted) {
        await api("thread/revert", { threadId: sourceId, beforeTurnId: entry.turnId });
        reverted = true;
        state.runtimes.delete(sourceId);
        if (state.activeThread?.thread?.id === sourceId && state.threadOpenRequestId === ticket) {
          const boundary = state.items.findIndex(row => row.turnId === entry.turnId);
          if (boundary >= 0) state.items = state.items.slice(0, boundary);
          state.diff = "";
          renderConversation(true);
          renderInspector();
        }
      }
      // A completed background request must not navigate away from a newer selection.
      if (state.activeThread?.thread?.id === sourceId && state.threadOpenRequestId === ticket) {
        if (state.activeThread?.thread?.id === sourceId && !$("#composer-input").value) {
          $("#composer-input").value = draft;
          resizeComposer();
        }
        const opening = openThread(sourceId);
        ticket = state.threadOpenRequestId;
        const opened = await opening;
        if (!opened && state.activeThread?.thread?.id === sourceId && state.threadOpenRequestId === ticket) {
          throw new Error("History was rewound, but the conversation could not be reloaded. Retry loading to synchronize the display.");
        }
      } else toast("History rewound");
      await refreshThreads();
    } catch (error) {
      if (form.isConnected) form.querySelector("#history-error").textContent = error.message;
      else toast(error.message, "error");
    } finally {
      state.historyBusy.delete(sourceId);
      button.disabled = false;
      button.textContent = reverted ? "Retry loading" : "Rewind";
      renderHeader();
    }
  });
}

function renderBackendNotice() {
  const notice = $("#backend-notice");
  const needsLogin = state.connected && state.accountKnown && !state.account && state.requiresOpenaiAuth;
  notice.hidden = state.connected && !needsLogin;
  notice.innerHTML = state.connected
    ? `<span>Sign in to use Codex.</span><button type="button" class="quiet-button" id="notice-sign-in">Sign in</button>`
    : `<span><strong>App-server unavailable</strong> Start your Codex daemon, for example with <code>codex app-server daemon start</code>. This page reconnects automatically.</span><button type="button" class="quiet-button" id="notice-reconnect">Retry</button>`;
  $("#notice-sign-in")?.addEventListener("click", openAccountDialog);
  $("#notice-reconnect")?.addEventListener("click", () => {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
    state.socket?.close();
    reconnect();
  });
}

function renderAccount() {
  const account = state.account;
  $("#account-name").textContent = account?.email || (account?.type === "apiKey" ? "API key" : account ? "Codex account" : state.accountKnown ? "Sign in" : "Codex account");
  $("#account-plan").textContent = !state.connected ? "App-server disconnected"
    : state.accountError ? "Account unavailable"
    : account?.planType || (account?.type === "apiKey" ? "API key authentication" : account?.type || (state.requiresOpenaiAuth === false ? "Provider authentication" : "Not signed in"));
  syncGlobalSettings();
}

async function loadAccount() {
  const version = ++state.accountReadVersion;
  try {
    const response = await api("account/read", {});
    if (version !== state.accountReadVersion || !state.connected) return;
    state.account = response?.account || null;
    state.accountKnown = true;
    state.accountError = "";
    state.requiresOpenaiAuth = response?.requiresOpenaiAuth ?? null;
    if (state.account && state.login && !state.loginBusy && JSON.stringify(state.account) !== state.login.accountBefore) {
      state.login = null;
      state.loginNotice = "Signed in.";
    }
  } catch (error) {
    if (version !== state.accountReadVersion) return;
    state.accountError = error.message;
  }
  renderAccount();
  renderBackendNotice();
  renderLoginDialog();
}

async function loadLoginRequirements() {
  const rpc = state.rpc;
  try {
    const response = await api("configRequirements/read", {});
    if (rpc !== state.rpc) return;
    state.allowedLoginMethods = response?.requirements?.allowed_login_methods ?? null;
  } catch {
    if (rpc === state.rpc) state.allowedLoginMethods = null;
  }
  renderLoginDialog();
}

function openAccountDialog() {
  showDialog(`<div class="dialog-heading"><h2>Account</h2></div><div id="login-panel"></div><div class="dialog-actions"><button type="button" class="quiet-button" data-close-dialog>Close</button></div>`);
  $("#login-panel").closest("dialog").classList.add("account-dialog");
  renderLoginDialog();
  if (state.connected) loadAccount();
}

function renderLoginDialog() {
  const panel = $("#login-panel");
  if (!panel) return;
  const disabled = !state.connected || state.loginBusy;
  const allowed = method => !Array.isArray(state.allowedLoginMethods) || state.allowedLoginMethods.includes(method);
  const login = state.login;
  const account = state.account;
  const previousKey = panel.querySelector("#login-api-key")?.value || "";
  panel.innerHTML = `<p class="auth-note">This account is shared with CLI and Web clients using this app-server. Signing in or out affects them too.</p>
    ${!state.connected ? `<p class="auth-note">Connect to an app-server before signing in. Start your daemon in a terminal; this page will reconnect automatically.</p>` : ""}
    ${account ? `<div class="auth-current"><strong>${esc(account.email || (account.type === "apiKey" ? "API key" : "Codex account"))}</strong><span>${esc(account.planType || account.type)}</span></div>` : `<p class="auth-note">${state.requiresOpenaiAuth === false ? "Your configured provider does not require OpenAI sign-in. Its credentials remain managed by the app-server configuration." : "Choose a sign-in method."}</p>`}
    <div class="auth-methods">
      <button type="button" class="quiet-button" id="login-chatgpt" ${disabled || login || !allowed("chatgpt") ? "disabled" : ""}>Continue with ChatGPT</button>
      <button type="button" class="quiet-button" id="login-device" ${disabled || login || !allowed("chatgpt") ? "disabled" : ""}>Use a device code</button>
    </div>
    <form id="login-key-form"><label class="field-label" for="login-api-key">OPENAI API KEY</label><div class="auth-key-row"><input id="login-api-key" class="dialog-input" type="password" autocomplete="off" spellcheck="false" placeholder="Enter API key" aria-label="API key" ${disabled || login || !allowed("api") ? "disabled" : ""} /><button type="submit" class="quiet-button" ${disabled || login || !allowed("api") ? "disabled" : ""}>Save key</button></div></form>
    ${Array.isArray(state.allowedLoginMethods) ? `<p class="auth-note">Available sign-in methods are controlled by the app-server policy.</p>` : ""}
    ${login ? `<div class="auth-pending"><strong>Waiting for sign-in</strong>${login.userCode ? `<p>Enter this code on the verification page:</p><code class="auth-device-code">${esc(login.userCode)}</code>` : ""}<a id="login-auth-link" href="${esc(login.url)}" target="_blank" rel="noopener noreferrer">${login.userCode ? "Open verification page" : "Open ChatGPT sign-in"}</a><button type="button" class="quiet-button" id="login-cancel" ${disabled ? "disabled" : ""}>Cancel sign-in</button></div>` : ""}
    <div class="auth-status" role="status">${esc(state.loginBusy ? "Please wait…" : state.loginNotice)}</div>
    <div class="dialog-error" role="alert">${esc(state.loginError || state.accountError)}</div>
    <div class="auth-footer"><button type="button" class="quiet-button" id="login-refresh" ${disabled ? "disabled" : ""}>Refresh account</button>${account ? `<button type="button" class="quiet-button" id="login-logout" ${disabled || login ? "disabled" : ""}>Sign out</button>` : ""}</div>`;
  if (!disabled && !login) panel.querySelector("#login-api-key").value = previousKey;
  panel.querySelector("#login-chatgpt").addEventListener("click", () => startAccountLogin({ type: "chatgpt" }));
  panel.querySelector("#login-device").addEventListener("click", () => startAccountLogin({ type: "chatgptDeviceCode" }));
  panel.querySelector("#login-key-form").addEventListener("submit", event => {
    event.preventDefault();
    const input = panel.querySelector("#login-api-key");
    const apiKey = input.value.trim();
    input.value = "";
    if (apiKey) startAccountLogin({ type: "apiKey", apiKey });
    else { state.loginError = "Enter an API key."; renderLoginDialog(); }
  });
  panel.querySelector("#login-cancel")?.addEventListener("click", cancelAccountLogin);
  panel.querySelector("#login-refresh").addEventListener("click", loadAccount);
  panel.querySelector("#login-logout")?.addEventListener("click", () => {
    showDialog(`<div class="dialog-heading"><h2>Sign out?</h2></div><p class="auth-note">This signs out the shared app-server, including connected CLI and Web clients.</p><form><div class="dialog-actions"><button type="button" class="quiet-button" data-close-dialog>Cancel</button><button type="submit" class="quiet-button">Sign out</button></div></form>`, async () => {
      closeDialog();
      openAccountDialog();
      state.loginBusy = true;
      state.loginError = "";
      state.loginNotice = "";
      renderLoginDialog();
      try { await api("account/logout", null); await loadAccount(); state.loginNotice = "Signed out."; }
      catch (error) { state.loginError = error.message; }
      finally { state.loginBusy = false; renderLoginDialog(); }
    });
  });
}

async function startAccountLogin(params) {
  if (!state.connected || state.loginBusy || state.login) return;
  state.loginBusy = true;
  state.loginError = "";
  state.loginNotice = "";
  state.loginCompletions.clear();
  renderLoginDialog();
  try {
    const response = await api("account/login/start", params);
    if (response.type === "apiKey") {
      state.loginNotice = "API key saved.";
      await loadAccount();
      loadModels();
    } else if (["chatgpt", "chatgptDeviceCode"].includes(response.type)) {
      const url = new URL(response.authUrl || response.verificationUrl);
      if (!["http:", "https:"].includes(url.protocol)) throw new Error("Invalid sign-in URL from app-server.");
      state.login = { id: response.loginId, url: url.href, userCode: response.userCode || "", accountBefore: JSON.stringify(state.account) };
      const completion = state.loginCompletions.get(response.loginId);
      if (completion) finishAccountLogin(completion);
    } else throw new Error("Unsupported sign-in response from app-server.");
  } catch (error) { state.loginError = error.message; }
  finally {
    state.loginBusy = false;
    renderLoginDialog();
  }
}

async function cancelAccountLogin() {
  if (!state.login || state.loginBusy || !state.connected) return;
  const login = state.login;
  state.loginBusy = true;
  state.login = null;
  renderLoginDialog();
  try {
    await api("account/login/cancel", { loginId: login.id });
    state.loginNotice = "Sign-in canceled.";
  } catch (error) { state.login = login; state.loginError = error.message; }
  finally { state.loginBusy = false; renderLoginDialog(); }
}

function finishAccountLogin(params) {
  if (!state.login || params.loginId !== state.login.id) return;
  state.login = null;
  state.loginError = params.success ? "" : params.error || "Sign-in failed. Try again.";
  state.loginNotice = params.success ? "Signed in." : "";
  renderLoginDialog();
  loadAccount();
  if (params.success) loadModels();
}

async function loadModels() {
  try {
    const response = await api("model/list", { limit: 100 });
    state.models = response?.data || [];
    if (state.newSessionModel && !state.models.some((model) => model.id === state.newSessionModel && !model.hidden)) {
      state.newSessionModel = "";
      state.newSessionEffort = "";
      localStorage.removeItem("codex.web.newSessionModel");
      localStorage.removeItem("codex.web.newSessionEffort");
    }
    renderModelOptions();
  } catch (error) {
    console.warn("model/list failed", error);
  }
}

async function refreshThreads() {
  window.clearTimeout(state.searchTimer);
  state.searchTimer = null;
  const queryVersion = ++state.threadsQueryVersion;
  state.threadsLoadingMore = false;
  const search = state.search.trim();
  const archived = state.archived;
  try {
    const response = await readVisibleThreadPage({
      limit: 60,
      sortKey: "updated_at",
      sortDirection: "desc",
      archived,
      ...(search ? { searchTerm: search } : {}),
    }, queryVersion);
    if (queryVersion !== state.threadsQueryVersion) return;
    const listed = response?.data || [];
    const registered = await readRegisteredThreads({ archived, searchTerm: search }, listed);
    if (queryVersion !== state.threadsQueryVersion) return;
    for (const thread of listed) agentsView.observeThread(thread);
    const ordinary = await ordinaryThreads(uniqueThreads([...listed, ...registered]), false);
    if (queryVersion !== state.threadsQueryVersion) return;
    state.threads = ordinary.filter(thread => !CodexAgents.isAgent(thread));
    state.threadsNextCursor = response?.nextCursor || null;
    state.threadsLoadingMore = false;
    renderThreads();
    renderWorkspaceRecents();
  } catch (error) {
    if (queryVersion === state.threadsQueryVersion) toast(error.message, "error");
  }
}

async function loadMoreThreads() {
  if (!state.threadsNextCursor || state.threadsLoadingMore) return;
  const queryVersion = state.threadsQueryVersion;
  const cursor = state.threadsNextCursor;
  const search = state.search.trim();
  const archived = state.archived;
  state.threadsLoadingMore = true;
  renderThreads();
  try {
    const response = await readVisibleThreadPage({
      limit: 60,
      cursor,
      sortKey: "updated_at",
      sortDirection: "desc",
      archived,
      ...(search ? { searchTerm: search } : {}),
    }, queryVersion);
    if (queryVersion !== state.threadsQueryVersion || cursor !== state.threadsNextCursor) return;
    const rows = response?.data || [];
    for (const thread of rows) agentsView.observeThread(thread);
    const ordinary = await ordinaryThreads(rows, false);
    if (queryVersion !== state.threadsQueryVersion) return;
    state.threads = uniqueThreads([...state.threads, ...ordinary]).filter(thread => !CodexAgents.isAgent(thread));
    state.threadsNextCursor = response?.nextCursor || null;
    renderWorkspaceRecents();
  } catch (error) {
    if (queryVersion === state.threadsQueryVersion) toast(error.message, "error");
  } finally {
    if (queryVersion === state.threadsQueryVersion) {
      state.threadsLoadingMore = false;
      renderThreads();
    }
  }
}

async function readVisibleThreadPage(params, queryVersion) {
  const data = [];
  let cursor = params.cursor;
  const seen = new Set();
  // Skip hidden-only pages, but bound each fetch so a long CLI history stays responsive.
  for (let page = 0; page < 5; page += 1) {
    seen.add(cursor);
    const response = await api(params.searchTerm ? "thread/search" : "thread/list", { ...(!params.searchTerm ? { modelProviders: [] } : {}), ...params, cursor });
    if (queryVersion !== state.threadsQueryVersion) return null;
    const rows = params.searchTerm
      ? (response?.data || []).map(({ thread, snippet }) => ({ ...thread, searchSnippet: snippet }))
      : response?.data || [];
    const ordinary = await ordinaryThreads(rows);
    if (queryVersion !== state.threadsQueryVersion) return null;
    data.push(...ordinary);
    cursor = response?.nextCursor || null;
    if (!cursor || seen.has(cursor) || ordinary.some((thread) => !isProjectHidden(thread.cwd))) break;
  }
  return { data, nextCursor: cursor };
}

function isWorkbenchThread(thread) {
  const source = thread?.threadSource || thread?.source?.custom;
  if (typeof source === "string" && (source === "workflow_worker" || source.startsWith("codex_design_"))) return true;
  if (thread?.originator === "codex-design") return true;
  const cwd = String(thread?.cwd || thread?.environments?.[0]?.cwd || "");
  return /(^|\/)\.codex2?\/design(\/|$)/.test(cwd);
}

async function ordinaryThreads(rows, refresh = true) {
  if (!rows.length) return [];
  for (let offset = 0; offset < rows.length; offset += 1000) {
    const threadIds = [...new Set(rows.slice(offset, offset + 1000).map(thread => thread.id))].filter(id => refresh || !threadBindings.has(id));
    if (!threadIds.length) continue;
    const response = await api("workflow", { request: { action: "bindings", thread_ids: threadIds } });
    if (!Array.isArray(response.result?.bindings)) throw new Error("Cannot verify session modes. Update the shared backend before listing sessions.");
    for (const id of threadIds) threadBindings.set(id, null);
    for (const binding of response.result.bindings) threadBindings.set(binding.thread_id, binding);
  }
  const ordinary = rows.filter(thread => {
    if (isWorkbenchThread(thread)) return false;
    const binding = threadBindings.get(thread.id);
    return !binding;
  });
  while (threadBindings.size > 1200) threadBindings.delete(threadBindings.keys().next().value);
  return ordinary;
}

function uniqueThreads(threads) {
  const byId = new Map();
  for (const thread of threads) {
    if (!thread?.id) continue;
    const current = byId.get(thread.id);
    if (!current || Number(thread.updatedAt || 0) > Number(current.updatedAt || 0)) {
      byId.set(thread.id, thread);
    }
  }
  return [...byId.values()].sort((left, right) => Number(right.updatedAt || 0) - Number(left.updatedAt || 0));
}

function renderThreads() {
  const list = $("#thread-list");
  const hiddenCount = state.hiddenProjects.size;
  $("#hidden-projects-count").textContent = hiddenCount;
  $("#hidden-projects-count").hidden = !hiddenCount;
  $("#hidden-projects").title = `Hidden projects (${hiddenCount})`;
  $("#thread-section-label").textContent = state.archived ? "ARCHIVED PROJECTS" : "PROJECTS";
  $("#archive-view-toggle").title = state.archived ? "Show active projects" : "Show archived projects";
  $("#archive-view-toggle").setAttribute("aria-label", state.archived ? "Show active projects" : "Show archived projects");
  list.setAttribute("aria-label", state.archived ? "Archived projects and sessions" : "Projects and sessions");
  const visible = state.threads.filter((thread) => {
    const binding = threadBindings.get(thread.id);
    if (binding) return false;
    if (CodexAgents.isAgent(thread)) return false;
    if (isProjectHidden(thread.cwd)) return false;
    const label = `${thread.name || ""} ${thread.searchSnippet || ""} ${thread.preview || ""} ${thread.cwd || ""}`.toLowerCase();
    return label.includes(state.search.toLowerCase());
  });
  const loadMore = state.threadsNextCursor
    ? `<button class="load-more-threads" id="load-more-threads" ${state.threadsLoadingMore ? "disabled" : ""}>${state.threadsLoadingMore ? "Loading…" : "Load older sessions"}</button>`
    : "";
  if (!visible.length) {
    const empty = state.search ? "No matching sessions" : state.hiddenProjects.size ? "No visible projects" : state.archived ? "No archived projects" : "No projects yet";
    list.innerHTML = `<div class="thread-list-empty">${empty}</div>${loadMore}`;
    return;
  }
  const projects = new Map();
  for (const thread of visible) {
    const path = String(thread.cwd || "");
    const key = path ? normalizeProjectPath(path) : "__no_project__";
    if (!projects.has(key)) {
      projects.set(key, {
        key,
        path,
        name: path ? projectName(key) : "No working directory",
        sessions: [],
      });
    }
    projects.get(key).sessions.push(thread);
  }
  const activePath = state.activeThread?.cwd || state.activeThread?.thread?.cwd || "";
  const activeProject = activePath ? normalizeProjectPath(activePath) : "__no_project__";
  list.innerHTML = `<div class="project-list">${[...projects.values()].map((project) => {
    const collapsed = state.collapsedProjects.has(project.key);
    const active = project.key === activeProject ? " active" : "";
    const sessions = collapsed ? "" : `<div class="project-sessions">${orderedSessions(project.sessions).map((thread) => {
      const selected = thread.id === state.activeThread?.thread?.id ? " selected" : thread.id === questionPane.threadId ? " pane-selected" : "";
      const name = thread.name || thread.preview || "Untitled session";
      const updated = relativeTime(thread.updatedAt);
      const detail = state.search && thread.searchSnippet
        ? thread.searchSnippet
        : thread.name && thread.preview ? thread.preview : "";
      const branch = branchFor(thread.id);
      const metadata = branch ? `Question branch · ${updated}` : detail ? `${updated} · ${shorten(detail, 42)}` : updated;
      return `<button class="thread-row${selected}${thread.branchDepth ? " branch-row" : ""}" style="--branch-depth:${Math.min(thread.branchDepth, 4)}" data-thread-id="${esc(thread.id)}" title="${esc(project.path)}">
        <span class="thread-row-icon${thread.status?.type === "active" ? " running" : ""}">${icon(branch ? "fork" : "message")}</span>
        <span class="thread-row-copy"><strong>${esc(shorten(name, 48))}</strong><small>${esc(metadata)}</small></span>
      </button>`;
    }).join("")}</div>`;
    const projectActions = project.path
      ? `<button type="button" class="project-new-session" data-new-session-path="${esc(project.path)}" title="New session in ${esc(project.name)}" aria-label="New session in ${esc(project.name)}">${icon("plus")}</button>`
      : "";
    const deleteProject = project.path
      ? `<button type="button" class="project-delete" data-delete-project="${esc(project.path)}" data-project-name="${esc(project.name)}" title="Select sessions to delete in ${esc(project.name)}" aria-label="Select sessions to delete in ${esc(project.name)}">${icon("trash")}</button>`
      : "";
    const hideProject = project.path
      ? `<button type="button" class="project-hide" data-hide-project="${esc(project.key)}" title="Hide project ${esc(project.name)}" aria-label="Hide project ${esc(project.name)}">${icon("eye-off")}</button>`
      : "";
    return `<section class="project-group${active}" aria-label="Project ${esc(project.name)}">
      <div class="project-heading">
        <button type="button" class="project-toggle" data-project-toggle="${esc(project.key)}" aria-expanded="${!collapsed}">
          <span class="project-chevron" aria-hidden="true">${icon("chevron-right")}</span><span class="project-icon" aria-hidden="true">${icon("folder")}</span>
          <span class="project-copy"><strong>${esc(project.name)}</strong><small title="${esc(project.path)}">${esc(project.path || "Working directory unavailable")}</small></span>
        </button><div class="project-actions">${projectActions}${hideProject}${deleteProject}</div>
      </div>${sessions}
    </section>`;
  }).join("")}</div>${loadMore}`;
}

function normalizeProjectPath(path) {
  const value = String(path || "").trim();
  const trimmed = value.replace(/[\\/]+$/, "");
  if (!trimmed) return value.startsWith("/") || value.startsWith("\\") ? value[0] : value;
  return trimmed;
}

function projectName(path) {
  const parts = String(path).split(/[\\/]/).filter(Boolean);
  return parts.at(-1) || path;
}

function isProjectHidden(path) {
  return Boolean(path && state.hiddenProjects.has(normalizeProjectPath(path)));
}

function setProjectHidden(path, hidden) {
  const key = normalizeProjectPath(path);
  const next = readHiddenProjects();
  if (hidden) next.add(key);
  else next.delete(key);
  try {
    localStorage.setItem(HIDDEN_PROJECTS_KEY, JSON.stringify([...next]));
  } catch {
    toast("Could not save hidden projects in this browser", "error");
    return false;
  }
  state.hiddenProjects = next;
  renderThreads();
  renderWorkspaceRecents();
  renderHiddenProjects();
  return true;
}

function openHiddenProjects() {
  showDialog(`<div class="dialog-heading"><h2>Hidden projects</h2><button type="button" class="icon-button" data-close-dialog aria-label="Close hidden projects" title="Close">${icon("close")}</button></div><input class="dialog-input" id="hidden-project-search" type="search" placeholder="Search directories" aria-label="Search hidden projects" /><div id="hidden-project-list" class="hidden-project-list"></div>`);
  $("#hidden-project-search").addEventListener("input", renderHiddenProjects);
  renderHiddenProjects();
}

function renderHiddenProjects() {
  const root = $("#hidden-project-list");
  if (!root) return;
  const search = $("#hidden-project-search").value.trim().toLowerCase();
  const paths = [...state.hiddenProjects].filter((path) => path.toLowerCase().includes(search)).sort((a, b) => a.localeCompare(b));
  root.innerHTML = paths.length ? paths.map((path) => `<div class="hidden-project-row"><span class="hidden-project-icon">${icon("folder")}</span><div class="hidden-project-copy"><strong>${esc(projectName(path))}</strong><small>${esc(path)}</small></div><button type="button" class="quiet-button restore-project" data-restore-project="${esc(path)}" aria-label="Restore project ${esc(path)}" title="Restore project">${icon("eye")}<span>Restore</span></button></div>`).join("") : `<div class="thread-list-empty">${search ? "No matching directories" : "No hidden projects"}</div>`;
}

async function restoreProject(path) {
  if (!setProjectHidden(path, false)) return;
  expandProject(path);
  renderThreads();
  const queryVersion = state.threadsQueryVersion;
  try {
    const params = { modelProviders: [], cwd: path, archived: state.archived, limit: 60, sortKey: "updated_at", sortDirection: "desc" };
    const rows = [];
      const response = await api("thread/list", params);
      const registered = await readRegisteredThreads(params, response?.data || []);
      rows.push(...(response?.data || []), ...registered);
    const visible = await ordinaryThreads(rows);
    if (queryVersion !== state.threadsQueryVersion) return;
    state.threads = uniqueThreads([...state.threads, ...visible]);
    renderThreads();
    renderWorkspaceRecents();
  } catch (error) { toast(`Project restored; sessions could not be refreshed: ${error.message}`, "error"); }
}

function toggleProject(key) {
  if (state.collapsedProjects.has(key)) state.collapsedProjects.delete(key);
  else state.collapsedProjects.add(key);
  localStorage.setItem(COLLAPSED_PROJECTS_KEY, JSON.stringify([...state.collapsedProjects]));
  renderThreads();
}

function expandProject(path) {
  const key = path ? normalizeProjectPath(path) : "__no_project__";
  if (!state.collapsedProjects.delete(key)) return;
  localStorage.setItem(COLLAPSED_PROJECTS_KEY, JSON.stringify([...state.collapsedProjects]));
}

function renderWorkspaceRecents() {
  const paths = [...new Map(state.threads.filter((thread) => thread.cwd && !isProjectHidden(thread.cwd)).map((thread) => [normalizeProjectPath(thread.cwd), thread.cwd])).values()].slice(0, 4);
  const root = $("#workspace-recents");
  if (!root) return;
  if (!paths.length) { root.innerHTML = ""; return; }
  root.innerHTML = `<div class="recents-label">RECENT DIRECTORIES</div>${paths.map((path) => `<button class="recent-path" data-path="${esc(path)}">${icon("folder")}<span>${esc(path)}</span>${icon("arrow-right")}</button>`).join("")}`;
}

function renderModelOptions() {
  const select = $("#model-select");
  const current = state.activeThread
    ? (state.activeThread.model || state.activeThread.thread?.model || "")
    : state.newSessionModel;
  select.innerHTML = `<option value="">Default model</option>${state.models.filter((model) => !model.hidden).map((model) => `<option value="${esc(model.id)}">${esc(model.displayName || model.id)}</option>`).join("")}`;
  select.value = state.models.some((model) => model.id === current) ? current : "";
  select.disabled = !state.models.length || Boolean(state.activeThread?.historyReadOnly) || Boolean(embeddedAgent && state.activeThread?.thread?.canAcceptDirectInput === false);
  renderEffortOptions();
}

function renderEffortOptions() {
  const select = $("#effort-select");
  const current = state.activeThread
    ? (state.activeThread.reasoningEffort || state.activeThread.thread?.reasoningEffort || "")
    : state.newSessionEffort;
  const model = state.models.find((item) => item.id === $("#model-select").value);
  const efforts = model?.supportedReasoningEfforts || [];
  select.innerHTML = `<option value="">Default effort</option>${efforts.map((item) => {
    const value = item.reasoningEffort;
    return `<option value="${esc(value)}">${esc(value)}</option>`;
  }).join("")}`;
  select.value = efforts.some((item) => item.reasoningEffort === current) ? current : "";
  select.disabled = !model || !efforts.length || Boolean(state.activeThread?.historyReadOnly) || Boolean(embeddedAgent && state.activeThread?.thread?.canAcceptDirectInput === false);
}

function renderHeader() {
  renderForkOperation();
  syncRuntime();
  const data = state.activeThread;
  const thread = data?.thread;
  graphView.setThread(thread?.id, state.connected, state.running);
  $("#thread-title").textContent = thread ? (thread.name || thread.preview || "Untitled session") : "No session selected";
  $("#thread-path").textContent = thread?.cwd || "Choose a project session or start a new one";
  $("#composer-directory").textContent = thread?.cwd || "";
  $("#approval-policy-label").textContent = permissionLabel(data);
  $("#stop-turn").hidden = !state.running && !runtimeFor()?.workflowQueued;
  $("#stop-turn").disabled = !state.rpc || !state.turnId && !runtimeFor()?.workflowQueued || Boolean(runtimeFor()?.stopping) || Boolean(data?.historyReadOnly);
  $("#send-turn").hidden = false;
  $("#send-turn").disabled = !state.rpc || Boolean(runtimeFor()?.inflight && !runtimeFor()?.running) || state.historyBusy.has(thread?.id);
  if (runtimeFor()?.workflowQueued) $("#send-turn").disabled = true;
  $("#fork-thread").disabled = !thread || state.running || state.activeThreadArchived || state.historyBusy.has(thread?.id);
  $("#message-index-toggle").disabled = !thread;
  $("#send-turn").title = runtimeFor()?.running ? "Send follow-up" : "Send message";
  $("#composer-input").disabled = !state.rpc;
  const readOnlyAgent = embeddedAgent && (thread?.canAcceptDirectInput === false || data?.historyReadOnly);
  document.body.classList.toggle("agent-read-only", Boolean(readOnlyAgent));
  $("#agent-input-note").hidden = !embeddedAgent;
  $("#agent-input-note").textContent = embeddedHistoryOnly ? "Read-only saved conversation. Refresh the viewer to fetch updates." : data?.historyReadOnly ? "Saved history. Reconnect this agent to check for live updates." : readOnlyAgent ? "This agent receives tasks from its parent. You can inspect its work and stop the current turn." : "Messages here go directly to this agent.";
  const workflowMode = $("#workflow-message-mode");
  workflowMode.hidden = !managedWorkerPane || !data?.workflowBinding;
  workflowMode.disabled = !state.rpc || Boolean(runtimeFor()?.running || runtimeFor()?.workflowQueued);
  if (managedWorkerPane && data?.workflowBinding) {
    if (runtimeFor()?.running) workflowMode.value = data.workflowBinding.conversation?.mode === "question" ? "question" : "continue";
    $("#agent-input-note").textContent = runtimeFor()?.running ? "Messages join this task and are saved. /btw opens a temporary question." : "Messages are saved with this node. Discuss result preserves accepted work; Continue work rechecks affected dependants. /btw is temporary.";
    $("#composer-input").placeholder = runtimeFor()?.running ? "Add instructions or ask this worker…" : workflowMode.value === "continue" ? "Describe the additional work…" : "Ask this worker about its task or results…";
    workflowMode.querySelector('[value="continue"]').disabled = !data.workflowBinding.current;
  }
  if (readOnlyAgent) {
    $("#composer-input").disabled = true;
    $("#send-turn").disabled = true;
  }
  renderActivity();
  renderModelOptions();
  if (readOnlyAgent) { $("#model-select").disabled = true; $("#effort-select").disabled = true; }
  renderThreads();
  renderBranchBar();
  renderQuestionContext();
  renderPendingSteers();
}

function renderConversation(history = false) {
  const area = $("#conversation");
  if (!state.activeThread) {
    transcript.threadId = null;
    $("#follow-latest").hidden = true;
    if (area.querySelector(".welcome-state")) return;
    area.innerHTML = `<div class="welcome-state">
      <div class="welcome-symbol">C</div><h1>What are we building?</h1>
      <div class="welcome-workspace"><label for="workspace-path">WORKING DIRECTORY</label><div class="directory-input-wrap home-directory-picker"><div class="path-input-row"><input id="workspace-path" autocomplete="off" autocapitalize="off" spellcheck="false" aria-autocomplete="list" aria-controls="workspace-directory-suggestions" aria-expanded="false" placeholder="/absolute/path/to/project" value="${esc(localStorage.getItem("codex.web.cwd") || "")}" /><button id="start-workspace" class="icon-button accent-button" title="Start in this directory" aria-label="Start in this directory">${icon("arrow-right")}</button></div><div class="directory-suggestions" id="workspace-directory-suggestions" role="listbox" aria-label="Directories" hidden></div></div><div class="directory-hint">Type / to browse directories. Add / to enter a directory.</div></div>
      <div class="welcome-recents" id="workspace-recents"></div>
    </div>`;
    bindDirectoryAutocomplete($("#workspace-path"), $("#workspace-directory-suggestions"));
    renderWorkspaceRecents();
    return;
  }
  transcript.render(state.items, {
    threadId: state.activeThread.thread.id,
    turns: runtimeFor()?.turns,
    hasOlder: Boolean(state.threadTurnsCursor),
    loadingOlder: state.loadingOlderTurns,
    expandWork: state.expandWorking,
    agentInfo: threadId => agentsView.describe(threadId),
    agentsRevision: agentsView.revision,
    onWorkOpen: (turnId) => requestTurnHydration(turnId, 100),
    onWorkPrefetch: (turnId) => requestTurnHydration(turnId, 40),
    history,
  });
}

function pinConversationToBottom() {
  transcript.pin();
}

function closeMobileSidebar() {
  if (window.matchMedia("(max-width: 760px)").matches) {
    document.body.classList.add("sidebar-collapsed");
  }
}

function handleNotification(method, params) {
  if (temporaryQuestion.notification(method, params)) return;
  if (params.thread?.ephemeral && params.thread.threadSource === "web_btw") { transientThreads.add(params.thread.id); return; }
  if (transientThreads.has(params.threadId)) { if (method === "thread/closed") transientThreads.delete(params.threadId); return; }
  if (method === "workflow/updated") return;
  if (managedWorkerPane && params.threadId === embeddedThreadId && ["turn/started", "turn/completed"].includes(method)) {
    if (method === "turn/completed") $("#workflow-message-mode").value = "question";
    void refreshWorkflowConversation();
  }
  if (params.thread && isWorkbenchThread(params.thread)) {
    managedWorkflowThreads.add(params.thread.id);
    while (managedWorkflowThreads.size > 2048) managedWorkflowThreads.delete(managedWorkflowThreads.values().next().value);
  }
  const workflowThread = params.threadId || params.thread?.id;
  if (managedWorkflowThreads.has(workflowThread) && workflowThread !== state.activeThread?.thread?.id && method !== "serverRequest/resolved") {
    if (method === "thread/closed") managedWorkflowThreads.delete(workflowThread);
    return;
  }
  agentsView.observe(method, params);
  if (method === "thread/settings/updated") {
    const settings = params.threadSettings;
    if (!settings) return;
    if (state.activeThread?.thread?.id === params.threadId) {
      Object.assign(state.activeThread, {
        approvalPolicy: settings.approvalPolicy,
        sandbox: settings.sandboxPolicy,
        activePermissionProfile: settings.activePermissionProfile,
      });
      renderHeader();
      renderSessionStatus();
    }
    const pending = pendingPermissionUpdates.get(params.threadId);
    if (pending
      && (!pending.params.permissions || settings.activePermissionProfile?.id === pending.params.permissions)
      && (!pending.params.approvalPolicy || settings.approvalPolicy === pending.params.approvalPolicy)) {
      pending.resolve(settings);
    }
    return;
  }
  if (embeddedAgent && params.threadId === embeddedThreadId && ["turn/started", "turn/completed", "thread/status/changed", "thread/closed"].includes(method)) postToParent({ type: "codex:agent-event", method, params: { threadId: params.threadId, status: params.status, ...(params.turn ? { turn: { id: params.turn.id, status: params.turn.status } } : {}) } });
  if (method === "account/login/completed") {
    state.loginCompletions.set(params.loginId, params);
    if (state.loginCompletions.size > 8) state.loginCompletions.delete(state.loginCompletions.keys().next().value);
    finishAccountLogin(params);
    return;
  }
  if (method === "account/updated") {
    loadAccount();
    loadLoginRequirements();
    return;
  }
  pushActivity(method, params);
  const threadId = params.threadId || params.thread?.id;
  const runtime = runtimeFor(threadId);
  const visible = threadId && threadId === state.activeThread?.thread?.id;
  let confirmedSteer = false;
  if (method === "serverRequest/resolved") {
    state.approvals = state.approvals.filter((request) => request.id !== params.requestId);
    state.approval = state.approvals[0] || null;
    renderApproval();
  }
  if (runtime) {
    if (method === "turn/completed" || (method === "turn/started" && !runtime.completedTurns.has(params.turn.id))) rememberTurn(runtime, params.turn);
    if (method === "turn/started" && !runtime.completedTurns.has(params.turn?.id)) {
      if (runtime.turnId !== params.turn.id) runtime.activeItems.clear();
      Object.assign(runtime, { running: true, stopping: false, turnId: params.turn.id,
        startedAt: runtime.turns.get(params.turn.id)?.startedAt ?? Date.now(), phase: "working", detail: "" });
    }
    if (method === "turn/completed") {
      runtime.completedTurns.add(params.turn.id);
      if (runtime.completedTurns.size > 100) runtime.completedTurns.delete(runtime.completedTurns.values().next().value);
      if (!runtime.turnId || runtime.turnId === params.turn.id) {
        Object.assign(runtime, { running: false, sending: false, stopping: false, turnId: null, detail: "" });
        runtime.activeItems.clear();
      }
      refreshThreads();
    }
    if (method === "item/started") {
      runtime.activeItems.set(params.item.id, structuredClone(params.item));
      runtime.phase = activityPhase(params.item);
      runtime.detail = params.item.type === "commandExecution" ? params.item.command || "" : params.item.type === "reasoning" ? CodexTranscript.reasoningHeader(params.item) : "";
    }
    if (method === "item/completed") {
      runtime.activeItems.delete(params.item.id);
      const active = [...runtime.activeItems.values()].at(-1);
      runtime.phase = activityPhase(active);
      runtime.detail = active?.type === "reasoning" ? CodexTranscript.reasoningHeader(active) : "";
    }
    if (method === "item/reasoning/summaryTextDelta") {
      const item = runtime.activeItems.get(params.itemId) || { type: "reasoning", id: params.itemId, summary: [] };
      const index = params.summaryIndex || 0;
      item.summary = [...(item.summary || [])];
      item.summary[index] = (item.summary[index] || "") + (params.delta || "");
      runtime.activeItems.set(params.itemId, item);
      runtime.phase = "thinking";
      runtime.detail = CodexTranscript.reasoningHeader(item);
    }
    if (method === "item/agentMessage/delta") { runtime.phase = "responding"; runtime.detail = ""; }
    if (method === "thread/tokenUsage/updated") {
      runtime.tokenUsage = params.tokenUsage || null;
      runtime.tokenUsageSource = "live";
      if (visible) renderSessionStatus();
    }
    if (method === "error") {
      runtime.phase = params.willRetry ? "retrying" : "working";
      runtime.detail = params.error?.message || "App-server reported an error";
    }
    if (params.item?.clientId) {
      confirmedSteer = runtime.pendingSteers.has(params.item.clientId);
      runtime.pending.delete(params.item.clientId);
      runtime.pendingSteers.delete(params.item.clientId);
    }
  }
  if (params.item?.type === "userMessage") appendLiveUserMessageToIndex(threadId, params.turnId, params.item);
  if (method === "thread/started" && params.thread) {
    ordinaryThreads([params.thread]).then(rows => { for (const thread of rows) upsertThread(thread); }).catch(error => console.warn("Session mode lookup failed", error));
  } else if (method === "thread/name/updated") {
    refreshThreads();
    const thread = state.threads.find((item) => item.id === params.threadId);
    if (thread) thread.name = params.threadName || thread.name;
    if (state.activeThread?.thread?.id === params.threadId) state.activeThread.thread.name = params.threadName || state.activeThread.thread.name;
    renderHeader();
    renderThreads();
    renderQuestionTabs();
  } else if (method === "thread/archived" || method === "thread/deleted") {
    if (questionTabs().includes(params.threadId)) closeQuestionTab(params.threadId);
    if (method === "thread/deleted") forgetBranchLinks(params.threadId);
    state.threads = state.threads.filter((item) => item.id !== params.threadId);
    if (state.activeThread?.thread?.id === params.threadId) clearActiveThread();
    renderThreads();
  } else if (method === "thread/unarchived") {
    if (state.activeThread?.thread?.id === params.threadId) state.activeThreadArchived = false;
    state.threads = state.threads.filter((item) => item.id !== params.threadId);
    refreshThreads();
  }

  if (visible) {
    switch (method) {
      case "thread/reverted":
        if (!state.historyBusy.has(threadId)) {
          state.runtimes.delete(threadId);
          openThread(threadId, true);
        }
        break;
      case "turn/started":
        mergeTurnItems(params.turn);
        break;
      case "turn/completed":
        mergeTurnItems(params.turn);
        state.items = state.items.map((entry) => entry.turnId === params.turn.id ? { ...entry, live: false,
          interrupted: params.turn.status === "interrupted" && entry.live,
          item: entry.item.status === "inProgress" ? { ...entry.item, status: params.turn.status } : entry.item } : entry);
        if (["failed", "interrupted"].includes(params.turn.status)) upsertItem({ id: `turn-status-${params.turn.id}`, type: "turnStatus", status: params.turn.status, message: turnErrorText(params.turn.error) }, { turnId: params.turn.id });
        break;
      case "item/started":
      case "item/completed":
        upsertItem(params.item, {
          turnId: params.turnId || runtime?.turnId,
          live: method === "item/started",
          pending: false,
          ...(confirmedSteer ? { steer: true } : {}),
        });
        break;
      case "item/agentMessage/delta":
        appendAgentDelta(params);
        break;
      case "item/commandExecution/outputDelta":
      case "item/fileChange/outputDelta":
        appendItemOutput(params);
        break;
      case "item/fileChange/patchUpdated": {
        const entry = state.items.find((entry) => entry.item.id === params.itemId);
        if (entry) upsertItem({ ...entry.item, changes: params.changes || entry.item.changes });
        break;
      }
      case "item/plan/delta": {
        appendTextDelta(params, "plan");
        break;
      }
      case "item/reasoning/summaryTextDelta": {
        const previous = state.items.find((entry) => entry.item.id === params.itemId)?.item;
        const summary = [...(previous?.summary || [])];
        const index = params.summaryIndex || 0;
        summary[index] = (summary[index] || "") + (params.delta || "");
        upsertItem({ ...previous, type: "reasoning", id: params.itemId, summary }, { turnId: params.turnId, live: true });
        break;
      }
      case "turn/diff/updated":
        state.diff = params.diff || "";
        renderInspector();
        break;
      case "turn/plan/updated":
        if (params.plan) upsertItem({ type: "planUpdate", id: `plan-${params.turnId}`, steps: params.plan, explanation: params.explanation }, { turnId: params.turnId });
        break;
      case "error":
        upsertItem({ id: `turn-error-${params.turnId || runtime?.turnId || "session"}`, type: "turnStatus", status: "failed", willRetry: params.willRetry, message: turnErrorText(params.error) || "App-server reported an error" }, { turnId: params.turnId || runtime?.turnId });
        toast(params.error?.message || "App-server reported an error", "error");
        break;
      default:
        break;
    }
  }
  if (visible) {
    renderPendingSteers();
    syncRuntime();
    scheduleChatRender();
    if (["turn/started", "turn/completed"].includes(method)) renderHeader();
    if (!$("#inspector").hidden) renderInspector();
  }
}

function upsertThread(thread) {
  agentsView.observeThread(thread);
  if (isWorkbenchThread(thread)) return;
  if (CodexAgents.isAgent(thread)) return;
  const binding = threadBindings.get(thread.id);
  if (binding) return;
  const index = state.threads.findIndex((item) => item.id === thread.id);
  if (index >= 0) state.threads[index] = { ...state.threads[index], ...thread };
  else state.threads.unshift(thread);
  renderThreads();
  renderWorkspaceRecents();
}

function upsertItem(item, metadata = {}) {
  if (!item?.id) return;
  const index = state.items.findIndex((entry) => entry.item.id === item.id || (item.clientId && entry.item.clientId === item.clientId));
  if (index >= 0) state.items[index] = { ...state.items[index], ...metadata, item };
  else state.items.push({ item, turnId: runtimeFor()?.turnId, ...metadata });
}

function appendAgentDelta(params) {
  appendTextDelta(params, "agentMessage");
}

function appendTextDelta(params, type) {
  const item = state.items.find((row) => row.item.id === params.itemId)?.item;
  upsertItem({ ...item, type, id: params.itemId, text: `${item?.text || ""}${params.delta || ""}` }, { turnId: params.turnId, live: true });
}

function appendItemOutput(params) {
  const entry = state.items.find((row) => row.item.id === params.itemId);
  if (!entry) return;
  if (entry.item.type === "commandExecution") {
    entry.item.aggregatedOutput = `${entry.item.aggregatedOutput || ""}${params.delta || ""}`;
  } else if (entry.item.type === "fileChange") {
    entry.item.output = `${entry.item.output || ""}${params.delta || ""}`;
  }
  entry.revision = (entry.revision || 0) + 1;
}

function mergeTurnItems(turn) {
  for (const item of turn.items || []) agentsView.observeItem(item, state.activeThread?.thread?.id, true, turn.id);
  for (const entry of hydrateTurnItems([turn])) {
    if (entry.item.clientId) {
      runtimeFor()?.pending.delete(entry.item.clientId);
      runtimeFor()?.pendingSteers.delete(entry.item.clientId);
    }
    upsertItem(entry.item, { ...entry, pending: false });
  }
}

function handleServerRequest(request) {
  if (state.approvals.some((pending) => pending.id === request.id)) return;
  state.approvals.push(request);
  state.approval = state.approvals[0] || null;
  renderApproval();
}

function renderApproval() {
  renderActivity();
  const root = $("#approval-layer");
  const request = state.approval;
  root.hidden = !request;
  if (!request) {
    if (root.open) root.close();
    root.approvalRequest = null;
    root.replaceChildren();
    return;
  }
  if (root.open && root.approvalRequest === request) return;
  const params = request.params || {};
  const command = params.command || params.cmd || params.reason || "";
  const isCommand = request.method === "item/commandExecution/requestApproval" || request.method === "execCommandApproval";
  const isFile = request.method === "item/fileChange/requestApproval" || request.method === "applyPatchApproval" || request.method === "item/fileChange/requestApproval";
  const title = isCommand ? "Allow command?" : isFile ? "Apply file changes?" : "Codex needs a response";
  const subtitle = isCommand ? "Review the command and working directory before allowing it." : isFile ? "Review the proposed workspace changes before continuing." : request.method;
  const detail = command ? `<pre class="approval-code">${esc(command)}</pre>` : `<pre class="approval-json">${esc(JSON.stringify(params, null, 2))}</pre>`;
  const buttons = isCommand
    ? `<button class="quiet-button" data-approval="decline">Deny</button><button class="quiet-button" data-approval="acceptForSession">Allow this session</button><button class="approval-primary" data-approval="accept">Allow once</button>`
    : isFile
      ? `<button class="quiet-button" data-approval="decline">Deny</button><button class="approval-primary" data-approval="accept">Apply changes</button>`
      : `<button class="quiet-button" data-approval="reject">Reject request</button>`;
  root.innerHTML = `<div class="approval-backdrop"><section class="approval-card"><header class="approval-header"><div class="approval-icon">${icon("alert")}</div><div class="approval-copy"><span class="eyebrow">APPROVAL REQUIRED</span><h2 id="approval-title">${title}</h2><p>${esc(subtitle)}</p></div></header><div class="approval-detail" tabindex="0" role="region" aria-label="Approval details">${params.cwd ? `<div class="approval-path"><span>DIRECTORY</span><code>${esc(params.cwd)}</code></div>` : ""}${detail}</div><div class="approval-actions">${buttons}</div></section></div>`;
  root.approvalRequest = request;
  if (!root.open) root.showModal();
  else root.querySelector(".approval-detail").focus({ preventScroll: true });
}

function resolveApproval(decision) {
  const request = state.approval;
  if (!request || !state.rpc) return;
  const currentMethods = ["item/commandExecution/requestApproval", "item/fileChange/requestApproval"];
  const legacyMethods = ["execCommandApproval", "applyPatchApproval"];
  const isLegacy = legacyMethods.includes(request.method);
  if (decision === "reject" || (!currentMethods.includes(request.method) && !isLegacy)) {
    state.rpc.reject(request.id, -32000, "Request rejected by the user");
  } else if (isLegacy) {
    const legacyDecision = ({
      accept: "approved",
      acceptForSession: "approved_for_session",
      decline: { denied: { rejection: "Denied by the user" } },
      cancel: "abort",
    })[decision];
    state.rpc.respond(request.id, { decision: legacyDecision });
  } else {
    state.rpc.respond(request.id, { decision });
  }
  state.approvals = state.approvals.filter((item) => item.id !== request.id);
  state.approval = state.approvals[0] || null;
  renderApproval();
}

async function openThread(threadId, preservePosition = false) {
  const requestId = ++state.threadOpenRequestId;
  if (!embeddedThreadId) {
    let response;
    try { response = await api("workflow", { request: { action: "binding", thread_id: threadId } }); }
    catch (error) { if (requestId === state.threadOpenRequestId) toast(error.message, "error"); return false; }
    if (requestId !== state.threadOpenRequestId) return false;
    if (response.result?.id) {
      toast("The legacy Blueprint workspace has been retired. Its saved data remains intact. Use codex-design for new workflows.", "error");
      return false;
    }
  }
  if (embeddedThreadId && threadId !== embeddedThreadId) {
    postToParent({ type: "codex:open-main", threadId, fork: state.forkOperation?.targetId === threadId });
    return true;
  }
  if (!embeddedThreadId && state.activeThread?.thread?.id !== threadId) closeQuestionPane();
  const previousThreadId = state.activeThread?.thread?.id;
  state.threadOpenTarget = threadId;
  const archived = state.archived;
  const runtime = runtimeFor(threadId);
  const usageAtResume = runtime.tokenUsage;
  try {
    let response;
    try {
      if (embeddedHistoryOnly) {
        const { thread } = await api("thread/read", { threadId, includeTurns: false });
        response = { thread, model: thread?.model, reasoningEffort: thread?.reasoningEffort, historyReadOnly: true };
      } else {
        response = await api("thread/resume", {
          threadId,
          excludeTurns: true,
          initialTurnsPage: { limit: 40, sortDirection: "desc", itemsView: "summary" },
          ...(managedWorkerPane ? { config: { "features.multi_agent": false, "features.multi_agent_v2": false } } : {}),
        });
      }
    } catch (error) {
      if (!embeddedAgent || embeddedHistoryOnly) throw error;
      const { thread } = await api("thread/read", { threadId, includeTurns: false });
      response = { thread, model: thread?.model, reasoningEffort: thread?.reasoningEffort, historyReadOnly: true };
    }
    if (requestId !== state.threadOpenRequestId) {
      unsubscribeInactiveThread(threadId);
      return false;
    }
    if (response.thread?.id !== threadId) {
      unsubscribeInactiveThread(response.thread?.id);
      throw new Error("App-server returned a different session. The requested session was not opened.");
    }
    let page = response.initialTurnsPage;
    let turns = page ? [...page.data].reverse() : [...(response.thread?.turns || [])];
    if (!page && !turns.length) {
      const pageResponse = await api("thread/turns/list", { threadId, limit: 40, sortDirection: "desc", itemsView: "summary" });
      if (requestId !== state.threadOpenRequestId) {
        unsubscribeInactiveThread(threadId);
        return false;
      }
      turns = [...(pageResponse.data || [])].reverse();
      page = pageResponse;
    }
    if (managedWorkerPane) {
      const binding = await api("workflow", { request: { action: "worker_binding", thread_id: threadId } });
      if (requestId !== state.threadOpenRequestId) return false;
      if (!binding.result?.binding) throw new Error("This worker has no managed execution binding. Its saved history remains available in read-only mode.");
      response.workflowBinding = binding.result.binding;
      response.thread.canAcceptDirectInput = !response.historyReadOnly;
    } else if (embeddedAgent && response.thread.canAcceptDirectInput == null) response.thread.canAcceptDirectInput = false;
    agentsView.observeThread(response.thread);
    if (!embeddedAgent) agentsView.setRoot(response.thread);
    for (const turn of turns) for (const item of turn.items || []) agentsView.observeItem(item, threadId, true, turn.id);
    if (state.activeThread?.thread?.id !== threadId) {
      saveSessionDraft(state.activeThread?.thread?.id || "__new__", { text: $("#composer-input").value, images: state.pendingImages });
      const draft = loadSessionDraft(threadId);
      $("#composer-input").value = draft?.text || "";
      state.pendingImages = draft?.images || [];
      resizeComposer();
      renderImageAttachments();
      state.questionContext = null;
      renderQuestionContext();
      $("#slash-menu")?.remove();
    }
    state.activeThread = response;
    void refreshSavedTokenUsage(response.thread, requestId, usageAtResume);
    if (!embeddedThreadId) sessionStorage.setItem("codex.web.normalThread", threadId);
    state.threadOpenTarget = null;
    if (previousThreadId && previousThreadId !== threadId) unsubscribeInactiveThread(previousThreadId);
    state.activeThreadArchived = archived;
    state.threadTurnsCursor = page?.nextCursor || null;
    state.loadingOlderTurns = false;
    state.items = hydrateTurnItems(turns, { placeholders: true });
    for (const turn of turns) {
      rememberTurn(runtime, turn);
      if (turn.itemsView === "summary") runtime.turnHydration.set(turn.id, "idle");
      else if (turn.itemsView === "full") runtime.turnHydration.set(turn.id, "full");
    }
    for (const entry of state.items) if (entry.item.clientId) {
      runtime.pending.delete(entry.item.clientId);
      runtime.pendingSteers.delete(entry.item.clientId);
    }
    state.items.push(...runtime.pending.values());
    // App-server serializes the resume snapshot with this thread's events.
    // Replaying earlier deltas here would duplicate text already in the snapshot.
    {
      const active = turns.find((turn) => turn.status === "inProgress");
      runtime.running = Boolean(active);
      runtime.turnId = active?.id || null;
      if (!active) runtime.stopping = false;
      runtime.startedAt = active ? runtime.turns.get(active.id)?.startedAt ?? Date.now() : null;
      runtime.activeItems.clear();
      for (const entry of state.items.filter((entry) => entry.live)) runtime.activeItems.set(entry.item.id, structuredClone(entry.item));
      const item = [...runtime.activeItems.values()].at(-1);
      runtime.phase = activityPhase(item);
      runtime.detail = item?.type === "reasoning" ? CodexTranscript.reasoningHeader(item) : "";
    }
    state.diff = "";
    localStorage.setItem("codex.web.cwd", response.cwd || response.thread.cwd || "");
    renderHeader();
    renderConversation(false);
    prefetchRecentTurnDetails(turns);
    if (!preservePosition) pinConversationToBottom();
    renderInspector();
    closeMobileSidebar();
    if (!preservePosition || previousThreadId !== threadId) closeDialog();
    if (embeddedThreadId) {
      if (!embeddedAgent) await restoreQuestionContext();
      postToParent({ type: "codex:ready", threadId, name: response.thread.name, ...(embeddedAgent ? { thread: response.thread } : {}) });
    }
    return true;
  } catch (error) {
    if (requestId === state.threadOpenRequestId && state.threadOpenTarget === threadId) state.threadOpenTarget = null;
    toast(error.message, "error");
    if (embeddedThreadId) postToParent({ type: "codex:pane-error", threadId, error: error.message, errorCode: error.code });
    return false;
  }
}

async function loadOlderTurns() {
  const threadId = state.activeThread?.thread?.id;
  const requestId = state.threadOpenRequestId;
  const cursor = state.threadTurnsCursor;
  if (!threadId || !cursor) return { loaded: false, exhausted: true };
  if (state.loadingOlderTurns && state.olderTurnsPromise) return state.olderTurnsPromise;
  state.loadingOlderTurns = true;
  transcript.pause();
  renderConversation(true);
  const task = (async () => {
    const response = await api("thread/turns/list", {
      threadId,
      cursor,
      limit: 40,
      sortDirection: "desc",
      itemsView: "summary",
    });
    if (state.activeThread?.thread?.id !== threadId || state.threadOpenRequestId !== requestId
      || state.threadTurnsCursor !== cursor) return { loaded: false, superseded: true };
    const existing = new Set(state.items.map((entry) => entry.item.id).filter(Boolean));
    const olderItems = [];
    for (const turn of response.data || []) {
      const runtime = runtimeFor(threadId);
      rememberTurn(runtime, turn);
      if (turn.itemsView === "summary") runtime.turnHydration.set(turn.id, "idle");
      else if (turn.itemsView === "full") runtime.turnHydration.set(turn.id, "full");
    }
    for (const entry of hydrateTurnItems([...(response.data || [])].reverse(), { placeholders: true })) {
        const item = entry.item;
        if (item.id && existing.has(item.id)) continue;
        if (item.id) existing.add(item.id);
        olderItems.push(entry);
    }
    state.items = [...olderItems, ...state.items];
    state.threadTurnsCursor = response.nextCursor || null;
    return { loaded: true, turnIds: (response.data || []).map((turn) => turn.id), nextCursor: state.threadTurnsCursor };
  })();
  state.olderTurnsPromise = task;
  try {
    return await task;
  } catch (error) {
    if (state.activeThread?.thread?.id === threadId) toast(error.message, "error");
    return { loaded: false, error };
  } finally {
    if (state.olderTurnsPromise === task) state.olderTurnsPromise = null;
    if (state.activeThread?.thread?.id === threadId && state.threadOpenRequestId === requestId) {
      state.loadingOlderTurns = false;
      renderConversation(true);
    }
  }
}

async function startThread(path, firstMessage = "") {
  if (!embeddedThreadId) closeQuestionPane();
  if (state.creating) return;
  const requestId = ++state.threadOpenRequestId;
  const cwd = path.trim();
  const model = $("#model-select").value;
  const effort = $("#effort-select").value;
  if (!cwd || (!cwd.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(cwd))) {
    toast("Enter an absolute working directory path", "error");
    return;
  }
  const previousThreadId = state.activeThread?.thread?.id;
  const openTarget = `__new__:${requestId}`;
  state.threadOpenTarget = openTarget;
  state.creating = true;
  try {
    let formatting = {};
    if (state.mathOutputFormat) {
      const config = await api("config/read", { includeLayers: false, cwd });
      if (requestId !== state.threadOpenRequestId) return;
      if (!config.config || typeof config.config !== "object") throw new Error("Cannot load the effective project configuration safely.");
      const existing = config.config?.developer_instructions;
      if (existing != null && typeof existing !== "string") throw new Error("Cannot safely preserve the existing developer instructions.");
      formatting = { developerInstructions: [existing, MATH_FORMAT_INSTRUCTIONS].filter(Boolean).join("\n\n") };
    }
    const response = await api("thread/start", {
      cwd,
      ...(state.approvalPolicy ? { approvalPolicy: state.approvalPolicy } : {}),
      ...(permissionPresets.some(preset => preset.id === state.newSessionPermissions) ? { permissions: state.newSessionPermissions } : {}),
      model: model || undefined,
      ...formatting,
    });
    if (requestId !== state.threadOpenRequestId) {
      unsubscribeInactiveThread(response.thread?.id);
      return;
    }
    saveSessionDraft(previousThreadId || "__new__", { text: $("#composer-input").value, images: state.pendingImages });
    state.activeThread = response;
    agentsView.setRoot(response.thread);
    if (!embeddedThreadId) sessionStorage.setItem("codex.web.normalThread", response.thread.id);
    state.threadOpenTarget = null;
    if (previousThreadId && previousThreadId !== response.thread.id) unsubscribeInactiveThread(previousThreadId);
    state.questionContext = null;
    state.activeThreadArchived = false;
    state.items = [];
    state.threadTurnsCursor = null;
    state.loadingOlderTurns = false;
    runtimeFor(response.thread.id);
    state.diff = "";
    expandProject(cwd);
    localStorage.setItem("codex.web.cwd", cwd);
    upsertThread(response.thread);
    renderHeader();
    renderConversation();
    pinConversationToBottom();
    closeMobileSidebar();
    closeDialog();
    if (effort) {
      try {
        await api("thread/settings/update", { threadId: response.thread.id, effort });
        if (requestId !== state.threadOpenRequestId || state.activeThread?.thread?.id !== response.thread.id) return;
        state.activeThread.reasoningEffort = effort;
        renderHeader();
      } catch (error) {
        toast(`Session started, but reasoning effort could not be applied: ${error.message}`, "error");
      }
    }
    if (embeddedThreadId) {
      postToParent({ type: "codex:open-main", threadId: response.thread.id, draft: { text: firstMessage, images: state.pendingImages } });
      return;
    }
    if (firstMessage || state.pendingImages.length) await sendTurn(firstMessage);
    return response.thread.id;
  } catch (error) {
    toast(error.message, "error");
  } finally {
    if (requestId === state.threadOpenRequestId && state.threadOpenTarget === openTarget) state.threadOpenTarget = null;
    state.creating = false;
  }
}

function clearActiveThread() {
  agentsView.setRoot(null);
  if (!embeddedThreadId) closeQuestionPane();
  else postToParent({ type: "codex:close-pane", threadId: embeddedThreadId });
  state.threadOpenRequestId += 1;
  state.threadOpenTarget = null;
  state.activeThread = null;
  state.questionContext = null;
  state.activeThreadArchived = false;
  state.items = [];
  state.threadTurnsCursor = null;
  state.loadingOlderTurns = false;
  state.running = false;
  state.turnId = null;
  state.diff = "";
  renderHeader();
  renderConversation();
  renderInspector();
}

async function refreshWorkflowConversation() {
  if (!managedWorkerPane || !state.activeThread) return;
  const threadId = state.activeThread.thread.id, ticket = state.threadOpenRequestId;
  try {
    const response = await api("workflow", { request: { action: "worker_binding", thread_id: threadId } });
    if (ticket !== state.threadOpenRequestId || state.activeThread?.thread.id !== threadId) return;
    if (response.result?.binding) state.activeThread.workflowBinding = response.result.binding;
    renderHeader();
  } catch {}
}

async function sendWorkflowMessage(threadId, input, clientId, mode) {
  const runtime = runtimeFor(threadId), binding = state.activeThread?.workflowBinding;
  if (!binding) throw new Error("The worker execution binding is unavailable");
  const ticket = state.threadOpenRequestId;
  const result = (await api("workflow", { request: { action: "run_message", id: binding.run_id, node_id: binding.node_id, thread_id: threadId, input, mode, client_id: clientId } })).result;
  if (!result) throw new Error("The backend did not return a message receipt");
  let receipt = result;
  runtime.workflowQueued = receipt;
  runtime.detail = "Queued for this worker";
  renderHeader();
  try {
    const deadline = Date.now() + 45000;
    while (receipt.delivery === "queued") {
      if (ticket !== state.threadOpenRequestId || state.activeThread?.thread.id !== threadId) throw new Error("Conversation changed; the queued message remains saved. Reopen this worker to check delivery.");
      if (Date.now() >= deadline) throw new Error("The message remains queued. Check the worker status; retrying the same message will reuse its receipt.");
      await new Promise(resolve => setTimeout(resolve, 250));
      receipt = (await api("workflow", { request: { action: "run_message_read", id: binding.run_id, client_id: clientId } })).result;
    }
    if (receipt.delivery !== "accepted") throw new Error(receipt.error || "The worker did not accept the message");
    void refreshWorkflowConversation();
    return receipt;
  } finally {
    runtime.workflowQueued = null;
    if (ticket === state.threadOpenRequestId) renderHeader();
  }
}

$("#workflow-message-mode").addEventListener("change", () => renderHeader());

async function sendTurn(text = $("#composer-input").value) {
  if (embeddedAgent && (state.activeThread?.thread?.canAcceptDirectInput === false || state.activeThread?.historyReadOnly)) return;
  if (state.historyBusy.has(state.activeThread?.thread?.id)) return;
  const message = text.trim();
  if (!message && !state.pendingImages.length) return;
  if (!state.activeThread) {
    const path = $("#workspace-path")?.value || localStorage.getItem("codex.web.cwd") || "";
    if (!path) { openNewThreadDialog(message); return; }
    await startThread(path, message);
    return;
  }
  const threadId = state.activeThread.thread.id;
  const runtime = runtimeFor(threadId);
  if (!state.rpc) return;
  const expectedTurnId = runtime.running ? runtime.turnId : null;
  if (runtime.running && !expectedTurnId) return;
  const isSteer = Boolean(expectedTurnId);
  if (!isSteer && runtime.inflight) return;
  const images = [...state.pendingImages];
  const questionContext = state.questionContext?.pending && state.questionContext.threadId === threadId ? state.questionContext : null;
  let clientUserMessageId = crypto.randomUUID();
  const input = [];
  if (message || questionContext?.quote) input.push({ type: "text", text: questionContext?.quote ? `Regarding this record:\n\n${questionContext.quote}\n\nQuestion: ${message}` : message, textElements: [] });
  if (questionContext) {
    questionContext.pending = false;
    if (!questionContext.persistent) {
      state.questionContext = null;
      renderQuestionContext();
    }
  }
  input.push(...images.map((image) => ({ type: "image", url: image.dataUrl, detail: "auto" })));
  const workflowMode = runtime.running ? "auto" : $("#workflow-message-mode").value;
  if (managedWorkerPane) {
    const signature = JSON.stringify([input, workflowMode]);
    if (runtime.workflowRetry?.signature === signature) clientUserMessageId = runtime.workflowRetry.clientId;
    else runtime.workflowRetry = { signature, clientId: clientUserMessageId };
  }
  const displayText = questionContext?.quote ? `Regarding selected record: ${message || "Question"}` : message || `${images.length} image attachment${images.length === 1 ? "" : "s"}`;
  const pending = { item: { type: "userMessage", id: clientUserMessageId, clientId: clientUserMessageId, content: input }, pending: true, turnId: expectedTurnId, displayText };
  if (isSteer) {
    runtime.pendingSteers.set(clientUserMessageId, pending);
  } else {
    runtime.pending.set(clientUserMessageId, pending);
    runtime.sending = true;
    runtime.inflight = true;
    runtime.startedAt = Date.now();
    runtime.phase = "sending";
    runtime.detail = "";
    state.items.push(pending);
  }
  state.pendingImages = [];
  saveSessionDraft(threadId, { text: "", images: [] });
  $("#composer-input").value = "";
  resizeComposer();
  renderImageAttachments();
  renderHeader();
  renderConversation();
  transcript.pin();
  try {
    const response = managedWorkerPane
      ? await sendWorkflowMessage(threadId, input, clientUserMessageId, workflowMode)
      : await api(expectedTurnId ? "turn/steer" : "turn/start", { threadId, input, clientUserMessageId, ...(expectedTurnId ? { expectedTurnId } : {}) });
    if (managedWorkerPane) runtime.workflowRetry = null;
    const turnId = response?.turn?.id || response?.turnId || expectedTurnId;
    if (!isSteer) {
      pending.pending = false;
      pending.turnId = turnId;
      pending.revision = (pending.revision || 0) + 1;
    }
    if (turnId && !runtime.completedTurns.has(turnId) && (!runtime.turnId || runtime.turnId === turnId)) {
      runtime.turnId = turnId;
      runtime.running = true;
      if (runtime.phase === "sending") runtime.phase = "working";
    }
    if (state.activeThread?.thread?.id === threadId && response?.turn && !runtime.completedTurns.has(turnId)) {
      // Notifications may already contain newer data than this RPC snapshot.
      for (const entry of hydrateTurnItems([response.turn])) {
        if (entry.item.clientId) {
          runtime.pending.delete(entry.item.clientId);
          runtime.pendingSteers.delete(entry.item.clientId);
        }
        if (!state.items.some((row) => row.item.id === entry.item.id)) upsertItem(entry.item, { ...entry, pending: false });
      }
    }
  } catch (error) {
    if (questionContext) {
      questionContext.pending = true;
      if (!questionContext.persistent) {
        state.questionContext = questionContext;
        renderQuestionContext();
      }
    }
    runtime.pending.delete(clientUserMessageId);
    runtime.pendingSteers.delete(clientUserMessageId);
    if (state.activeThread?.thread?.id === threadId) {
      state.items = state.items.filter((entry) => entry !== pending);
      if (!$("#composer-input").value && !state.pendingImages.length) {
        $("#composer-input").value = text;
        state.pendingImages = images;
        saveSessionDraft(threadId, { text, images });
        resizeComposer();
        renderImageAttachments();
      } else {
        upsertItem({ ...pending.item }, { pending: false, failed: true });
      }
    } else {
      pending.pending = false;
      pending.failed = true;
      delete pending.displayText;
      runtime.pending.set(clientUserMessageId, pending);
    }
    toast(error.message, "error");
  } finally {
    if (!isSteer) {
      runtime.sending = false;
      runtime.inflight = false;
    }
    if (state.activeThread?.thread?.id === threadId) { renderHeader(); renderConversation(); }
  }
}

async function stopTurn() {
  if (state.activeThread?.historyReadOnly) return;
  const threadId = state.activeThread?.thread?.id;
  if (!threadId || !state.turnId && !runtimeFor()?.workflowQueued) return;
  const runtime = runtimeFor(threadId);
  if (runtime.stopping) return;
  runtime.stopping = true;
  renderHeader();
  try {
    if (managedWorkerPane) {
      const binding = (await api("workflow", { request: { action: "worker_binding", thread_id: threadId } })).result?.binding;
      if (!binding) throw new Error("The worker binding is unavailable");
      await api("workflow", { request: { action: "run_message_stop", id: binding.run_id, attempt_id: runtime.workflowQueued?.attempt_id || binding.attempt_id } });
    } else await api("turn/interrupt", { threadId, turnId: runtime.turnId });
  } catch (error) {
    runtime.stopping = false;
    toast(error.message, "error");
    if (state.activeThread?.thread?.id === threadId) renderHeader();
  }
}

async function setThreadModel(model, effort) {
  if (embeddedAgent && (state.activeThread?.thread?.canAcceptDirectInput === false || state.activeThread?.historyReadOnly)) return;
  if (!state.activeThread) {
    state.newSessionModel = model || "";
    state.newSessionEffort = effort || "";
    if (state.newSessionModel) localStorage.setItem("codex.web.newSessionModel", state.newSessionModel);
    else localStorage.removeItem("codex.web.newSessionModel");
    if (state.newSessionEffort) localStorage.setItem("codex.web.newSessionEffort", state.newSessionEffort);
    else localStorage.removeItem("codex.web.newSessionEffort");
    renderModelOptions();
    return;
  }
  const threadId = state.activeThread.thread.id;
  try {
    await api("thread/settings/update", {
      threadId,
      model: model || null,
      ...(effort !== undefined ? { effort: effort || null } : {}),
    });
    if (state.activeThread?.thread?.id !== threadId) return;
    state.activeThread.model = model || state.activeThread.thread.model;
    if (effort !== undefined) state.activeThread.reasoningEffort = effort || null;
    renderModelOptions();
    toast("Session settings updated");
  } catch (error) { toast(error.message, "error"); }
}

async function updateSessionPermissions(threadId, params) {
  if (pendingPermissionUpdates.has(threadId)) throw new Error("A permission change is already pending for this session.");
  let timer;
  const confirmed = new Promise((resolve, reject) => {
    timer = window.setTimeout(() => reject(new Error("The backend has not confirmed the permission change. Reopen the session to check its current settings.")), 15000);
    pendingPermissionUpdates.set(threadId, { params, resolve, reject });
  });
  try {
    const [, settings] = await Promise.all([api("thread/settings/update", { threadId, ...params }), confirmed]);
    return settings;
  } finally {
    window.clearTimeout(timer);
    pendingPermissionUpdates.delete(threadId);
  }
}

function bindDirectoryAutocomplete(input, suggestions) {
  if (!input || !suggestions || input.dataset.directoryPickerBound) return;
  input.dataset.directoryPickerBound = "true";
  let lookupTimer = null;
  let lookupVersion = 0;
  let controller = null;
  let matches = [];
  let selectedIndex = -1;
  let renderedValue = null;
  let renderedHTML = "";

  const resetSelection = () => {
    selectedIndex = -1;
    input.removeAttribute("aria-activedescendant");
    suggestions.querySelectorAll(".directory-option.active").forEach((option) => {
      option.classList.remove("active");
      option.setAttribute("aria-selected", "false");
    });
  };

  const hideSuggestions = () => {
    window.clearTimeout(lookupTimer);
    controller?.abort();
    lookupVersion += 1;
    suggestions.hidden = true;
    suggestions.innerHTML = "";
    renderedHTML = "";
    suggestions.removeAttribute("aria-busy");
    input.setAttribute("aria-expanded", "false");
    matches = [];
    renderedValue = null;
    resetSelection();
  };

  const renderSuggestions = (directories, parent, prefix, message = "") => {
    matches = directories.map((name) => ({
      name,
      path: `${parent.endsWith("/") ? parent : `${parent}/`}${name}/`,
    }));
    resetSelection();
    const rows = matches.map(({ name, path }, index) => {
      const emphasized = prefix && name.startsWith(prefix)
        ? `<strong>${esc(name.slice(0, prefix.length))}</strong>${esc(name.slice(prefix.length))}`
        : esc(name);
      return `<button type="button" class="directory-option" id="${esc(suggestions.id)}-option-${index}" role="option" aria-selected="false" data-directory-path="${esc(path)}"><span class="directory-option-icon" aria-hidden="true">${icon("folder")}</span><span>${emphasized}</span><span class="directory-option-enter" aria-hidden="true">${icon("arrow-right")}</span></button>`;
    }).join("");
    const empty = !rows
      ? `<div class="directory-empty">${esc(message || "No matching directories")}</div>`
      : "";
    const html = `${rows}${empty}`;
    if (renderedHTML !== html) suggestions.innerHTML = html;
    renderedHTML = html;
    renderedValue = input.value;
    suggestions.removeAttribute("aria-busy");
    suggestions.hidden = false;
    input.setAttribute("aria-expanded", "true");
  };

  const loadSuggestions = async () => {
    const value = input.value;
    if (!value.startsWith("/")) { hideSuggestions(); return; }
    const slash = value.lastIndexOf("/");
    const hasTrailingSlash = value.endsWith("/");
    const parent = hasTrailingSlash ? value : (value.slice(0, slash + 1) || "/");
    const prefix = hasTrailingSlash ? "" : value.slice(slash + 1);
    const version = ++lookupVersion;
    controller?.abort();
    controller = new AbortController();
    if (suggestions.hidden || !suggestions.hasChildNodes()) {
      suggestions.innerHTML = `<div class="directory-empty">Loading directories…</div>`;
    }
    suggestions.setAttribute("aria-busy", "true");
    suggestions.hidden = false;
    input.setAttribute("aria-expanded", "true");
    try {
      const query = new URLSearchParams({ path: parent, prefix });
      const response = await fetch(`/api/directories?${query}`, { signal: controller.signal });
      const payload = response.headers.get("content-type")?.includes("application/json")
        ? await response.json()
        : await response.text();
      if (version !== lookupVersion || !input.isConnected || input.value !== value) return;
      if (!response.ok) throw new Error(typeof payload === "string" ? payload : "Could not read this directory");
      renderSuggestions(payload.directories || [], parent, prefix);
    } catch (error) {
      if (error.name === "AbortError" || version !== lookupVersion || !input.isConnected || input.value !== value) return;
      renderSuggestions([], parent, prefix, error.message || "Could not read this directory");
    }
  };

  const activateSuggestion = (index) => {
    if (!matches.length || renderedValue !== input.value) return;
    selectedIndex = (index + matches.length) % matches.length;
    suggestions.querySelectorAll(".directory-option").forEach((option, optionIndex) => {
      const selected = optionIndex === selectedIndex;
      option.classList.toggle("active", selected);
      option.setAttribute("aria-selected", String(selected));
    });
    const active = suggestions.querySelector(`#${CSS.escape(suggestions.id)}-option-${selectedIndex}`);
    input.setAttribute("aria-activedescendant", active.id);
    active.scrollIntoView({ block: "nearest" });
  };

  input.addEventListener("input", () => {
    window.clearTimeout(lookupTimer);
    controller?.abort();
    lookupVersion += 1;
    resetSelection();
    if (input.value.startsWith("/")) {
      suggestions.setAttribute("aria-busy", "true");
      lookupTimer = window.setTimeout(loadSuggestions, 100);
    } else {
      hideSuggestions();
    }
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" && matches.length) {
      event.preventDefault();
      activateSuggestion(selectedIndex + 1);
    } else if (event.key === "ArrowUp" && matches.length) {
      event.preventDefault();
      activateSuggestion(selectedIndex < 0 ? matches.length - 1 : selectedIndex - 1);
    } else if (event.key === "Enter" && selectedIndex >= 0 && matches[selectedIndex]) {
      event.preventDefault();
      input.value = matches[selectedIndex].path;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    } else if (event.key === "Enter" && input.closest(".home-directory-picker")) {
      event.preventDefault();
      startThread(input.value);
    } else if (event.key === "Escape" && !suggestions.hidden) {
      event.preventDefault();
      event.stopPropagation();
      hideSuggestions();
    }
  });
  suggestions.addEventListener("click", (event) => {
    const option = event.target.closest("[data-directory-path]");
    if (!option || renderedValue !== input.value) return;
    input.value = option.dataset.directoryPath;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
  });
  input.closest(".modal-dialog")?.addEventListener("close", () => {
    hideSuggestions();
  }, { once: true });
  if (input.value.startsWith("/")) input.dispatchEvent(new Event("input", { bubbles: true }));
}

function openNewThreadDialog(firstMessage = "") {
  const cwd = localStorage.getItem("codex.web.cwd") || state.threads[0]?.cwd || "";
  showDialog(`<div class="dialog-heading"><span class="eyebrow">NEW SESSION</span><h2>Choose a working directory</h2></div><form id="new-thread-form"><label class="field-label" for="dialog-cwd">ABSOLUTE PATH</label><div class="directory-input-wrap"><input id="dialog-cwd" class="dialog-input" autocomplete="off" autocapitalize="off" spellcheck="false" aria-autocomplete="list" aria-controls="dialog-directory-suggestions" aria-expanded="false" placeholder="/home/user/project" value="${esc(cwd)}" /><div class="directory-suggestions" id="dialog-directory-suggestions" role="listbox" aria-label="Directories" hidden></div></div><div class="directory-hint">Type / to browse directories. Add / to enter a directory.</div><div class="dialog-error" id="dialog-error"></div><div class="dialog-actions"><button type="button" class="quiet-button" data-close-dialog>Cancel</button><button type="submit" class="approval-primary">Start session</button></div></form>`, (form) => {
    const value = form.querySelector("#dialog-cwd").value;
    startThread(value, firstMessage);
  });
  bindDirectoryAutocomplete($("#dialog-cwd"), $("#dialog-directory-suggestions"));
}

function openThreadActions() {
  if (!state.activeThread) return;
  showDialog(`<div class="dialog-heading"><span class="eyebrow">SESSION ACTIONS</span><h2>${esc(state.activeThread.thread.name || "Untitled session")}</h2></div><div class="action-menu">
    <button data-action="rename"><span>Rename</span><kbd>R</kbd></button>
    <button data-action="fork"><span>Fork to new session</span><kbd>F</kbd></button>
    <button data-action="rewind"><span>Rewind last turn</span></button>
    <button data-action="compact"><span>Compact history</span><kbd>C</kbd></button>
    <button data-action="review"><span>Review uncommitted changes</span><kbd>V</kbd></button>
    ${state.activeThreadArchived
      ? `<button data-action="unarchive"><span>Unarchive session</span><kbd>A</kbd></button>`
      : `<button data-action="archive"><span>Archive session</span><kbd>A</kbd></button>`}
    <button class="danger-action" data-action="delete"><span>Delete session</span><kbd>⌫</kbd></button>
    <button data-action="copy-id"><span>Copy session ID</span></button>
  </div>`);
}

async function runThreadAction(action) {
  const threadId = state.activeThread?.thread?.id;
  if (!threadId) return;
  if (state.historyBusy.has(threadId)) { toast("A history operation is still running", "error"); return; }
  closeDialog();
  try {
    switch (action) {
      case "rename": {
        const name = window.prompt("Session name", state.activeThread.thread.name || "");
        if (name === null) return;
        await api("thread/name/set", { threadId, name: name.trim() });
        if (state.activeThread.thread.id === threadId) state.activeThread.thread.name = name.trim();
        const listed = state.threads.find(thread => thread.id === threadId);
        if (listed) listed.name = name.trim();
        renderThreads();
        renderHeader();
        break;
      }
      case "fork": {
        historyAction("fork");
        break;
      }
      case "rewind": historyAction("rewind", latestRecord(true)); break;
      case "compact":
        await api("thread/compact/start", { threadId });
        toast("Compaction started");
        break;
      case "review":
        await api("review/start", { threadId, target: { type: "uncommittedChanges" }, delivery: "inline" });
        toast("Review started");
        break;
      case "archive":
        await applySessionAction("thread/archive", threadId);
        state.threads = state.threads.filter((item) => item.id !== threadId);
        clearActiveThread();
        renderThreads();
        break;
      case "unarchive":
        await applySessionAction("thread/unarchive", threadId);
        state.activeThreadArchived = false;
        state.threads = state.threads.filter((item) => item.id !== threadId);
        await refreshThreads();
        renderThreads();
        break;
      case "delete":
        if (!window.confirm(`Permanently delete session "${state.activeThread.thread.name || state.activeThread.thread.preview || threadId}" and its local history? Subagent conversations in this session will also be deleted.`)) return;
        await applySessionAction("thread/delete", threadId);
        await forgetBranchLinks(threadId);
        state.threads = state.threads.filter((item) => item.id !== threadId);
        clearActiveThread();
        renderThreads();
        break;
      case "copy-id":
        await navigator.clipboard.writeText(threadId);
        toast("Session ID copied");
        break;
    }
  } catch (error) { toast(error.message, "error"); }
}

async function applySessionAction(method, threadId) {
  return api(method, { threadId });
}

async function deleteProjectSessions(path, name) {
  const projectPath = String(path || "").trim();
  const archived = state.archived;
  const threads = [];
  let cursor;
  do {
    const response = await api("thread/list", {
      modelProviders: [],
      limit: 100,
      sortKey: "updated_at",
      sortDirection: "desc",
      archived,
      cwd: projectPath,
      ...(cursor ? { cursor } : {}),
    });
    threads.push(...(response?.data || []).map((thread) => ({ ...thread, archived })));
    cursor = response?.nextCursor || null;
  } while (cursor);

  const registered = await readRegisteredThreads({ cwd: projectPath, archived }, threads);
  threads.push(...registered.map(thread => ({ ...thread, archived })));
  const ordinary = await ordinaryThreads(threads);
  const unique = [...new Map(ordinary
    .filter((thread) => thread?.id)
    .map((thread) => [thread.id, thread]))
    .values()];
  if (!unique.length) {
    toast(`No ${archived ? "archived " : "active "}sessions found in ${name}`);
    return;
  }
  const rows = orderedSessions(unique).map((thread) => {
    const title = thread.name || thread.preview || "Untitled session";
    const branch = branchFor(thread.id);
    const meta = `${branch ? "Question branch · " : ""}${thread.archived ? "Archived · " : ""}${relativeTime(thread.updatedAt)}`;
    return `<label class="bulk-delete-row"><input type="checkbox" name="thread-id" value="${esc(thread.id)}" checked /><span><strong>${esc(title)}</strong><small>${esc(meta)}</small></span></label>`;
  }).join("");
  const scopeLabel = archived ? "archived" : "active";
  showDialog(`<div class="dialog-heading"><span class="eyebrow">${scopeLabel.toUpperCase()} PROJECT SESSIONS</span><h2>Choose sessions to delete</h2><p class="bulk-delete-path">${esc(projectPath)}</p></div><form id="bulk-delete-form"><label class="bulk-delete-select-all"><input type="checkbox" id="bulk-delete-select-all" checked /><span>Select all <small>(${unique.length})</small></span></label><div class="bulk-delete-list">${rows}</div><div class="bulk-delete-warning">Deleting a session also deletes its child agent threads. Deleted history cannot be restored.</div><div class="dialog-actions"><button type="button" class="quiet-button" data-close-dialog>Cancel</button><button type="submit" class="bulk-delete-submit" id="bulk-delete-submit">Delete ${unique.length} sessions</button></div></form>`, async (form) => {
    const ids = [...form.querySelectorAll('input[name="thread-id"]:checked')].map((input) => input.value);
    if (!ids.length) return;
    if (!window.confirm(`Permanently delete ${ids.length} selected ${scopeLabel} sessions from \"${name}\"?\n\n${projectPath}\n\nThis cannot be undone.`)) return;
    await deleteSelectedProjectThreads(unique.filter((thread) => ids.includes(thread.id)), name);
  });
  const form = $("#bulk-delete-form");
  const selectAll = $("#bulk-delete-select-all");
  const updateCount = () => {
    const checkboxes = [...form.querySelectorAll('input[name="thread-id"]')];
    const selected = checkboxes.filter((input) => input.checked).length;
    selectAll.checked = selected === checkboxes.length;
    selectAll.indeterminate = selected > 0 && selected < checkboxes.length;
    const button = $("#bulk-delete-submit");
    button.disabled = selected === 0;
    button.textContent = `Delete ${selected} ${selected === 1 ? "session" : "sessions"}`;
  };
  selectAll.addEventListener("change", () => {
    form.querySelectorAll('input[name="thread-id"]').forEach((input) => { input.checked = selectAll.checked; });
    updateCount();
  });
  form.querySelectorAll('input[name="thread-id"]').forEach((input) => input.addEventListener("change", updateCount));
  updateCount();
}

async function deleteSelectedProjectThreads(threads, name) {
  closeDialog();
  let deleted = 0;
  const failures = [];
  for (const thread of threads) {
    try {
      await applySessionAction("thread/delete", thread.id);
      await forgetBranchLinks(thread.id);
      deleted += 1;
      const deletedIds = new Set([thread.id]);
      let foundDescendant = true;
      while (foundDescendant) {
        foundDescendant = false;
        for (const item of state.threads) {
          if (item.parentThreadId && deletedIds.has(item.parentThreadId) && !deletedIds.has(item.id)) {
            deletedIds.add(item.id);
            foundDescendant = true;
          }
        }
      }
      state.threads = state.threads.filter((item) => !deletedIds.has(item.id));
      if (state.activeThread?.thread?.id === thread.id) clearActiveThread();
    } catch (error) {
      failures.push({ thread, error });
    }
  }
  renderThreads();
  renderWorkspaceRecents();
  if (failures.length) {
    const names = failures.slice(0, 3).map(({ thread }) => thread.name || thread.preview || thread.id).join(", ");
    toast(`Deleted ${deleted} of ${threads.length} sessions. Failed: ${names}${failures.length > 3 ? ` and ${failures.length - 3} more` : ""}`, "error");
  } else {
    toast(`Deleted ${deleted} selected sessions from ${name}`);
  }
}

function openApprovalPolicyMenu() {
  const session = state.activeThread;
  const threadId = session?.thread?.id;
  const profileId = session?.activePermissionProfile?.id;
  const currentPermissions = session
    ? (profileId ? permissionPresets.find(preset => preset.id === profileId)?.id : permissionPresets.find(preset => preset.sandbox === session.sandbox?.type)?.id) || ""
    : state.newSessionPermissions;
  const currentApproval = session ? session.approvalPolicy : state.approvalPolicy;
  const readOnly = session?.historyReadOnly || (embeddedAgent && session?.thread?.canAcceptDirectInput === false);
  let usePreset = false;
  const approvalOptions = [["untrusted", "Untrusted"], ["on-request", "On request"], ["never", "Never ask"]];
  showDialog(`<div class="dialog-heading"><span class="eyebrow">PERMISSIONS</span><h2>Sandbox and approvals</h2></div>
    <form id="permissions-form"><p class="permissions-note">${readOnly ? "This agent is managed by its parent. Its permissions cannot be changed here." : threadId ? "Applies to this session's subsequent tool executions. New session defaults are unchanged." : "Defaults for new sessions in this browser. Existing sessions are unchanged."}</p>
    <fieldset ${readOnly || !state.connected ? "disabled" : ""}><div class="policy-options">${permissionPresets.map(preset => `<button type="button" data-permission-preset="${esc(preset.id)}" class="policy-option"><span class="policy-radio"></span><span><strong>${preset.label}</strong><small>${preset.detail}</small></span></button>`).join("")}</div>
    <div class="permissions-fields"><label>Sandbox<select id="permission-profile"><option value="">${threadId ? "Keep current permissions" : "Server default"}</option>${permissionPresets.map(preset => `<option value="${esc(preset.id)}">${preset.id === ":workspace" ? "Workspace write" : preset.label}</option>`).join("")}</select></label>
    <label>Approval policy<select id="permission-approval"><option value="">${threadId ? "Keep current policy" : "Server default"}</option>${approvalOptions.map(([value, label]) => `<option value="${value}">${label}</option>`).join("")}</select></label></div>
    <p class="permissions-note">Never ask does not remove sandbox restrictions. Full Access removes them and allows network access.</p></fieldset>
    <div class="dialog-error" id="permission-error" role="status"></div><div class="dialog-actions"><button type="button" class="quiet-button" data-close-dialog>Cancel</button><button type="submit" class="approval-primary" ${readOnly || !state.connected ? "disabled" : ""}>Apply</button></div></form>`, async form => {
    const errorBox = form.querySelector("#permission-error");
    const permissions = form.querySelector("#permission-profile").value;
    const approvalPolicy = form.querySelector("#permission-approval").value;
    const button = form.querySelector('[type="submit"]');
    if (button.disabled) return;
    errorBox.textContent = "";
    button.disabled = true;
    form.querySelector("fieldset").disabled = true;
    button.textContent = "Applying…";
    try {
      if (threadId) {
        const params = {
          ...(permissions && (usePreset || permissions !== currentPermissions) ? { permissions } : {}),
          ...(approvalPolicy && approvalPolicy !== currentApproval ? { approvalPolicy } : {}),
        };
        if (Object.keys(params).length) await updateSessionPermissions(threadId, params);
      } else {
        for (const [key, value] of [["codex.web.permissions", permissions], ["codex.web.approvalPolicy", approvalPolicy]]) {
          if (value) localStorage.setItem(key, value);
          else localStorage.removeItem(key);
        }
        state.newSessionPermissions = permissions;
        state.approvalPolicy = approvalPolicy;
        renderHeader();
      }
      if (form.isConnected) form.closest("dialog").close();
    } catch (error) {
      if (form.isConnected) errorBox.textContent = error.message;
    } finally {
      if (form.isConnected) {
        button.disabled = false;
        form.querySelector("fieldset").disabled = false;
        button.textContent = "Apply";
      }
    }
  });
  const form = $("#permissions-form");
  const profile = form.querySelector("#permission-profile");
  const approval = form.querySelector("#permission-approval");
  profile.value = currentPermissions;
  approval.value = typeof currentApproval === "string" ? currentApproval : "";
  const highlight = () => form.querySelectorAll("[data-permission-preset]").forEach(button => {
    const preset = permissionPresets.find(preset => preset.id === button.dataset.permissionPreset);
    const selected = preset.id === profile.value && preset.approval === approval.value;
    button.classList.toggle("current", selected);
    button.setAttribute("aria-pressed", String(selected));
  });
  form.querySelectorAll("[data-permission-preset]").forEach(button => button.addEventListener("click", () => {
    const preset = permissionPresets.find(preset => preset.id === button.dataset.permissionPreset);
    profile.value = preset.id;
    approval.value = preset.approval;
    usePreset = true;
    highlight();
  }));
  profile.addEventListener("change", () => { usePreset = false; highlight(); });
  approval.addEventListener("change", highlight);
  highlight();
}

const activityToolTypes = new Set([
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "dynamicToolCall",
  "collabAgentToolCall",
  "webSearch",
  "imageGeneration",
  "imageView",
  "sleep",
]);

function activityThreadId(event) {
  const params = event?.params || {};
  return params.threadId || params.thread?.id || params.turn?.threadId || params.thread_id || "";
}

function activityFirstLine(value = "") {
  return String(value).split(/\r?\n/, 1)[0];
}

function activityItemName(item) {
  if (!item) return "Event";
  switch (item.type) {
    case "commandExecution":
      return item.command ? `Command · ${shorten(activityFirstLine(item.command), 56)}` : "Command";
    case "fileChange":
      return `Files · ${item.changes?.length || 0} changed`;
    case "mcpToolCall":
      return `MCP · ${[item.server, item.tool].filter(Boolean).join(" / ") || "tool"}`;
    case "dynamicToolCall":
      return `Tool · ${[item.namespace, item.tool].filter(Boolean).join(" / ") || item.name || "call"}`;
    case "collabAgentToolCall":
      return `Agent · ${item.tool || "coordination"}`;
    case "agentMessage":
      return "Assistant response";
    case "reasoning":
      return "Reasoning";
    case "plan":
      return "Plan";
    case "userMessage":
      return "User message";
    case "contextCompaction":
      return "Context compaction";
    case "webSearch":
      return "Web search";
    case "imageGeneration":
      return "Image generation";
    case "imageView":
      return "Image view";
    case "sleep":
      return "Waiting";
    case "turnStatus":
      return "Turn status";
    default:
      return item.type || "Event";
  }
}

function activityStreamItemName(method) {
  if (method.includes("agentMessage")) return "Assistant response";
  if (method.includes("reasoning")) return "Reasoning";
  if (method.includes("commandExecution")) return "Command output";
  if (method.includes("plan")) return "Plan";
  return "Stream";
}

function activityCategory(event) {
  const params = event.params || {};
  const item = params.item;
  if (event.method === "error" || params.error || item?.error || item?.success === false || item?.status === "failed" || params.turn?.status === "failed") return "errors";
  if (activityToolTypes.has(item?.type) || /tool|commandExecution|fileChange|webSearch|imageGeneration/i.test(event.method)) return "tools";
  if (event.method.startsWith("turn/") || event.method.startsWith("item/") || event.method.startsWith("thread/")) return "turns";
  return "events";
}

function activityTitle(event) {
  const params = event.params || {};
  const item = params.item;
  const method = event.method;
  if (method === "turn/started") return "Turn started";
  if (method === "turn/completed") return `Turn ${params.turn?.status || "completed"}`;
  if (method === "turn/plan/updated") return "Plan updated";
  if (method === "turn/diff/updated") return "Diff updated";
  if (method === "thread/started") return "Session opened";
  if (method === "thread/status/changed") return `Session ${params.status?.type || "status changed"}`;
  if (method === "thread/name/updated") return "Session renamed";
  if (method === "thread/archived") return "Session archived";
  if (method === "thread/unarchived") return "Session restored";
  if (method === "error") return "Error";
  if (method.includes("requestApproval")) return "Approval requested";
  if (method === "serverRequest/resolved") return "Request resolved";
  if (method === "item/started") return `${activityItemName(item)} started`;
  if (method === "item/completed") return `${activityItemName(item)} ${item?.status || "completed"}`;
  if (method.includes("delta")) return `${activityStreamItemName(method)} updated`;
  return method;
}

function activityDetail(event) {
  const params = event.params || {};
  const item = params.item;
  if (params.error) return shorten(activityFirstLine(turnErrorText(params.error)), 180);
  if (params.turn?.error) return shorten(activityFirstLine(turnErrorText(params.turn.error)), 180);
  if (item?.error) return shorten(activityFirstLine(typeof item.error === "string" ? item.error : turnErrorText(item.error)), 180);
  if (item?.command) return shorten(activityFirstLine(item.command), 180);
  if (item?.changes?.length) return shorten(item.changes.map(change => change.path || change.file || "file").slice(0, 4).join(", "), 180);
  if (item?.arguments) {
    try { return shorten(activityFirstLine(JSON.stringify(item.arguments)), 180); } catch {}
  }
  if (params.delta) return shorten(activityFirstLine(params.delta), 180);
  if (params.text) return shorten(activityFirstLine(params.text), 180);
  if (params.status?.type) return params.status.type;
  if (params.turn?.id) return `Turn ${shorten(params.turn.id, 12)}`;
  if (params.thread?.id) return `Session ${shorten(params.thread.id, 12)}`;
  if (item?.id) return item.id;
  return "";
}

function activityPayload(event) {
  let value = "";
  try {
    value = JSON.stringify(event.params ?? null, (_key, item) => typeof item === "string" && item.length > 4000
      ? `${item.slice(0, 4000)}… [${item.length} chars]`
      : item, 2);
  } catch {
    value = String(event.params);
  }
  return value.length > 24_000 ? `${value.slice(0, 24_000)}\n… truncated (${value.length} chars)` : value;
}

function activityEventMarkup(event) {
  const category = activityCategory(event);
  const kind = category === "errors" ? "error" : category === "tools" ? "tool" : category === "turns" ? "turn" : "event";
  const iconName = kind === "error" ? "alert" : kind === "tool" ? "tool" : kind === "turn" ? "message" : "info";
  const title = activityTitle(event);
  const detail = activityDetail(event);
  const time = new Date(event.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const count = event.count > 1 ? `<span class="activity-count" title="${event.count} updates">×${event.count}</span>` : "";
  const open = state.activityExpanded.has(event.id);
  return `<details class="activity-event" data-event-id="${event.id}" ${open ? "open" : ""}>
    <summary>
      <span class="activity-icon" data-kind="${kind}">${icon(iconName)}</span>
      <span class="activity-event-copy"><strong>${esc(title)}</strong><small>${esc(detail || event.method)}</small></span>
      <span class="activity-event-side">${count}<time datetime="${new Date(event.at).toISOString()}" title="${esc(relativeTime(event.at / 1000))}">${time}</time>${icon("chevron-right", "activity-chevron")}</span>
    </summary>
    <div class="activity-event-body">
      <div class="activity-event-meta"><code>${esc(event.method)}</code><span>${esc(activityThreadId(event)?.slice(0, 8) || "host")}</span></div>
      <pre class="activity-payload" data-activity-payload="${event.id}">${open ? esc(activityPayload(event)) : ""}</pre>
      <div class="activity-event-actions"><button type="button" data-activity-copy="${event.id}">${icon("copy")}Copy JSON</button></div>
    </div>
  </details>`;
}

function activityInScope(event) {
  const threadId = state.activeThread?.thread?.id;
  if (state.activityScope !== "session" || !threadId) return true;
  return activityThreadId(event) === threadId;
}

function activityMatches(event) {
  if (state.activityFilter !== "all" && activityCategory(event) !== state.activityFilter) return false;
  const query = state.activityQuery.trim().toLowerCase();
  if (!query) return true;
  return [event.method, activityTitle(event), activityDetail(event), activityThreadId(event)]
    .join(" ")
    .toLowerCase()
    .includes(query);
}

function renderActivityList(root, { resetScroll = false } = {}) {
  const list = root.querySelector("[data-activity-list]");
  if (!list) return;
  const scoped = state.activity.filter(activityInScope);
  const counts = {
    all: scoped.length,
    turns: scoped.filter(event => activityCategory(event) === "turns").length,
    tools: scoped.filter(event => activityCategory(event) === "tools").length,
    errors: scoped.filter(event => activityCategory(event) === "errors").length,
  };
  for (const [key, value] of Object.entries(counts)) {
    const target = root.querySelector(`[data-activity-count="${key}"]`);
    if (target) target.textContent = String(value);
  }
  const threadId = state.activeThread?.thread?.id;
  const sessionButton = root.querySelector('[data-activity-scope="session"]');
  const sessionCount = root.querySelector('[data-activity-scope-count="session"]');
  const allCount = root.querySelector('[data-activity-scope-count="all"]');
  if (sessionCount) sessionCount.textContent = String(threadId ? state.activity.filter(event => activityThreadId(event) === threadId).length : 0);
  if (allCount) allCount.textContent = String(state.activity.length);
  if (sessionButton) sessionButton.disabled = !threadId;
  for (const button of root.querySelectorAll("[data-activity-scope]")) {
    button.setAttribute("aria-pressed", String(button.dataset.activityScope === state.activityScope));
  }
  for (const button of root.querySelectorAll("[data-activity-filter]")) {
    button.setAttribute("aria-pressed", String(button.dataset.activityFilter === state.activityFilter));
  }
  const filtered = scoped.filter(activityMatches);
  const visible = root.querySelector("[data-activity-visible]");
  if (visible) visible.textContent = `${filtered.length} of ${scoped.length} events`;
  for (const detail of list.querySelectorAll("details.activity-event")) {
    const id = Number(detail.dataset.eventId);
    if (detail.open) state.activityExpanded.add(id);
    else state.activityExpanded.delete(id);
  }
  const oldTop = root.scrollTop;
  const oldHeight = root.scrollHeight;
  list.innerHTML = filtered.length
    ? filtered.map(activityEventMarkup).join("")
    : `<div class="empty-inspector activity-empty">${state.activity.length ? "No activity matches these filters." : "No activity yet. Notifications from this session will appear here."}${state.activity.length ? '<button type="button" data-activity-reset>Clear filters</button>' : ""}</div>`;
  if (resetScroll) root.scrollTop = 0;
  else if (oldTop > 8) root.scrollTop = Math.max(0, oldTop + root.scrollHeight - oldHeight);
}

async function copyActivityEvent(event) {
  if (!event) return;
  const text = JSON.stringify({ method: event.method, at: new Date(event.at).toISOString(), count: event.count || 1, params: event.params }, null, 2);
  try {
    if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
    await navigator.clipboard.writeText(text);
    toast("Activity copied");
  } catch {
    toast("Could not copy activity. Select the JSON and copy it manually.", "error");
  }
}

function renderActivityInspector(root) {
  if (!root.querySelector(".activity-inspector")) {
    root.innerHTML = `<div class="activity-inspector">
      <div class="activity-toolbar">
        <div class="activity-toolbar-row">
          <div class="activity-scope" role="group" aria-label="Activity scope">
            <button type="button" data-activity-scope="session">This session <span data-activity-scope-count="session">0</span></button>
            <button type="button" data-activity-scope="all">All sessions <span data-activity-scope-count="all">0</span></button>
          </div>
          <button type="button" class="activity-clear" data-activity-clear title="Clear the local activity log">Clear</button>
        </div>
        <label class="activity-search">${icon("search")}<input type="search" aria-label="Filter activity" placeholder="Filter activity" value="${esc(state.activityQuery)}"></label>
        <div class="activity-filters" role="group" aria-label="Activity category">
          <button type="button" data-activity-filter="all">All <span data-activity-count="all">0</span></button>
          <button type="button" data-activity-filter="turns">Turns <span data-activity-count="turns">0</span></button>
          <button type="button" data-activity-filter="tools">Tools <span data-activity-count="tools">0</span></button>
          <button type="button" data-activity-filter="errors">Errors <span data-activity-count="errors">0</span></button>
        </div>
        <div class="activity-meta"><span data-activity-visible></span><span>Newest first</span></div>
      </div>
      <div class="activity-list" data-activity-list></div>
    </div>`;
    const toolbar = root.querySelector(".activity-toolbar");
    toolbar.addEventListener("click", (event) => {
      const scope = event.target.closest("[data-activity-scope]");
      if (scope) {
        state.activityScope = scope.dataset.activityScope;
        renderActivityList(root, { resetScroll: true });
        return;
      }
      const filter = event.target.closest("[data-activity-filter]");
      if (filter) {
        state.activityFilter = filter.dataset.activityFilter;
        renderActivityList(root, { resetScroll: true });
        return;
      }
      if (event.target.closest("[data-activity-clear]")) {
        state.activity = [];
        state.activityExpanded.clear();
        renderActivityList(root);
      }
    });
    const search = root.querySelector(".activity-search input");
    search.addEventListener("input", () => {
      state.activityQuery = search.value;
      renderActivityList(root, { resetScroll: true });
    });
    const list = root.querySelector("[data-activity-list]");
    list.addEventListener("click", (event) => {
      if (event.target.closest("[data-activity-reset]")) {
        state.activityQuery = "";
        state.activityFilter = "all";
        search.value = "";
        renderActivityList(root, { resetScroll: true });
        return;
      }
      const copy = event.target.closest("[data-activity-copy]");
      if (!copy) return;
      void copyActivityEvent(state.activity.find(entry => entry.id === Number(copy.dataset.activityCopy)));
    });
    list.addEventListener("toggle", (event) => {
      if (!event.target.matches?.("details.activity-event")) return;
      const id = Number(event.target.dataset.eventId);
      if (event.target.open) {
        state.activityExpanded.add(id);
        const payload = event.target.querySelector("[data-activity-payload]");
        if (payload && !payload.textContent) {
          const entry = state.activity.find(item => item.id === id);
          if (entry) payload.textContent = activityPayload(entry);
        }
      } else state.activityExpanded.delete(id);
    }, true);
  }
  renderActivityList(root);
}

function renderInspector() {
  const root = $("#inspector-content");
  if (!root) return;
  const activityTab = $(".inspector-tabs button.active")?.dataset.inspectorTab === "activity";
  const eyebrow = $("#inspector-eyebrow");
  const title = $("#inspector-title");
  if (eyebrow) eyebrow.textContent = activityTab ? "SESSION" : "WORKSPACE";
  if (title) title.textContent = activityTab ? "Activity" : "Changes";
  if (activityTab) {
    renderActivityInspector(root);
    return;
  }
  if (state.diff) {
    root.innerHTML = `<div class="diff-summary"><span class="diff-indicator"></span><span>Latest turn diff</span></div>${CodexDiff.fromPatch(state.diff).map(CodexDiff.link).join("")}`;
    return;
  }
  const changes = state.items.filter(({ item }) => item.type === "fileChange" && item.changes?.length);
  if (changes.length) {
    root.innerHTML = changes.map((entry, index) => `<div class="change-set-label">Change ${index + 1}<span>${esc(({ completed: "Applied", inProgress: "In progress", failed: "Failed", declined: "Declined" })[entry.item.status] || "")}</span></div>${CodexDiff.fromItem(entry).map(CodexDiff.link).join("")}`).join("");
  } else root.innerHTML = `<div class="empty-inspector">No changes in this session yet.</div>`;
}

function openFileDiff(button) {
  const threadId = state.activeThread?.thread?.id;
  const itemId = button.dataset.changeItem;
  const aggregate = button.hasAttribute("data-diff-aggregate");
  const getFiles = () => {
    if (threadId !== state.activeThread?.thread?.id) return [];
    if (aggregate) return CodexDiff.fromPatch(state.diff);
    const entry = state.items.find(entry => entry.item.id === itemId);
    return entry ? CodexDiff.fromItem(entry) : [];
  };
  closeDialog();
  const anchor = transcript.captureAnchor();
  const follow = transcript.follow;
  const dialog = CodexDiff.open(getFiles, Number(button.dataset.changeIndex) || 0, toast);
  dialog?.addEventListener("close", () => {
    if (threadId !== state.activeThread?.thread?.id) return;
    if (button.isConnected) button.focus({ preventScroll: true });
    transcript.restorePosition(follow, anchor);
  }, { once: true });
}

function setCodeMathPreference(key, enabled, persist = true) {
  if (!["mathInInlineCode", "mathInCodeBlocks"].includes(key)) return;
  state[key] = enabled;
  if (persist) {
    try { localStorage.setItem(`codex.web.${key}`, String(enabled)); }
    catch { toast("This display preference could not be saved in this browser.", "error"); }
  }
  CodexTranscript.setMathOptions({ inlineCode: state.mathInInlineCode, codeBlocks: state.mathInCodeBlocks });
  renderConversation();
  syncGlobalSettings();
}

function syncGlobalSettings() {
  if (!$("#global-settings")) return;
  $("#settings-theme").value = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  $("#settings-working").checked = state.expandWorking;
  $("#settings-inline-math").checked = state.mathInInlineCode;
  $("#settings-block-math").checked = state.mathInCodeBlocks;
  $("#settings-math-output").checked = state.mathOutputFormat;
  const graph = $("#graph-default-enabled");
  $("#settings-task-graph").checked = graph.checked;
  $("#settings-task-graph").disabled = graph.disabled;
  const graphStatus = $("#graph-default-status").textContent || (!state.connected ? "Connect to the backend to change this setting." : "");
  if ($("#settings-graph-status").textContent !== graphStatus) $("#settings-graph-status").textContent = graphStatus;
  const account = !state.connected ? "Disconnected" : state.account?.email || (state.account?.type === "apiKey" ? "API key" : state.account ? "Signed in" : state.requiresOpenaiAuth === false ? "Your provider does not require OpenAI sign-in." : "Not signed in");
  if ($("#settings-account-status").textContent !== account) $("#settings-account-status").textContent = account;
}

function openGlobalSettings(category = "appearance") {
  const categories = [["appearance", "Appearance", "sun"], ["conversation", "Conversation", "message"], ["preferences", "Preferences", "settings"], ["task-graph", "Task graph", "network"], ["account", "Account", "info"]];
  showDialog(`<div id="global-settings">
    <header class="settings-heading"><div><h2 id="settings-title">Settings</h2><p>Global Web UI preferences</p></div><button type="button" class="icon-button" data-close-dialog title="Close settings" aria-label="Close settings">${icon("close")}</button></header>
    <div class="settings-layout"><nav class="settings-categories" role="tablist" aria-label="Settings categories">${categories.map(([id, name, symbol]) => `<button type="button" role="tab" id="settings-tab-${id}" data-settings-tab="${id}" aria-controls="settings-panel-${id}" aria-selected="false" tabindex="-1">${icon(symbol)}<span>${name}</span></button>`).join("")}</nav>
    <div class="settings-panels">
      <section role="tabpanel" id="settings-panel-appearance" aria-labelledby="settings-tab-appearance" tabindex="0" hidden><h3>Appearance</h3><p>Display preferences apply to all sessions in this browser.</p><label class="settings-row"><span><strong>Theme</strong><small>Choose a light or dark interface.</small></span><select id="settings-theme" aria-label="Theme"><option value="light">Light</option><option value="dark">Dark</option></select></label></section>
      <section role="tabpanel" id="settings-panel-conversation" aria-labelledby="settings-tab-conversation" tabindex="0" hidden><h3>Conversation</h3><p>Changes apply immediately to existing and new conversations, including subagent panes.</p>
        <label class="settings-row"><span><strong>Expand Working sections</strong><small>Show intermediate text and activity. Individual tools stay folded.</small></span><input id="settings-working" type="checkbox" aria-label="Expand Working sections" /></label>
        <h4>Math rendering</h4><p>By default, only explicit LaTeX delimiters outside code are rendered. Unmarked prose is never interpreted as math.</p>
        <label class="settings-row"><span><strong>Request standard math formatting</strong><small>Add a short formatting preference to new Web sessions, preserving existing developer instructions. Existing sessions are unchanged. Models may not always follow it.</small></span><input id="settings-math-output" type="checkbox" aria-label="Request standard math formatting" /></label>
        <p>For old answers, use Formula preview on a plain-text or math code block. Source is always available; Copy code always copies the original text.</p>
        <h4>Experimental automatic recognition</h4><p>Optional, off by default. Math and code can look identical, so automatic recognition may be incomplete or produce inconsistent formatting. Prefer strict rendering and manual preview.</p>
        <label class="settings-row"><span><strong>LaTeX in inline code</strong><small>Experimental: automatically recognize formula-only backtick spans. Existing saved choices are preserved.</small></span><input id="settings-inline-math" type="checkbox" aria-label="LaTeX in inline code" /></label>
        <label class="settings-row"><span><strong>LaTeX in code blocks</strong><small>Experimental: automatically recognize formula-only plain-text and math blocks. Programming-language blocks stay literal.</small></span><input id="settings-block-math" type="checkbox" aria-label="LaTeX in code blocks" /></label>
      </section>
      <section role="tabpanel" id="settings-panel-task-graph" aria-labelledby="settings-tab-task-graph" tabindex="0" hidden><h3>Task graph</h3><p>This setting is shared with clients using the same backend, not just this browser.</p><label class="settings-row"><span><strong>Enable for new sessions</strong><small>Save to backend configuration. Existing sessions keep their original prompts.</small></span><input id="settings-task-graph" type="checkbox" aria-label="Enable task graph for new sessions" /></label><p id="settings-graph-status" class="settings-error" role="status"></p></section>
      <section role="tabpanel" id="settings-panel-preferences" aria-labelledby="settings-tab-preferences" tabindex="0" hidden><h3>User preferences</h3><p>Saved by the shared backend. Global, project and session preferences are separate. Changes reach the model at its next request.</p><div id="preferences-manager"></div></section>
      <section role="tabpanel" id="settings-panel-account" aria-labelledby="settings-tab-account" tabindex="0" hidden><h3>Account</h3><p>Authentication is shared with CLI and Web clients using the same backend.</p><div class="settings-row"><span><strong>Current account</strong><small id="settings-account-status"></small></span><button type="button" class="quiet-button" id="settings-manage-account">Manage account</button></div></section>
    </div></div><footer class="settings-footer">Display settings are saved in this browser. User preferences and task graph settings are saved by the shared backend.</footer>
  </div>`);
  const root = $("#global-settings");
  const dialog = root.closest("dialog");
  dialog.classList.add("settings-dialog");
  dialog.setAttribute("aria-labelledby", "settings-title");
  const selectCategory = (id, focus = true) => {
    for (const [key] of categories) {
      const tab = root.querySelector(`[data-settings-tab="${key}"]`);
      tab.setAttribute("aria-selected", String(key === id));
      tab.tabIndex = key === id ? 0 : -1;
      root.querySelector(`#settings-panel-${key}`).hidden = key !== id;
      if (key === id && focus) tab.focus();
    }
    if (id === "preferences") mountPreferences(root.querySelector("#preferences-manager"));
  };
  root.addEventListener("click", event => {
    const tab = event.target.closest("[data-settings-tab]");
    if (tab) selectCategory(tab.dataset.settingsTab);
    if (event.target.closest("#settings-manage-account")) openAccountDialog();
  });
  root.querySelector('[role="tablist"]').addEventListener("keydown", event => {
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const index = categories.findIndex(([id]) => id === event.target.closest("[data-settings-tab]")?.dataset.settingsTab);
    const next = event.key === "Home" ? 0 : event.key === "End" ? categories.length - 1 : (index + (["ArrowLeft", "ArrowUp"].includes(event.key) ? -1 : 1) + categories.length) % categories.length;
    selectCategory(categories[next][0]);
  });
  root.addEventListener("change", event => {
    if (event.target.id === "settings-theme") setTheme(event.target.value);
    if (event.target.id === "settings-working") toggleWorkView();
    if (event.target.id === "settings-inline-math") setCodeMathPreference("mathInInlineCode", event.target.checked);
    if (event.target.id === "settings-block-math") setCodeMathPreference("mathInCodeBlocks", event.target.checked);
    if (event.target.id === "settings-math-output") {
      state.mathOutputFormat = event.target.checked;
      try { localStorage.setItem("codex.web.mathOutputFormat", String(state.mathOutputFormat)); }
      catch { toast("This formatting preference could not be saved in this browser.", "error"); }
    }
    if (event.target.id === "settings-task-graph") {
      const toggle = $("#graph-default-enabled");
      if (!toggle.disabled) { toggle.checked = event.target.checked; toggle.dispatchEvent(new Event("change")); }
    }
  });
  dialog.addEventListener("close", () => { if (!$(".modal-dialog")) $("#settings-button")?.focus({ preventScroll: true }); }, { once: true });
  syncGlobalSettings();
  selectCategory(categories.some(([id]) => id === category) ? category : "appearance");
  if (state.connected) graphView.loadDefault();
}

function mountPreferences(container) {
  const escapeHtml = esc;
  if (!container || container.dataset.mounted) return;
  container.dataset.mounted = "true";
  const threadId = state.activeThread?.thread?.id || null;
  const cwd = state.activeThread?.thread?.cwd || state.cwd || null;
  let data;
  const request = async payload => (await api("preferences", { threadId, cwd, request: payload })).result;
  const error = message => {
    const status = container.querySelector("[data-preference-status]");
    if (status) status.textContent = message;
  };
  const refresh = async () => {
    container.innerHTML = '<p role="status">Loading preferences…</p>';
    try {
      data = await request({ op: "list" });
      if (!container.isConnected) return;
      render();
    } catch (failure) {
      if (container.isConnected) container.innerHTML = `<p class="settings-error" role="alert">${escapeHtml(failure.message)}</p><button type="button" class="quiet-button" data-preference-retry>Retry</button>`;
    }
  };
  const render = () => {
    const delivered = data.session?.delivered?.entries || [];
    const selected = data.snapshot?.entries || [];
    const entries = (data.entries || []).filter(entry => entry.state !== "retracted");
    const settings = data.settings || {};
    container.innerHTML = `
      <label class="settings-row"><span><strong>Use saved preferences</strong><small>Shared across Codex2 clients.</small></span><input type="checkbox" data-preference-setting="enabled" ${settings.enabled ? "checked" : ""} ${data.read_only ? "disabled" : ""}></label>
      <label class="settings-row"><span><strong>Extract preferences automatically</strong><small>At compaction and after a long idle period. Uses a separate model request.</small></span><input type="checkbox" data-preference-setting="auto_extract" ${settings.auto_extract ? "checked" : ""} ${data.read_only ? "disabled" : ""}></label>
      <label class="settings-row"><span>Idle interval (minutes)</span><input type="number" min="1" max="10080" data-preference-setting="idle_seconds" value="${Math.round((settings.idle_seconds || 3600) / 60)}" ${data.read_only ? "disabled" : ""}></label>
      <p>${threadId ? `Current session: ${delivered.length} loaded, ${selected.length} selected for the next request.` : "Select a session to inspect what its model has loaded. Global and project preferences can be managed here."}</p>
      ${threadId ? `<details class="preference-entry"><summary>Loaded context snapshot (${delivered.length})</summary>${delivered.length ? delivered.map(entry => `<p>${escapeHtml(entry.text || "Text unavailable")}<small> · ${escapeHtml(entry.id)} · revision ${entry.revision}</small></p>`).join("") : '<p>No preferences have been loaded into this session yet.</p>'}</details><details class="preference-entry"><summary>Selected for the next request (${selected.length})</summary>${selected.map(entry => `<p>${escapeHtml(entry.text)}<small> · ${escapeHtml(entry.category)}</small></p>`).join("") || '<p>No selected preferences.</p>'}${data.snapshot?.omitted ? `<p>${data.snapshot.omitted} entries exceed the context budget.</p>` : ''}</details>` : ''}
      <div class="preference-toolbar"><select data-preference-filter aria-label="Filter preferences"><option value="all">All preferences</option><option value="loaded">Loaded in this session</option><option value="candidate">Candidates</option><option value="global">Global</option><option value="project">Project</option><option value="session">Session</option></select><button type="button" class="quiet-button" data-preference-refresh>Refresh</button><button type="button" class="quiet-button" data-preference-new ${data.read_only ? "disabled" : ""}>Add preference</button>${threadId && !data.read_only ? '<button type="button" class="quiet-button" data-preference-extract>Extract now</button>' : ''}</div>
      <p data-preference-status role="status" class="settings-error"></p>
      ${data.extraction ? `<p>Last extraction: ${escapeHtml(data.extraction.state)}${data.extraction.error ? ` · ${escapeHtml(data.extraction.error)}` : ""}</p>` : ""}
      <div class="preference-list">${entries.map(entry => {
        const actual = delivered.some(saved => saved.id === entry.id && saved.revision === entry.revision);
        const pending = selected.some(saved => saved.id === entry.id && saved.revision === entry.revision);
        const muted = (data.session?.disabled || []).includes(entry.id);
        return `<details class="preference-entry" data-preference-id="${escapeHtml(entry.id)}" data-preference-scope="${escapeHtml(entry.scope)}" data-preference-state="${escapeHtml(entry.state)}" data-preference-loaded="${actual}"><summary><span>${escapeHtml(entry.text)}</span><small>${escapeHtml(entry.category)} · ${escapeHtml(entry.scope)} · ${actual ? "Loaded" : pending ? "Pending next request" : muted ? "Muted in session" : escapeHtml(entry.state)}</small></summary><p>${escapeHtml(entry.condition || "No additional condition")}</p><p>${escapeHtml(entry.id)} · ${escapeHtml(entry.origin)} · revision ${entry.revision}</p><div class="preference-toolbar"><button type="button" class="quiet-button" data-preference-edit ${data.read_only ? "disabled" : ""}>Edit</button><button type="button" class="quiet-button" data-preference-toggle ${data.read_only ? "disabled" : ""}>${entry.state === "active" ? "Disable" : entry.state === "candidate" ? "Accept" : "Enable"}</button>${threadId ? `<button type="button" class="quiet-button" data-preference-mute>${muted ? "Unmute" : "Mute in this session"}</button>` : ""}<button type="button" class="quiet-button" data-preference-delete ${data.read_only ? "disabled" : ""}>Delete</button></div>${entry.evidence?.length ? `<p>Source conversation: ${escapeHtml(entry.source_thread || "")}<br>Evidence: ${entry.evidence.map(escapeHtml).join(", ")}</p>` : ""}</details>`;
      }).join("") || "<p>No saved preferences.</p>"}</div>
      ${threadId ? `<label class="settings-row"><span>Load a category for this session</span><select data-preference-load aria-label="Load preference category"><option value="">Choose…</option>${(data.categories || []).map(category => `<option>${escapeHtml(category)}</option>`).join("")}</select></label>` : ""}
      <div data-preference-editor hidden></div>`;
    for (const row of container.querySelectorAll("[data-preference-id]")) {
      if (data.read_only) row.querySelector("[data-preference-mute]")?.setAttribute("disabled", "");
      const entry = data.entries.find(entry => entry.id === row.dataset.preferenceId);
      if (!entry.evidence?.length) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "quiet-button";
      button.dataset.preferenceSource = "";
      button.textContent = "View source";
      row.append(button);
    }
  };
  const mutate = async payload => {
    error("Saving…");
    try { await request(payload); await refresh(); }
    catch (failure) { error(failure.message); }
  };
  const edit = entry => {
    const editor = container.querySelector("[data-preference-editor]");
    editor.hidden = false;
    editor.innerHTML = `<form data-preference-form><h4>${entry ? "Edit preference" : "Add preference"}</h4><label>Preference<textarea name="text" required maxlength="1200">${escapeHtml(entry?.text || "")}</textarea></label><label>Category<select name="category">${data.categories.map(category => `<option ${entry?.category === category ? "selected" : ""}>${escapeHtml(category)}</option>`).join("")}</select></label><label>Scope<select name="scope">${["session", "project", "global"].filter(scope => scope !== "session" || threadId).map(scope => `<option ${entry?.scope === scope ? "selected" : ""}>${scope}</option>`).join("")}</select></label><label>Applies when<input name="condition" maxlength="300" value="${escapeHtml(entry?.condition || "")}"></label><label><input type="checkbox" name="always" ${entry?.always ? "checked" : ""}> Always load</label><input type="hidden" name="id" value="${escapeHtml(entry?.id || "")}"><div class="preference-toolbar"><button class="quiet-button" type="submit">Save</button><button class="quiet-button" type="button" data-preference-cancel>Cancel</button></div></form>`;
    editor.querySelector("textarea").focus();
  };
  container.addEventListener("click", async event => {
    if (event.target.closest("[data-preference-refresh], [data-preference-retry]")) refresh();
    if (event.target.closest("[data-preference-extract]")) mutate({ op: "extract" });
    if (event.target.closest("[data-preference-new]")) edit(null);
    if (event.target.closest("[data-preference-cancel]")) container.querySelector("[data-preference-editor]").hidden = true;
    const row = event.target.closest("[data-preference-id]");
    if (!row) return;
    const entry = data.entries.find(entry => entry.id === row.dataset.preferenceId);
    const sourceButton = event.target.closest("[data-preference-source]");
    if (sourceButton) {
      sourceButton.disabled = true;
      try {
        const source = await request({ op: "detail", id: entry.id });
        if (!row.isConnected) return;
        const text = document.createElement("pre");
        text.className = "preference-source";
        text.textContent = (source.evidence || []).map(item => `${item.role}: ${item.text}`).join("\n\n") || "Source evidence is unavailable.";
        if (source.omitted_evidence) text.textContent += "\n\nAdditional evidence omitted from this preview.";
        sourceButton.replaceWith(text);
      } catch (failure) { sourceButton.disabled = false; error(failure.message); }
    }
    if (event.target.closest("[data-preference-edit]")) edit(entry);
    if (event.target.closest("[data-preference-toggle]")) mutate({ op: entry.state === "active" ? "disable" : "enable", id: entry.id });
    if (event.target.closest("[data-preference-delete]")) mutate({ op: "delete", id: entry.id });
    if (event.target.closest("[data-preference-mute]")) mutate({ op: "override", id: entry.id, disabled: !(data.session?.disabled || []).includes(entry.id) });
  });
  container.addEventListener("change", event => {
    if (event.target.matches("[data-preference-setting]")) {
      const key = event.target.dataset.preferenceSetting;
      mutate({ op: "settings", settings: { ...data.settings, [key]: key === "idle_seconds" ? Number(event.target.value) * 60 : event.target.checked } });
    }
    if (event.target.matches("[data-preference-load]") && event.target.value) mutate({ op: "load", categories: [event.target.value] });
    if (event.target.matches("[data-preference-filter]")) {
      const filter = event.target.value;
      for (const row of container.querySelectorAll("[data-preference-id]")) row.hidden = !(filter === "all" || filter === "loaded" && row.dataset.preferenceLoaded === "true" || filter === "candidate" && row.dataset.preferenceState === "candidate" || row.dataset.preferenceScope === filter);
    }
  });
  container.addEventListener("submit", event => {
    if (!event.target.matches("[data-preference-form]")) return;
    event.preventDefault();
    const form = new FormData(event.target);
    mutate({ op: "upsert", ...(form.get("id") ? { id: form.get("id"), expected_revision: data.entries.find(entry => entry.id === form.get("id"))?.revision } : {}), text: form.get("text"), category: form.get("category"), scope: form.get("scope"), condition: form.get("condition"), always: form.has("always") });
  });
  refresh();
}

function showDialog(content, onSubmit) {
  closeDialog();
  const dialog = document.createElement("dialog");
  dialog.className = "modal-dialog";
  dialog.innerHTML = `<div class="modal-content">${content}</div>`;
  $("#modal-root").append(dialog);
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) closeDialog();
    const close = event.target.closest("[data-close-dialog]");
    if (close) closeDialog();
    const action = event.target.closest("[data-action]");
    if (action) runThreadAction(action.dataset.action);
  });
  const form = dialog.querySelector("form");
  if (form && onSubmit) form.addEventListener("submit", (event) => { event.preventDefault(); onSubmit(form); });
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  dialog.showModal();
  dialog.querySelector("input")?.focus();
}

function closeDialog() {
  const dialog = $(".modal-dialog");
  if (dialog?.open) dialog.close();
  else dialog?.remove();
}

function renderImageAttachments() {
  const context = $("#composer-context");
  if (!state.pendingImages.length) { context.hidden = true; return; }
  context.hidden = false;
  $("#composer-context-text").textContent = state.pendingImages.map((image) => image.name).join(" · ");
}

function resizeComposer() {
  const input = $("#composer-input");
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 240)}px`;
}

const slashCommands = [
  ["/new", "New session", false, "[directory]"],
  ["/status", "Session configuration and token usage", true],
  ["/preferences", "Manage saved user preferences", false],
  ["/prefs", "Manage saved user preferences", false],
  ["/messages", "User message directory", true],
  ["/agents", "Subagents and their conversations", true],
  ["/graph", "Task graph and saved results", true],
  ["/pwd", "Show working directory", true],
  ["/diff", "Show workspace changes", true],
  ["/copy", "Copy latest response", true],
  ["/fork", "Independent fork", true, "[name]"],
  ["/ask", "Question branch", true, "[question]"],
  ["/btw", "Temporary question · not saved to session history", true, "[question]"],
  ["/side", "Open a side conversation", true, "[question]"],
  ["/rewind", "Rewind last turn", true],
  ["/model", "Choose model", false, "[model]"],
  ["/effort", "Reasoning effort", false, "[effort]"],
  ["/review", "Review changes", true], ["/compact", "Compact history", true],
  ["/rename", "Rename session", true, "[name]"], ["/stop", "Stop turn", true],
  ["/archive", "Archive or restore", true], ["/delete", "Delete session", true],
  ["/permissions", "Sandbox and approvals"], ["/settings", "Global settings"], ["/help", "Commands"],
];
let slashIndex = 0, slashMatches = [], commandBusy = false;

function maybeShowSlashMenu(reset = true) {
  const input = $("#composer-input");
  let menu = $("#slash-menu");
  const value = input.value.trimStart();
  if (!/^\/[^\s/]*$/.test(value)) { menu?.remove(); return; }
  slashMatches = slashCommands.filter(([command]) => command.startsWith(value.toLowerCase()));
  if (reset) slashIndex = 0;
  slashIndex = Math.max(0, Math.min(slashIndex, slashMatches.length - 1));
  if (!menu) {
    menu = document.createElement("div");
    menu.id = "slash-menu";
    menu.className = "slash-menu";
    $("#composer-form").prepend(menu);
  }
  menu.setAttribute("role", "listbox");
  menu.setAttribute("aria-label", "Commands");
  menu.innerHTML = slashMatches.length ? slashMatches.map(([command, description, needsSession, args], index) => `<button type="button" role="option" aria-selected="${index === slashIndex}" data-slash="${command}" ${needsSession && !state.activeThread ? 'aria-disabled="true"' : ""}><code>${command}</code><span>${description}${args ? ` ${args}` : ""}</span></button>`).join("") : `<div class="slash-empty">Unknown command</div>`;
  menu.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
}

async function runSlashCommand(raw) {
  const match = raw.trim().match(/^(\/\S+)(?:\s+([\s\S]*))?$/);
  if (!match) throw new Error("Choose a command");
  const command = match[1].toLowerCase(), argument = match[2]?.trim() || "";
  const definition = slashCommands.find(([name]) => name === command);
  if (!definition) throw new Error(`Unknown command: ${command}. Use /help.`);
  const threadId = state.activeThread?.thread?.id;
  if (definition[2] && !threadId) throw new Error("Select a session first");
  if (argument && !definition[3]) throw new Error(`${command} does not take arguments`);
  switch (command) {
    case "/new": if (argument) await startThread(argument); else openNewThreadDialog(); break;
    case "/status": showSessionStatus(); break;
    case "/preferences": case "/prefs": openGlobalSettings("preferences"); break;
    case "/messages": openUserMessageIndex(); break;
    case "/agents": agentsView.open(); break;
    case "/graph": graphView.open(); break;
    case "/pwd": toast(state.activeThread.cwd || state.activeThread.thread.cwd || "Working directory unavailable"); break;
    case "/diff": {
      const inspector = $("#inspector");
      inspector.hidden = false;
      hydrateLoadedTurnDetails(80);
      renderInspector();
      break;
    }
    case "/copy": {
      const latest = latestRecord();
      if (!latest?.item?.text) throw new Error("No assistant response to copy");
      await navigator.clipboard.writeText(latest.item.text);
      toast("Latest response copied");
      break;
    }
    case "/model":
    case "/effort": {
      const select = $(command === "/model" ? "#model-select" : "#effort-select");
      if (!argument) { select.focus(); select.showPicker?.(); break; }
      const value = argument === "default" ? "" : argument;
      if (![...select.options].some(option => option.value === value)) throw new Error(`Unavailable ${command.slice(1)}: ${argument}`);
      select.value = value;
      select.dispatchEvent(new Event("change"));
      break;
    }
    case "/permissions": openApprovalPolicyMenu(); break;
    case "/settings": openGlobalSettings(); break;
    case "/review": await runThreadAction("review"); break;
    case "/compact": await runThreadAction("compact"); break;
    case "/fork": historyAction("fork", null, argument); break;
    case "/ask": historyAction("ask", latestRecord() || latestRecord(true), argument); break;
    case "/btw": await temporaryQuestion.open(state.activeThread.thread, argument); break;
    case "/side": await openQuestionBranch(state.activeThread.thread, null, argument); break;
    case "/rewind": historyAction("rewind", latestRecord(true)); break;
    case "/rename":
      if (!argument) { await runThreadAction("rename"); break; }
      await api("thread/name/set", { threadId, name: argument });
      if (state.activeThread?.thread?.id === threadId) { state.activeThread.thread.name = argument; renderHeader(); }
      await refreshThreads();
      break;
    case "/stop": $("#stop-turn").click(); break;
    case "/archive": await runThreadAction(state.activeThreadArchived ? "unarchive" : "archive"); break;
    case "/delete": await runThreadAction("delete"); break;
    case "/help":
      showDialog(`<div class="dialog-heading"><h2>Commands</h2></div><div class="command-reference">${slashCommands.map(([name, description, , args]) => `<div><code>${name}${args ? ` ${args}` : ""}</code><span>${description}</span></div>`).join("")}</div><div class="dialog-actions"><button class="quiet-button" data-close-dialog>Close</button></div>`);
      break;
  }
  return true;
}

async function submitCommand(raw) {
  if (commandBusy) return;
  commandBusy = true;
  const input = $("#composer-input"), sourceId = state.activeThread?.thread?.id;
  const ticket = state.threadOpenRequestId;
  input.value = "";
  if (/^\/btw(?:\s|$)/i.test(raw.trim())) saveSessionDraft(sourceId, { text: "", images: state.pendingImages });
  resizeComposer();
  $("#slash-menu")?.remove();
  try { await runSlashCommand(raw); }
  catch (error) {
    toast(error.message, "error");
    if (state.activeThread?.thread?.id === sourceId && state.threadOpenRequestId === ticket && !input.value) { input.value = raw; resizeComposer(); }
  } finally { commandBusy = false; }
}

function policyLabel(policy) {
  return ({ "": "Server default", untrusted: "Untrusted", "on-request": "On request", never: "Never ask" })[policy] || "Server default";
}

function permissionLabel(session) {
  const id = session?.activePermissionProfile?.id;
  const preset = session
    ? permissionPresets.find(preset => id ? preset.id === id : preset.sandbox === session.sandbox?.type)
    : permissionPresets.find(preset => preset.id === state.newSessionPermissions);
  const approval = session ? session.approvalPolicy : state.approvalPolicy;
  if (preset) return `${preset.label}${approval === preset.approval ? "" : ` · ${policyLabel(approval)}`}`;
  if (id) return "Custom permissions";
  return policyLabel(approval);
}

function toolTitle(command = "") {
  const text = String(command).trim().replace(/\s+/g, " ");
  return text.length > 68 ? `${text.slice(0, 65)}…` : text || "Command";
}

function shorten(value = "", limit = 40) {
  const text = String(value);
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function relativeTime(seconds) {
  if (!seconds) return "recent";
  const date = seconds > 10_000_000_000 ? seconds : seconds * 1000;
  const elapsed = Math.max(0, Math.floor((Date.now() - date) / 1000));
  if (elapsed < 60) return "now";
  if (elapsed < 3600) return `${Math.floor(elapsed / 60)}m`;
  if (elapsed < 86400) return `${Math.floor(elapsed / 3600)}h`;
  return `${Math.floor(elapsed / 86400)}d`;
}

document.addEventListener("click", async (event) => {
  const copyCode = event.target.closest("[data-copy-code]");
  if (copyCode instanceof HTMLButtonElement) {
    const pre = copyCode.closest(".chat-code-block")?.querySelector("pre");
    if (!pre) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard access is unavailable in this browser");
      await navigator.clipboard.writeText((pre.querySelector("code") || pre).textContent);
      copyCode.title = "Copied";
      copyCode.setAttribute("aria-label", "Copied");
      clearTimeout(copyCode.copyResetTimer);
      copyCode.copyResetTimer = setTimeout(() => {
        if (!copyCode.isConnected) return;
        copyCode.title = copyCode.dataset.copyLabel;
        copyCode.setAttribute("aria-label", copyCode.dataset.copyLabel);
      }, 1600);
    } catch (error) { toast(error.message || "Could not copy code", "error"); }
    return;
  }
  const copyMessage = event.target.closest("[data-copy-message]");
  if (copyMessage) {
    const id = copyMessage.closest("[data-entry]")?.dataset.entry;
    const entry = state.items.find(row => (row.item.clientId || row.item.id) === id);
    if (entry?.item.type === "userMessage") {
      try {
        if (!navigator.clipboard?.writeText) throw new Error("Clipboard access is unavailable in this browser");
        await navigator.clipboard.writeText(recordText(entry));
      }
      catch (error) { toast(error.message || "Could not copy message", "error"); }
    }
    return;
  }
  const closeQuestion = event.target.closest("[data-close-question-thread-id]");
  if (closeQuestion) { closeQuestionTab(closeQuestion.dataset.closeQuestionThreadId); return; }
  const questionTab = event.target.closest("[data-question-thread-id]");
  if (questionTab) { selectQuestionTab(questionTab.dataset.questionThreadId); return; }
  if (event.target.closest("[data-fork-dismiss]")) { state.forkOperation = null; renderForkOperation(); return; }
  if (event.target.closest("[data-fork-retry]")) { if (state.forkOperation) createIndependentFork(state.forkOperation); return; }
  const history = event.target.closest("[data-history-action]");
  if (history) {
    const id = history.closest("[data-entry]")?.dataset.entry;
    const entry = state.items.find(row => (row.item.clientId || row.item.id) === id);
    if (entry) historyAction(history.dataset.historyAction, entry);
    return;
  }
  if (event.target.closest("#fork-thread")) { historyAction("fork"); return; }
  if (event.target.closest("#show-branches")) { showBranches().catch(error => toast(error.message, "error")); return; }
  const fileDiff = event.target.closest("[data-change-item], [data-diff-aggregate]");
  if (fileDiff) { openFileDiff(fileDiff); return; }
  const hideProject = event.target.closest("[data-hide-project]");
  if (hideProject) {
    if (setProjectHidden(hideProject.dataset.hideProject, true) && !state.threads.some((thread) => !isProjectHidden(thread.cwd))) loadMoreThreads();
    return;
  }
  const restore = event.target.closest("[data-restore-project]");
  if (restore) { await restoreProject(restore.dataset.restoreProject); return; }
  if (event.target.closest("#load-more-threads")) {
    loadMoreThreads();
    return;
  }
  if (event.target.closest("#load-older-turns")) {
    loadOlderTurns();
    return;
  }
  const deleteProject = event.target.closest("[data-delete-project]");
  if (deleteProject) {
    deleteProject.disabled = true;
    try {
      await deleteProjectSessions(deleteProject.dataset.deleteProject, deleteProject.dataset.projectName);
    } catch (error) {
      toast(`Could not load project sessions: ${error.message}`, "error");
    } finally {
      if (deleteProject.isConnected) deleteProject.disabled = false;
    }
    return;
  }
  const projectToggle = event.target.closest("[data-project-toggle]");
  if (projectToggle) {
    toggleProject(projectToggle.dataset.projectToggle);
    return;
  }
  const newSession = event.target.closest("[data-new-session-path]");
  if (newSession) {
    startThread(newSession.dataset.newSessionPath);
    return;
  }
  const thread = event.target.closest("button[data-thread-id]");
  if (thread) selectThread(thread.dataset.threadId);
  const recent = event.target.closest("[data-path]");
  if (recent) startThread(recent.dataset.path);
  const slash = event.target.closest("[data-slash]");
  if (slash) {
    const input = $("#composer-input");
    input.value = `${slash.dataset.slash} `;
    $("#slash-menu")?.remove();
    input.focus();
    resizeComposer();
  }
  const approval = event.target.closest("[data-approval]");
  if (approval) resolveApproval(approval.dataset.approval);
});

$("#composer-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = $("#composer-input");
  const text = input.value;
  if (text.trimStart().startsWith("/") && !text.trimStart().startsWith("//")) {
    await submitCommand(text);
    return;
  }
  $("#slash-menu")?.remove();
  await sendTurn(text.trimStart().startsWith("//") ? text.replace("//", "/") : text);
});

$("#composer-input").addEventListener("input", () => { resizeComposer(); maybeShowSlashMenu(); });
$("#composer-input").addEventListener("keydown", (event) => {
  if (event.isComposing) return;
  if ($("#slash-menu") && slashMatches.length) {
    if (["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      slashIndex = (slashIndex + (event.key === "ArrowDown" ? 1 : -1) + slashMatches.length) % slashMatches.length;
      maybeShowSlashMenu(false);
      return;
    }
    if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
      event.preventDefault();
      const command = slashMatches[slashIndex][0];
      if (event.key === "Tab") { event.target.value = `${command} `; $("#slash-menu")?.remove(); resizeComposer(); }
      else submitCommand(command);
      return;
    }
  }
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault(); $("#composer-form").requestSubmit();
  }
  if (event.key === "Escape") $("#slash-menu")?.remove();
});

$("#new-thread").addEventListener("click", () => openNewThreadDialog());
$("#theme-toggle").addEventListener("click", toggleTheme);
$("#settings-button").addEventListener("click", () => openGlobalSettings());
$("#work-view-toggle").addEventListener("click", toggleWorkView);
$("#message-index-toggle").addEventListener("click", openUserMessageIndex);
document.addEventListener("click", (event) => {
  if (event.target.closest("#start-workspace")) startThread($("#workspace-path")?.value || "");
});
$("#thread-search").addEventListener("input", (event) => {
  state.search = event.target.value;
  state.threadsQueryVersion += 1;
  state.threadsNextCursor = null;
  state.threadsLoadingMore = false;
  window.clearTimeout(state.searchTimer);
  renderThreads();
  state.searchTimer = window.setTimeout(refreshThreads, 260);
});
$("#archive-view-toggle").addEventListener("click", () => {
  state.archived = !state.archived;
  state.threadsQueryVersion += 1;
  state.threads = [];
  state.threadsNextCursor = null;
  state.threadsLoadingMore = false;
  renderThreads();
  refreshThreads();
});
$("#refresh-threads").addEventListener("click", async () => { await loadBranchLinks(); await refreshThreads(); });
window.addEventListener("focus", () => { if (state.rpc) loadBranchLinks(); });
$("#hidden-projects").addEventListener("click", openHiddenProjects);
window.addEventListener("storage", (event) => {
  if (event.key === "codex.web.mathOutputFormat") {
    state.mathOutputFormat = event.newValue !== "false";
    syncGlobalSettings();
    return;
  }
  if (event.key === null) {
    state.mathOutputFormat = true;
    setCodeMathPreference("mathInInlineCode", false, false);
    setCodeMathPreference("mathInCodeBlocks", false, false);
    document.documentElement.dataset.theme = "light";
    syncThemeControl();
    setWorkView(false);
  }
  if (event.key === "codex.web.mathInInlineCode" || event.key === "codex.web.mathInCodeBlocks") {
    setCodeMathPreference(event.key.slice("codex.web.".length), event.newValue === "true", false);
    return;
  }
  if (event.key === "codex.web.theme") {
    document.documentElement.dataset.theme = event.newValue === "dark" ? "dark" : "light";
    syncThemeControl();
    return;
  }
  if (event.key === "codex.web.expandWorking") {
    setWorkView(event.newValue === "true");
    return;
  }
  const hiddenChanged = event.key === HIDDEN_PROJECTS_KEY || event.key === null;
  const collapsedChanged = event.key === COLLAPSED_PROJECTS_KEY || event.key === null;
  if (!hiddenChanged && !collapsedChanged) return;
  if (hiddenChanged) state.hiddenProjects = readHiddenProjects();
  if (collapsedChanged) state.collapsedProjects = readCollapsedProjects();
  renderThreads();
  renderWorkspaceRecents();
  renderHiddenProjects();
});
$("#thread-menu").addEventListener("click", openThreadActions);
$("#approval-policy-button").addEventListener("click", openApprovalPolicyMenu);
$("#approval-layer").addEventListener("cancel", event => event.preventDefault());
$("#approval-layer").addEventListener("keydown", event => { if (event.key === "Escape") event.stopPropagation(); });
document.addEventListener("visibilitychange", renderActivity);
$("#stop-turn").addEventListener("click", stopTurn);
$("#model-select").addEventListener("change", (event) => {
  if (!state.activeThread) {
    state.newSessionModel = event.target.value;
    if (state.newSessionModel) localStorage.setItem("codex.web.newSessionModel", state.newSessionModel);
    else localStorage.removeItem("codex.web.newSessionModel");
    const model = state.models.find((item) => item.id === state.newSessionModel);
    const supported = model?.supportedReasoningEfforts || [];
    if (!supported.some((item) => item.reasoningEffort === state.newSessionEffort)) {
      state.newSessionEffort = "";
      localStorage.removeItem("codex.web.newSessionEffort");
    }
  }
  renderEffortOptions();
  setThreadModel(event.target.value, $("#effort-select").value);
});
$("#effort-select").addEventListener("change", (event) => setThreadModel($("#model-select").value, event.target.value));
$("#attach-image").addEventListener("click", () => $("#image-input").click());
$("#image-input").addEventListener("change", async (event) => {
  const files = [...event.target.files].filter((file) => file.type.startsWith("image/"));
  for (const file of files) {
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    state.pendingImages.push({ name: file.name, dataUrl });
  }
  renderImageAttachments();
  event.target.value = "";
});
$("#clear-context").addEventListener("click", () => { state.pendingImages = []; renderImageAttachments(); });
$("#clear-question-context").addEventListener("click", () => { state.questionContext = null; renderQuestionContext(); });
$("#diff-toggle").addEventListener("click", () => {
  const inspector = $("#inspector");
  inspector.hidden = !inspector.hidden;
  if (!inspector.hidden) hydrateLoadedTurnDetails(80);
  renderInspector();
});
$("#close-inspector").addEventListener("click", () => { $("#inspector").hidden = true; });
document.querySelectorAll("[data-inspector-tab]").forEach((button) => button.addEventListener("click", () => {
  document.querySelectorAll("[data-inspector-tab]").forEach((tab) => tab.classList.toggle("active", tab === button));
  renderInspector();
}));
$("#sidebar-toggle").addEventListener("click", () => {
  document.body.classList.toggle("sidebar-collapsed");
  syncSidebarToggle();
});
$("#sidebar-reopen").addEventListener("click", () => {
  document.body.classList.remove("sidebar-collapsed");
  syncSidebarToggle();
});
$("#account-button").addEventListener("click", openAccountDialog);

document.addEventListener("click", event => {
  const button = event.target.closest("[data-agent-open]");
  if (!button) return;
  if (embeddedAgent) postToParent({ type: "codex:open-agent", threadId: button.dataset.agentOpen });
  else agentsView.openAgent(button.dataset.agentOpen);
});

document.addEventListener("keydown", (event) => {
  const modifier = event.metaKey || event.ctrlKey;
  if (modifier && event.key.toLowerCase() === "n") { event.preventDefault(); openNewThreadDialog(); }
  if (modifier && event.key.toLowerCase() === "k") { event.preventDefault(); $("#thread-search").focus(); }
  if (event.key === "Escape") closeDialog();
});

if (window.matchMedia("(max-width: 760px)").matches) {
  document.body.classList.add("sidebar-collapsed");
}
function syncSidebarToggle() {
  const collapsed = document.body.classList.contains("sidebar-collapsed");
  const button = $("#sidebar-toggle");
  button.querySelector("use")?.setAttribute("href", collapsed ? "#icon-chevron-right" : "#icon-chevron-left");
  const label = collapsed ? "Expand sidebar" : "Collapse sidebar";
  button.title = label;
  button.setAttribute("aria-label", label);
}
syncSidebarToggle();
syncThemeControl();
syncWorkViewControl();
bindDirectoryAutocomplete($("#workspace-path"), $("#workspace-directory-suggestions"));

$("#close-question-pane").addEventListener("click", closeQuestionPane);
const stackedQuestions = matchMedia("(max-width: 1000px)");
let questionRatio = 50;
function resizeQuestionPanes(value) {
  questionRatio = Math.max(30, Math.min(70, value));
  $("#workspace-panes").style.setProperty("--question-ratio", `${questionRatio}fr`);
  $("#workspace-panes").style.setProperty("--question-remainder", `${100 - questionRatio}fr`);
  $("#question-divider").setAttribute("aria-valuenow", String(Math.round(questionRatio)));
  $("#question-divider").setAttribute("aria-orientation", stackedQuestions.matches ? "horizontal" : "vertical");
}
stackedQuestions.addEventListener("change", () => resizeQuestionPanes(50));
resizeQuestionPanes(50);
$("#question-divider").addEventListener("pointerdown", event => {
  if (event.button !== 0) return;
  event.preventDefault();
  event.currentTarget.setPointerCapture(event.pointerId);
  document.body.classList.add("resizing-question");
});
$("#question-divider").addEventListener("pointermove", event => {
  if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
  const bounds = $("#workspace-panes").getBoundingClientRect();
  resizeQuestionPanes(100 * (stackedQuestions.matches ? (event.clientY - bounds.top) / bounds.height : (event.clientX - bounds.left) / bounds.width));
});
$("#question-divider").addEventListener("lostpointercapture", () => document.body.classList.remove("resizing-question"));
$("#question-divider").addEventListener("keydown", event => {
  if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  resizeQuestionPanes(event.key === "Home" ? 30 : event.key === "End" ? 70 : questionRatio + (["ArrowLeft", "ArrowUp"].includes(event.key) ? -5 : 5));
});
$("#question-divider").addEventListener("dblclick", () => resizeQuestionPanes(50));

connect().catch((error) => {
  setConnection("error", "Unavailable");
  toast(error.message, "error");
  if (embeddedThreadId) postToParent({ type: "codex:pane-error", threadId: embeddedThreadId, error: error.message });
  reconnect();
});

window.addEventListener("pagehide", () => {
  saveSessionDraft(state.activeThread?.thread?.id || "__new__", { text: $("#composer-input").value, images: state.pendingImages });
  state.disposing = true;
  clearTimeout(state.reconnectTimer);
  state.socket?.close();
});
