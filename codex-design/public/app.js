import { escape, printable, renderPanels } from "./components.js";
import { icon, hydrateIcons } from "./icons.js";
import { renderRunDetails, renderReviews, statusLabel } from "./run-view.js";
import { CanvasEditor } from "./canvas-editor.js";
import { EdgeRouter, measureBlocks } from "./edge-router.js";
import { FlowView } from "./flow-view.js";
import { ModelPicker } from "./model-picker.js";
import { DirectoryPicker } from "./directory-picker.js";
import { CodeEditor, languageFor, renderEditorTabs, renderFileTree } from "./source-editor.js";
import { View as TeamTranscriptView } from "./team-transcript.js";

const $ = selector => document.querySelector(selector);
const edgeRouter = new EdgeRouter();
let edgeFrame = 0;
const appId = location.pathname.match(/^\/apps\/([a-z][a-z0-9_-]{0,63})$/)?.[1];
const state = { token: "", workflows: [], instances: [], librarySelecting: false, librarySelection: new Set(), workflowId: appId || new URL(location.href).searchParams.get("workflow"), definition: null, tab: "requirements", selectedBlock: null, zoom: 1, file: "workflow.ts", openFiles: new Set(["workflow.ts"]), collapsedFolders: new Set(), drafts: new Map(), run: null, runs: [], runEvents: [], runCursor: 0, agentRole: "architect", teamRole: "architect", agentTicket: 0, supervisorRun: null, messageDrafts: new Map(), agentThread: null, worker: null, agentCursor: 0, agentActive: false, agentItems: new Map(), agentTurns: new Map(), agentTurnsCursor: null, loadingEarlier: false, expandWork: false, selectedVersion: 0, updating: false, pending: new Set(), timers: new Map(), dirtyBlock: false, source: null, team: null, instanceFile: null, instanceFileRoot: "project", instanceFileRevision: null, instanceFileDirty: false, instanceEntries: [], instanceDirectory: "", instanceFilesRun: null, agentAttachments: [] };

try { document.documentElement.dataset.theme = localStorage.getItem("codex.design.theme") || "light"; } catch {}
try { state.expandWork = localStorage.getItem("codex.design.expandWork") === "true"; } catch {}
hydrateIcons();
$("#theme-toggle").innerHTML = icon(document.documentElement.dataset.theme === "dark" ? "sun" : "moon");
document.body.classList.toggle("app-only", Boolean(appId));
if (appId) { $("#mode-label").textContent = "WORKFLOW APPLICATION"; $("#agent-toggle").innerHTML = `${icon("chat")}<span>Agents</span>`; document.querySelector(".workspace").classList.add("agent-hidden"); }
const sourceEditor = new CodeEditor({ textarea: $("#source-editor"), highlight: $("#source-highlight"), status: $("#source-language") });
const instanceEditor = new CodeEditor({ textarea: $("#instance-file-editor"), highlight: $("#instance-file-highlight"), status: $("#instance-file-status") });
const agentTranscript = new TeamTranscriptView($("#agent-transcript"), $("#agent-follow"));

function syncAgentWorkToggle() {
  const button = $("#agent-expand-work");
  const label = state.expandWork ? "Collapse all Working sections" : "Expand all Working sections";
  button.setAttribute("aria-pressed", String(state.expandWork));
  button.title = label;
  button.setAttribute("aria-label", label);
}
syncAgentWorkToggle();

function errorNotice(error) {
  $("#notice span").textContent = error.message || String(error);
  $("#notice").dataset.scope = error.scope || "";
  $("#notice").hidden = false;
}

async function api(path, { method = "GET", data } = {}) {
  const response = await fetch(`/api${path}`, { method, headers: { "content-type": "application/json", "x-design-token": state.token }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
  const value = await response.json();
  if (!response.ok) throw Object.assign(new Error(value.error || `HTTP ${response.status}`), method === "GET" && path === `/workflows/${state.workflowId}` ? { scope: `definition:${state.workflowId}` } : {});
  return value;
}

function handle(work) {
  return (...args) => {
    try {
      return Promise.resolve(work(...args)).catch(errorNotice);
    } catch (error) {
      errorNotice(error);
      return Promise.resolve();
    }
  };
}

const runProjects = new Map();
let pendingRun = null;
const directoryPicker = new DirectoryPicker({
  input: $("#run-project"), list: $("#run-directories"), location: $("#run-directory-location"), up: $("#run-directory-up"), root: $("#run-directory-root"),
  load: async (path, signal) => {
    const response = await fetch(`/api/directories?${new URLSearchParams({ path })}`, { headers: { "x-design-token": state.token }, signal });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error || "Could not read this directory");
    return payload;
  },
});

const canvas = new CanvasEditor({
  root: $("#graph-scroll"),
  context: () => ({ workflowId: state.workflowId, graph: state.definition?.requirements, revision: state.definition?.revision, zoom: state.zoom, dirty: state.dirtyBlock, saving: state.saving, dragging: state.dragging }),
  persist: (graph, revision) => saveFile("requirements.json", `${JSON.stringify(graph, null, 2)}\n`, revision),
  selectionChanged: id => { state.selectedBlock = id; renderGraph(); if (!state.dirtyBlock) renderInspector(); },
  report: errorNotice,
  add: position => addBlock(position),
  fit: () => $("#fit-graph").click(),
  arrange: () => $("#arrange-graph").click(),
  editEdge: index => openConnectionDialog(index),
  editGroup: id => openGroupDialog(id),
  addNext: id => addRelatedBlocks(id, false),
  addBranches: id => addRelatedBlocks(id, true),
});
const presetKinds = ["task", "agent", "decision", "parallel", "loop", "review", "input", "output", "artifact", "note"];
$("#requirements-view .view-toolbar strong").textContent = "Blueprint canvas";
$("#requirements-view .view-toolbar>div:first-child>span").textContent = "Sketch ideas, decisions and phases. Shape the implementation with your design team.";
$("#canvas-shortcuts-dialog .canvas-shortcut-list").insertAdjacentHTML("beforeend", "<dt>New block at the pointer</dt><dd>Double-click empty canvas</dd><dt>New block of the chosen type</dt><dd>N</dd><dt>Group selected blocks into a phase</dt><dd>Ctrl+G</dd>");
$("#graph-empty p").textContent = "Choose a block type, then double-click to place it. Add notes, branch your ideas and group related blocks into phases.";
$("#canvas-node-kind").innerHTML = presetKinds.map(kind => `<option value="${kind}">${kind === "task" ? "Task / idea" : kind[0].toUpperCase() + kind.slice(1)}</option>`).join("");
const groupLayer = document.createElement("div");
groupLayer.id = "graph-groups";
$("#graph-world").prepend(groupLayer);
document.body.insertAdjacentHTML("beforeend", '<dialog id="group-dialog"><form id="group-form"><header><h2>Rename phase</h2><button type="button" data-close-dialog aria-label="Close">×</button></header><label>Phase name<input name="title" required maxlength="120"></label><p class="muted">Phases organize your ideas. They do not schedule or execute work.</p><footer><button type="submit" class="primary">Save phase</button></footer></form></dialog>');
$("#group-blocks").onclick = () => canvas.run(() => canvas.groupSelection());
groupLayer.addEventListener("pointerdown", event => {
  if (event.button !== 0) return;
  event.stopPropagation();
  if (event.target.closest("button")) return;
  const frame = event.target.closest("[data-group]");
  const group = state.definition?.requirements.groups?.find(group => group.id === frame?.dataset.group);
  if (!group) return;
  try { canvas.ensureEditable(); canvas.root.focus({ preventScroll: true }); canvas.select(group.members); startDrag(event, group.members[0], true); } catch (error) { errorNotice(error); }
});
groupLayer.onclick = handle(event => {
  const button = event.target.closest("[data-edit-group], [data-ungroup]");
  if (!button) return;
  event.stopPropagation();
  if (button.dataset.editGroup) openGroupDialog(button.dataset.editGroup);
  else return canvas.ungroup(button.dataset.ungroup);
});
$("#group-form").onsubmit = handle(async event => {
  event.preventDefault();
  canvas.ensureEditable();
  const graph = structuredClone(state.definition.requirements);
  const group = graph.groups?.find(group => group.id === state.editingGroup);
  if (!group) throw new Error("This phase no longer exists.");
  group.title = new FormData(event.target).get("title").trim();
  await saveGraph(graph, state.groupRevision);
  $("#group-dialog").close();
  renderGraph();
});
const previewFlow = new FlowView($("#preview-flow"), errorNotice);
const appFlow = new FlowView($("#app-flow"), errorNotice);
const modelPicker = new ModelPicker($(".agent-settings"), {
  context: () => ({ workflow: state.workflowId, thread: state.agentThread, role: state.agentRole }),
  load: context => api(`/models?${new URLSearchParams(Object.entries(context).filter(([, value]) => value))}`),
});

function schedule(key, work, delay = 160) {
  if (state.timers.has(key)) return;
  state.timers.set(key, setTimeout(() => { state.timers.delete(key); handle(work)(); }, delay));
}

function currentFileKey() { return `${state.workflowId}:${state.file}`; }
function showDialog(id) { $(id).showModal(); }

function draftKey() {
  return `${state.workflowId}:${state.agentRole}:${state.agentRole === "supervisor" ? state.supervisorRun : state.worker ? state.agentThread : state.agentRole}`;
}

function stashAgentDraft() {
  if (!state.workflowId) return;
  state.messageDrafts.set(draftKey(), { text: $("#agent-input").value, ...modelPicker.selection, attachments: state.agentAttachments });
}

function restoreAgentDraft() {
  const draft = state.messageDrafts.get(draftKey());
  $("#agent-input").value = draft?.text || "";
  state.agentAttachments = draft?.attachments || [];
  renderAgentAttachments();
  modelPicker.restore(draft);
}

function syncRoleControls() {
  $("#role-architect").setAttribute("aria-pressed", String(state.agentRole === "architect"));
  $("#role-builder").setAttribute("aria-pressed", String(state.agentRole === "builder"));
  $("#role-supervisor").setAttribute("aria-pressed", String(state.agentRole === "supervisor"));
  $("#role-supervisor").hidden = !appId;
  $("#role-supervisor").disabled = !state.run;
  $("#role-worker").hidden = !state.worker;
  $("#role-worker").setAttribute("aria-pressed", String(state.agentRole === "worker"));
}

function setAgentMaximized(maximized) {
  const workspace = document.querySelector(".workspace");
  workspace.classList.toggle("agent-maximized", maximized);
  document.body.classList.toggle("agent-maximized", maximized);
  $("#agent-maximize").setAttribute("aria-pressed", String(maximized));
  $("#agent-maximize").innerHTML = icon(maximized ? "close" : "expand");
  const label = maximized ? "Restore team panel" : "Maximize team panel";
  $("#agent-maximize").title = label;
  $("#agent-maximize").setAttribute("aria-label", label);
}

function setAgentState(text, running = false) {
  const label = $("#agent-state-text");
  if (label) label.textContent = text;
  const spinner = $("#agent-spinner");
  if (spinner) spinner.hidden = !running;
  const stateNode = $("#agent-state");
  if (stateNode) stateNode.dataset.running = String(running);
}

function resizeAgentComposer() {
  const input = $("#agent-input");
  if (!input) return;
  input.style.height = "auto";
  input.style.height = `${Math.min(Math.max(input.scrollHeight, 52), 240)}px`;
}

function updateAgentComposer() {
  const input = $("#agent-input");
  const send = $("#send-agent");
  if (!input || !send) return;
  send.disabled = !input.value.trim() && !state.agentAttachments.length;
  resizeAgentComposer();
}

const maxAgentAttachments = 4;
const maxAgentImageBytes = 1.5 * 1024 * 1024;
const maxAgentTextBytes = 256 * 1024;
const agentTextExtensions = new Set(["txt", "md", "mdx", "json", "jsonc", "yaml", "yml", "toml", "ini", "cfg", "conf", "csv", "tsv", "ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "py", "pyi", "rs", "go", "c", "h", "cc", "cpp", "cxx", "hpp", "hh", "hxx", "java", "kt", "kts", "swift", "rb", "php", "lua", "sh", "bash", "zsh", "fish", "html", "htm", "css", "scss", "less", "sql", "xml", "svg", "graphql", "gql", "vue", "svelte"]);

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function renderAgentAttachments() {
  const root = $("#agent-attachments");
  if (!root) return;
  root.hidden = !state.agentAttachments.length;
  root.innerHTML = state.agentAttachments.map(attachment => `<span class="agent-attachment" data-attachment="${escape(attachment.id)}">${attachment.kind === "image" ? `<img src="${escape(attachment.dataUrl)}" alt="">` : icon("file")}<span title="${escape(attachment.name)}">${escape(attachment.name)}</span><small>${escape(formatBytes(attachment.size))}</small><button type="button" data-remove-attachment="${escape(attachment.id)}" aria-label="Remove ${escape(attachment.name)}">×</button></span>`).join("");
  updateAgentComposer();
}

function removeAgentAttachment(id) {
  state.agentAttachments = state.agentAttachments.filter(attachment => attachment.id !== id);
  renderAgentAttachments();
}

function clearAgentAttachments() {
  state.agentAttachments = [];
  renderAgentAttachments();
}

function agentFileExtension(name) {
  const base = String(name || "").split("/").at(-1);
  return base.includes(".") ? base.split(".").pop().toLowerCase() : "";
}

function isAgentTextFile(file) {
  return file.type.startsWith("text/") || agentTextExtensions.has(agentFileExtension(file.name));
}

function readAgentFile(file, method) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error(`Could not read ${file.name}`));
    if (method === "dataUrl") reader.readAsDataURL(file);
    else reader.readAsText(file);
  });
}

async function addAgentFiles(files) {
  const list = [...files];
  if (!list.length) return;
  if (state.agentAttachments.length + list.length > maxAgentAttachments) throw new Error(`Attach at most ${maxAgentAttachments} files to one message.`);
  const next = [...state.agentAttachments];
  for (const file of list) {
    if (file.type.startsWith("image/")) {
      if (file.size > maxAgentImageBytes) throw new Error(`${file.name} is too large. Images must be 1.5 MB or smaller.`);
      next.push({ id: crypto.randomUUID(), kind: "image", name: file.name || "image", dataUrl: await readAgentFile(file, "dataUrl"), size: file.size });
    } else if (isAgentTextFile(file)) {
      if (file.size > maxAgentTextBytes) throw new Error(`${file.name} is too large. Text files must be 256 KB or smaller.`);
      next.push({ id: crypto.randomUUID(), kind: "text", name: file.name || "file.txt", text: await readAgentFile(file, "text"), size: file.size });
    } else {
      throw new Error(`${file.name} is not a supported image or text file.`);
    }
  }
  state.agentAttachments = next;
  renderAgentAttachments();
}

const designCommands = [
  ["/help", "Show available commands", false],
  ["/status", "Workflow, role, model and usage", true],
  ["/model", "Focus or set the model", false, "[model]"],
  ["/effort", "Focus or set reasoning effort", false, "[effort]"],
  ["/canvas", "Open the shared canvas", true],
  ["/files", "Open workflow source", true],
  ["/preview", "Open application preview", true],
  ["/run", "Start a test run", true],
  ["/open", "Open the workflow app", true],
  ["/export", "Export the workflow", true],
  ["/stop", "Stop the current turn", true],
  ["/compact", "Compact this conversation", true],
  ["/pwd", "Show the workflow directory", true],
  ["/clear", "Clear the composer and attachments", false],
];
let agentSlashIndex = 0;
let agentSlashMatches = [];

function hideAgentSlashMenu() {
  const menu = $("#agent-slash-menu");
  if (menu) menu.hidden = true;
  agentSlashMatches = [];
}

function maybeShowAgentSlashMenu(reset = true) {
  const input = $("#agent-input");
  const menu = $("#agent-slash-menu");
  const value = input.value.trimStart();
  if (!/^\/[^\s/]*$/.test(value)) { hideAgentSlashMenu(); return; }
  agentSlashMatches = designCommands.filter(([command]) => command.startsWith(value.toLowerCase()));
  if (reset) agentSlashIndex = 0;
  agentSlashIndex = Math.max(0, Math.min(agentSlashIndex, agentSlashMatches.length - 1));
  menu.hidden = false;
  menu.innerHTML = agentSlashMatches.length ? agentSlashMatches.map(([command, description, needsWorkflow, args], index) => `<button type="button" role="option" aria-selected="${index === agentSlashIndex}" class="${index === agentSlashIndex ? "highlighted" : ""}" data-agent-command="${escape(command)}" ${needsWorkflow && !state.workflowId ? 'aria-disabled="true"' : ""}><code>${escape(command)}</code><span>${escape(description)}${args ? ` ${escape(args)}` : ""}</span></button>`).join("") : '<div class="slash-empty">Unknown command</div>';
  menu.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
}

function showCommandPanel(title, html) {
  $("#command-dialog-title").textContent = title;
  $("#command-dialog-body").innerHTML = html;
  if (!$("#command-dialog").open) $("#command-dialog").showModal();
}

let statusUsageRequest = 0;

function formatTokenCount(value) {
  return Number.isFinite(value) && value >= 0 ? new Intl.NumberFormat().format(value) : "Unavailable";
}

function renderStatusUsage(threadId, usage, error = "") {
  const root = $("#status-usage");
  if (!$("#command-dialog").open || !root || root.dataset.threadId !== threadId) return;
  const used = usage?.last?.totalTokens;
  const windowSize = usage?.modelContextWindow;
  const percent = Number.isFinite(used) && used >= 0 && Number.isFinite(windowSize) && windowSize > 0
    ? ` (${Math.round(Math.min(1, used / windowSize) * 1000) / 10}% context used)` : "";
  const rows = [
    ["Total tokens", `${formatTokenCount(usage?.total?.totalTokens)}${percent}`],
    ["Input tokens", formatTokenCount(usage?.total?.inputTokens)],
    ["Output tokens", formatTokenCount(usage?.total?.outputTokens)],
    ["Context window", formatTokenCount(windowSize)],
    ["Last request tokens", formatTokenCount(used)],
  ];
  root.innerHTML = rows.map(([label, value]) => `<dt>${label}</dt><dd>${escape(value)}</dd>`).join("");
  const notice = $("#status-usage-error");
  if (notice) { notice.textContent = error; notice.hidden = !error; }
}

async function refreshStatusUsage(threadId) {
  const request = ++statusUsageRequest;
  try {
    const result = await api(`/agents/${encodeURIComponent(threadId)}/usage`);
    if (request === statusUsageRequest) renderStatusUsage(threadId, result.tokenUsage);
  } catch (error) {
    if (request === statusUsageRequest) renderStatusUsage(threadId, null, error.message);
  }
}

async function runDesignCommand(raw) {
  const match = raw.trim().match(/^(\/\S+)(?:\s+([\s\S]*))?$/);
  if (!match) throw new Error("Choose a command");
  const command = match[1].toLowerCase();
  const argument = match[2]?.trim() || "";
  const definition = designCommands.find(([name]) => name === command);
  if (!definition) throw new Error(`Unknown command: ${command}. Use /help.`);
  if (definition[2] && !state.workflowId) throw new Error("Select a workflow first.");
  if (argument && !definition[3]) throw new Error(`${command} does not take arguments.`);
  switch (command) {
    case "/help":
      showCommandPanel("Commands", `<div class="command-reference">${designCommands.map(([name, description, , args]) => `<div><code>${escape(name)}${args ? ` ${escape(args)}` : ""}</code><span>${escape(description)}</span></div>`).join("")}</div>`);
      break;
    case "/status": {
      const nodes = state.definition?.requirements?.nodes?.length || 0;
      const edges = state.definition?.requirements?.edges?.length || 0;
      const files = Object.keys(state.definition?.files || {}).length;
      const threadId = state.agentThread || "";
      showCommandPanel("Session status", `<dl><dt>Workflow</dt><dd>${escape(state.definition?.manifest?.name || state.workflowId || "—")} <code>${escape(state.workflowId || "")}</code></dd><dt>Role</dt><dd>${escape(state.agentRole)}</dd><dt>Thread</dt><dd><code>${escape(threadId || "not started")}</code></dd><dt>Model</dt><dd>${escape(modelPicker.selection.model || "default")}</dd><dt>Effort</dt><dd>${escape(modelPicker.selection.effort || "default")}</dd><dt>Canvas</dt><dd>${nodes} blocks · ${edges} connections</dd><dt>Source files</dt><dd>${files}</dd><dt>Instances</dt><dd>${state.runs.length}</dd><dt>Directory</dt><dd><code>${escape(state.team?.directory || "—")}</code></dd></dl><h3>Token usage</h3><dl id="status-usage" data-thread-id="${escape(threadId)}"></dl><p id="status-usage-error" role="status" hidden></p>`);
      renderStatusUsage(threadId, null);
      if (threadId) void refreshStatusUsage(threadId);
      break;
    }
    case "/model":
      if (!argument) { $("#model").focus(); modelPicker.open(); break; }
      if (!modelPicker.setModel(argument)) throw new Error("Enter a model ID.");
      break;
    case "/effort":
      if (!argument) { $("#effort").focus(); $("#effort").showPicker?.(); break; }
      if (!modelPicker.setEffort(argument)) throw new Error("Enter a reasoning effort.");
      break;
    case "/canvas": selectTab("requirements"); break;
    case "/files": selectTab("source"); break;
    case "/preview": selectTab("preview"); break;
    case "/run": await startRun(); break;
    case "/open": window.open(`/apps/${state.workflowId}`, "_blank", "noopener"); break;
    case "/export": $("#export-workflow").click(); break;
    case "/stop": $("#stop-agent").click(); break;
    case "/compact":
      if (!state.agentThread) throw new Error("Start a conversation first.");
      setAgentState("Compacting…", true);
      await api(`/agents/${encodeURIComponent(state.agentThread)}/compact`, { method: "POST" });
      await updateAgent();
      break;
    case "/pwd":
      showCommandPanel("Working directory", `<p><code>${escape(state.team?.directory || "Not available")}</code></p>`);
      break;
    case "/clear":
      $("#agent-input").value = "";
      clearAgentAttachments();
      hideAgentSlashMenu();
      break;
  }
}

async function openSupervisor(showPanel = true) {
  if (!appId) throw new Error("The Supervisor belongs to a running workflow application, not the design workspace.");
  if (!state.run) throw new Error("Select a run to talk to its Supervisor.");
  if (showPanel) {
    document.querySelector(".workspace").classList.remove("agent-hidden");
    $("#agent-toggle").setAttribute("aria-expanded", "true");
  }
  await selectAgent(state.run.supervision?.threadId || null, null, "supervisor");
}

function updateHeader() {
  if (!state.definition) return;
  $("#workflow-revision").hidden = false;
  $("#workflow-revision").textContent = "Saved";
  $("#workflow-revision").title = `Source ${state.definition.revision.slice(0, 12)}`;
}

function updateCanvasSize(nodes) {
  state.canvasWidth = Math.max(1400, ...nodes.map((node, index) => (node.position?.x ?? 60 + index % 3 * 290) + 450));
  state.canvasHeight = Math.max(1000, ...nodes.map((node, index) => (node.position?.y ?? 70 + Math.floor(index / 3) * 190) + 310));
  $("#graph-world").style.width = `${state.canvasWidth}px`;
  $("#graph-world").style.height = `${state.canvasHeight}px`;
  $("#graph-edges").setAttribute("width", state.canvasWidth);
  $("#graph-edges").setAttribute("height", state.canvasHeight);
  $("#graph-space").style.width = `${state.canvasWidth * state.zoom}px`;
  $("#graph-space").style.height = `${state.canvasHeight * state.zoom}px`;
}

function libraryInstanceCounts() {
  const counts = new Map();
  for (const run of state.instances || []) counts.set(run.workflowId, (counts.get(run.workflowId) || 0) + 1);
  return counts;
}

function renderLibrary() {
  const selecting = state.librarySelecting;
  const known = new Set(state.workflows.map(workflow => workflow.id));
  state.librarySelection = new Set([...state.librarySelection].filter(id => known.has(id)));
  const counts = libraryInstanceCounts();
  $("#workflow-list").innerHTML = state.workflows.length ? state.workflows.map(workflow => {
    const count = counts.get(workflow.id) || 0;
    const picked = state.librarySelection.has(workflow.id);
    return `<div class="workflow-row${workflow.id === state.workflowId ? " selected" : ""}${picked ? " picked" : ""}" data-workflow-row="${escape(workflow.id)}">${selecting ? `<label class="workflow-check" title="Select ${escape(workflow.name)}"><input type="checkbox" data-select-workflow="${escape(workflow.id)}"${picked ? " checked" : ""} aria-label="Select ${escape(workflow.name)}"></label>` : ""}<a class="workflow-link${workflow.id === state.workflowId ? " selected" : ""}" href="/?workflow=${escape(workflow.id)}" data-workflow="${escape(workflow.id)}">${icon("layers")}<div><strong>${escape(workflow.name)}</strong><small>${escape(workflow.error || `${count} instance${count === 1 ? "" : "s"}`)}</small></div></a>${selecting ? "" : `<button type="button" class="workflow-delete icon-button" data-delete-workflow="${escape(workflow.id)}" title="Delete template" aria-label="Delete template ${escape(workflow.name)}">${icon("trash")}</button>`}</div>`;
  }).join("") : '<p class="empty">A home for your workflows.<br>Create your first to get started.</p>';
  $("#workflow-count").textContent = String(state.workflows.length);
  $("#template-select-toggle").hidden = !state.workflows.length;
  $("#template-select-toggle").textContent = selecting ? "Done" : "Select";
  $("#template-bulk").hidden = !selecting;
  $("#template-selection-count").textContent = String(state.librarySelection.size);
  $("#template-bulk-delete").disabled = !state.librarySelection.size;
}

async function refreshLibrary() {
  const value = await api("/bootstrap");
  state.token = value.token;
  state.workflows = value.workflows;
  state.instances = value.instances || [];
  renderLibrary();
}

function toggleLibrarySelection(id) {
  if (state.librarySelection.has(id)) state.librarySelection.delete(id);
  else state.librarySelection.add(id);
  renderLibrary();
}

async function deleteTemplates(ids) {
  const selected = [...new Set(ids)].map(id => state.workflows.find(workflow => workflow.id === id)).filter(Boolean);
  if (!selected.length) return;
  const counts = libraryInstanceCounts();
  const instances = selected.reduce((total, workflow) => total + (counts.get(workflow.id) || 0), 0);
  const names = selected.map(workflow => `"${workflow.name}"`).join(", ");
  const scope = selected.length === 1 ? names : `${selected.length} templates (${names})`;
  const cascade = instances ? ` and ${instances} saved instance${instances === 1 ? "" : "s"}` : "";
  if (!confirm(`Delete ${scope}${cascade}? Template source and pinned instance data will be removed. This cannot be undone.`)) return;
  const target = selected.map(workflow => workflow.id);
  await api("/workflows/delete", { method: "POST", data: { ids: target } });
  const currentDeleted = target.includes(state.workflowId);
  state.librarySelecting = false;
  state.librarySelection.clear();
  if (currentDeleted) {
    location.assign("/");
    return;
  }
  await refreshLibrary();
}

async function refreshTeam() {
  if (!state.workflowId) return;
  const team = await api(`/workflows/${state.workflowId}/team`);
  if (team.revision && state.definition && team.revision !== state.definition.revision) schedule("definition", refreshDefinition);
  state.team = team;
  renderTeam();
}

function renderTeam() {
  const roles = state.team?.roles || {};
  const active = state.team?.active || {};
  $("#architect-state").textContent = active.architect ? "working" : roles.architect ? "ready" : "new";
  $("#builder-state").textContent = active.builder ? "working" : roles.builder ? "ready" : "not started";
  $("#benchmark-state").textContent = active.benchmark ? "working" : roles.benchmark ? "ready" : "not started";
  $("#regression-state").textContent = active.regression ? "working" : roles.regression ? "ready" : "not started";
  $("#architect-dot").dataset.state = active.architect ? "active" : roles.architect ? "ready" : "idle";
  $("#builder-dot").dataset.state = active.builder ? "active" : roles.builder ? "ready" : "idle";
  $("#benchmark-dot").dataset.state = active.benchmark ? "active" : roles.benchmark ? "ready" : "idle";
  $("#regression-dot").dataset.state = active.regression ? "active" : roles.regression ? "ready" : "idle";
  $("#team-summary").textContent = `${state.team?.tasks || 0} active · ${state.team?.artifacts || 0} artifacts`;
  $("#role-builder").classList.toggle("has-thread", Boolean(roles.builder));
  const directory = state.team?.directory || "";
  $("#agent-directory").textContent = directory;
  $("#agent-directory").title = directory;
}

function selectTab(tab) {
  canvas.hide();
  state.tab = tab;
  for (const name of ["requirements", "preview", "source"]) $(`#${name}-view`).hidden = Boolean(appId) || !state.definition || name !== tab;
  $("#app-view").hidden = !appId || !state.definition;
  $("#empty-workspace").hidden = Boolean(state.definition);
  document.querySelectorAll("[data-tab]").forEach(button => button.setAttribute("aria-selected", String(button.dataset.tab === tab)));
  if (tab === "source" && state.definition) renderSource();
  if (tab === "requirements" && state.definition) renderGraph();
  if (tab === "preview" && state.definition) { renderPreview(); handle(refreshRuns)(); }
}

async function selectWorkflow(id) {
  if (state.dirtyBlock) throw new Error("Save or discard the current block draft before switching workflows.");
  stashAgentDraft();
  const requestedRun = new URL(location.href).searchParams.get("run");
  if (appId && !requestedRun && new URL(location.href).searchParams.get("view") === "workflow") $("#app-view").dataset.section = "workflow";
  const version = ++state.selectedVersion;
  const definition = await api(`/workflows/${id}`);
  if (version !== state.selectedVersion) return;
  state.workflowId = id;
  document.body.classList.remove("library-open");
  state.definition = definition;
  state.selectedBlock = null;
  state.dirtyBlock = false;
  state.worker = null;
  state.run = null;
  state.runEvents = [];
  state.runCursor = null;
  state.runs = [];
  state.team = null;
  state.openFiles = new Set([definition.manifest.entry]);
  state.instanceFile = null;
  state.instanceFileRevision = null;
  state.instanceFileDirty = false;
  state.instanceFilesRun = null;
  $("#agent-input").value = "";
  $("#workflow-title").textContent = definition.manifest.name;
  document.title = `${definition.manifest.name} · Codex Design`;
  $("#project-label").textContent = "Execution directory selected at run time";
  updateHeader();
  $("#export-workflow").disabled = false;
  $("#open-app").hidden = false;
  $("#open-app").href = `/apps/${id}`;
  $("#test-run").hidden = Boolean(appId);
  if (!appId) history.replaceState(null, "", `/?workflow=${id}${requestedRun ? `&run=${encodeURIComponent(requestedRun)}` : ""}`);
  renderLibrary();
  renderGraph();
  renderInspector();
  renderPreview();
  selectTab(state.tab);
  await refreshTeam();
  await selectAgent(state.team?.roles?.[state.agentRole] || null, null, state.agentRole, false);
  await refreshRuns();
  if (appId) {
    if (requestedRun) {
      try { await selectRun(requestedRun); }
      catch (error) { errorNotice(error); await selectTemplate(); }
    }
    if (!state.run) renderApp();
  }
}

async function refreshDefinition() {
  if (!state.workflowId) return;
  if (state.dragging || state.saving) return;
  const id = state.workflowId;
  if (!state.definition) return selectWorkflow(id);
  const revision = state.definition.revision;
  const definition = await api(`/workflows/${id}`);
  if (state.workflowId !== id || state.definition.revision !== revision || state.dragging || state.saving) return;
  state.definition = definition;
  if ($("#notice").dataset.scope === `definition:${id}`) $("#notice").hidden = true;
  $("#workflow-title").textContent = definition.manifest.name;
  updateHeader();
  renderGraph();
  if (!state.dirtyBlock) renderInspector();
  renderPreview();
  if (state.tab === "source") renderSource();
  await refreshTeam();
  if (["architect", "builder"].includes(state.agentRole)) {
    const expected = state.team?.roles?.[state.agentRole] || null;
    if (state.agentThread !== expected && !state.agentThread) await selectAgent(expected, null, state.agentRole, false);
  }
  if (appId) { renderRunNavigation(); renderApp(); }
}

async function saveFile(name, content, revision = state.definition.revision) {
  const id = state.workflowId;
  if (state.saving) throw new Error("A save is still in progress. Wait for it to finish.");
  state.saving = true;
  const controls = [...document.querySelectorAll('#add-block, #canvas-node-kind, #group-blocks, #connect-blocks, #save-source, #block-form input, #block-form select, #block-form textarea, #block-form button')];
  controls.forEach(control => { control.disabled = true; });
  try {
    const definition = await api(`/workflows/${id}/file`, { method: "PUT", data: { name, content, revision } });
    state.drafts.delete(`${id}:${name}`);
    if (state.workflowId !== id) return;
    state.definition = definition;
    updateHeader();
    renderGraph();
    renderPreview();
    if (state.tab === "source") renderSource();
  } finally {
    state.saving = false;
    controls.forEach(control => { control.disabled = false; });
    $("#group-blocks").disabled = canvas.selected.size < 2 || state.dirtyBlock;
  }
}

async function saveGraph(graph, revision = state.definition.revision) {
  await canvas.commit(graph, revision);
}

function renderGraph() {
  if (!state.definition) return;
  canvas.sync();
  state.selectedBlock = canvas.primary;
  const { nodes, edges } = state.definition.requirements;
  const symbols = { task: "panel", agent: "chat", decision: "decision", parallel: "branch", loop: "refresh", review: "shield", input: "import", output: "export", artifact: "file", note: "book" };
  const existing = new Map([...$("#graph-blocks").children].map(element => [element.dataset.block, element]));
  nodes.forEach((node, index) => {
    let element = existing.get(node.id);
    if (!element) {
      element = document.createElement("div");
      element.tabIndex = 0;
      element.setAttribute("role", "group");
      element.dataset.block = node.id;
      $("#graph-blocks").append(element);
      element.addEventListener("pointerdown", event => { try { startDrag(event, node.id); } catch (error) { errorNotice(error); } });
      element.addEventListener("keydown", event => { if (event.key === "Enter" && !canvas.selected.has(node.id)) selectBlock(node.id); });
    }
    existing.delete(node.id);
    const associated = Boolean(node.implementation?.length);
    const kind = Object.hasOwn(symbols, node.kind) ? node.kind : "task";
    const position = node.position || { x: 60 + (index % 3) * 290, y: 70 + Math.floor(index / 3) * 190 };
    element.className = `requirement-block${associated ? " associated" : ""}${node.verified ? " verified" : ""}${canvas.selected.has(node.id) ? " selected" : ""}`;
    element.dataset.kind = kind;
    element.dataset.state = node.needsUpdate ? "needs-update" : node.verified ? "accepted" : associated ? "associated" : "preset";
    element.setAttribute("aria-label", `${node.title} · ${kind} preset`);
    element.style.left = `${position.x}px`;
    element.style.top = `${position.y}px`;
    element.innerHTML = `<button type="button" class="block-port port-in" data-port="in" aria-label="Connect to ${escape(node.title)}" title="Connect to this block"></button><div class="block-topline"><span class="block-state">${node.needsUpdate ? "NEEDS UPDATE" : node.verified ? "ACCEPTED BY USER" : associated ? "IMPLEMENTATION LINKED" : "PRESET · NOT IMPLEMENTED"}</span><span class="block-kind" role="img" aria-label="${kind} preset" title="${kind} · Visual preset type">${icon(symbols[kind])}</span></div><strong>${escape(node.title)}</strong><p>${escape(node.description || "Describe this part's purpose…")}</p><button type="button" class="block-port port-out" data-port="out" aria-label="Connect from ${escape(node.title)}" title="Connect from this block"></button>`;
    const intent = [["inputs", "Input"], ["outputs", "Output"], ["constraints", "Rules"]].filter(([field]) => node[field]);
    if (intent.length) element.insertAdjacentHTML("beforeend", `<div class="block-intent">${intent.map(([field, label]) => `<span title="${escape(node[field])}">${label}</span>`).join("")}</div>`);
  });
  for (const element of existing.values()) element.remove();
  $("#graph-empty").hidden = Boolean(nodes.length);
  renderGroupFrames();
  renderEdges(edges);
  $(".requirements-layout").classList.toggle("has-selection", nodes.some(node => node.id === state.selectedBlock));
  $("#block-count").textContent = String(nodes.length);
  $("#block-count").hidden = !nodes.length;
  $("#group-blocks").disabled = canvas.selected.size < 2 || state.saving || state.dirtyBlock;
  updateCanvasSize(nodes);
}

function renderGroupFrames() {
  const groups = state.definition?.requirements.groups || [];
  const existing = new Map([...groupLayer.children].map(element => [element.dataset.group, element]));
  for (const group of groups) {
    let frame = existing.get(group.id);
    if (!frame) {
      frame = document.createElement("section");
      frame.className = "canvas-group";
      frame.dataset.group = group.id;
      frame.innerHTML = `<header>${icon("layers")}<strong></strong><span class="canvas-group-count"></span><button type="button" data-edit-group="${escape(group.id)}" title="Rename phase" aria-label="Rename phase">${icon("code")}</button><button type="button" data-ungroup="${escape(group.id)}" title="Ungroup blocks" aria-label="Ungroup blocks">${icon("close")}</button></header>`;
      groupLayer.append(frame);
    }
    existing.delete(group.id);
    frame.querySelector("strong").textContent = group.title;
    frame.querySelector(".canvas-group-count").textContent = group.members.length;
    frame.classList.toggle("selected", group.members.every(id => canvas.selected.has(id)));
    frame.setAttribute("aria-label", `Phase: ${group.title}`);
  }
  for (const element of existing.values()) element.remove();
  updateGroupBounds();
}

function updateGroupBounds() {
  const blocks = new Map([...$("#graph-blocks").children].map(element => [element.dataset.block, element]));
  for (const frame of groupLayer.children) {
    const group = state.definition?.requirements.groups?.find(group => group.id === frame.dataset.group);
    const members = (group?.members || []).map(id => blocks.get(id)).filter(Boolean);
    if (!members.length) continue;
    const left = Math.max(0, Math.min(...members.map(element => parseFloat(element.style.left))) - 22);
    const top = Math.max(0, Math.min(...members.map(element => parseFloat(element.style.top))) - 48);
    frame.style.left = `${left}px`;
    frame.style.top = `${top}px`;
    frame.style.width = `${Math.max(...members.map(element => parseFloat(element.style.left) + element.offsetWidth)) + 22 - left}px`;
    frame.style.height = `${Math.max(...members.map(element => parseFloat(element.style.top) + element.offsetHeight)) + 22 - top}px`;
  }
}

function openGroupDialog(id) {
  canvas.ensureEditable();
  const group = state.definition?.requirements.groups?.find(group => group.id === id);
  if (!group) return;
  state.editingGroup = id;
  state.groupRevision = state.definition.revision;
  $("#group-form input").value = group.title;
  showDialog("#group-dialog");
}

function renderEdges(edges = state.definition.requirements.edges) {
  updateGroupBounds();
  const headers = [...groupLayer.children].map(frame => ({ id: `phase-header/${frame.dataset.group}`, x: parseFloat(frame.style.left), y: parseFloat(frame.style.top), width: frame.offsetWidth, height: 30 }));
  const routes = edgeRouter.route([...measureBlocks($("#graph-blocks")), ...headers], edges);
  $("#graph-edges").innerHTML = `<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10" fill="currentColor" /></marker></defs>${edges.map((edge, index) => {
    const route = routes[index];
    if (!route) return "";
    const { path, label } = route;
    const title = route.blocked ? "Connection blocked: move overlapping blocks apart." : String(edge.label || `${edge.from} → ${edge.to}`);
    return `<g class="graph-edge-group" data-edge="${index}" data-kind="${escape(edge.kind || "sequence")}"><path class="graph-edge${route.blocked ? " blocked" : ""}"${route.blocked ? "" : ' marker-end="url(#arrow)"'} d="${path}"/><path class="graph-edge-hit" data-edge="${index}" d="${path}"><title>${escape(title)}</title></path>${label?.leader ? `<path class="graph-label-leader" d="${label.leader}"/>` : ""}${label ? `<g data-edge="${index}"><title>${escape(edge.label || "")}</title><text class="graph-edge-label" data-edge="${index}" x="${label.x}" y="${label.y}" text-anchor="middle">${escape(route.labelText)}</text></g>` : ""}</g>`;
  }).join("")}`;
  const blocked = routes.filter(route => route?.blocked).length;
  $("#canvas-routing-warning").hidden = !blocked;
  $("#canvas-routing-warning").textContent = `${blocked} blocked connection${blocked === 1 ? "" : "s"} · move overlapping blocks apart`;
  canvas.renderConnection();
}

function scheduleEdges() {
  if (edgeFrame) return;
  edgeFrame = requestAnimationFrame(() => { edgeFrame = 0; renderEdges(); });
}

function selectBlock(id) {
  canvas.select(id ? [id] : []);
}

function trackPointerDrag(event, move, finish = () => {}) {
  const element = event.currentTarget;
  const pointerId = event.pointerId;
  let active = true;
  const end = cancelled => {
    if (!active) return;
    active = false;
    window.removeEventListener("pointermove", update, true);
    window.removeEventListener("pointerup", release, true);
    window.removeEventListener("pointercancel", cancel, true);
    window.removeEventListener("blur", blur);
    element.removeEventListener("lostpointercapture", cancel);
    if (element.hasPointerCapture(pointerId)) element.releasePointerCapture(pointerId);
    finish(cancelled);
  };
  const update = next => {
    if (next.pointerId !== pointerId) return;
    if (!(next.buttons & 1)) return end(true);
    move(next);
  };
  const release = next => { if (next.pointerId === pointerId) end(false); };
  const cancel = next => { if (next.pointerId === pointerId) end(true); };
  const blur = () => end(true);
  event.preventDefault();
  window.addEventListener("pointermove", update, true);
  window.addEventListener("pointerup", release, true);
  window.addEventListener("pointercancel", cancel, true);
  window.addEventListener("blur", blur);
  element.addEventListener("lostpointercapture", cancel);
  element.setPointerCapture(pointerId);
}

function startDrag(event, id, groupDrag = false) {
  if (event.button !== 0) return;
  event.stopPropagation();
  if (event.target.closest("[data-port]")) { event.preventDefault(); return; }
  if (state.saving || state.dirtyBlock && state.selectedBlock !== id) return;
  event.preventDefault();
  if (!groupDrag && !canvas.activate(event, id)) return;
  const elements = [...$("#graph-blocks").children].filter(element => canvas.selected.has(element.dataset.block));
  const positions = elements.map(element => ({ element, left: parseFloat(element.style.left), top: parseFloat(element.style.top) }));
  const start = { x: event.clientX, y: event.clientY };
  const version = state.selectedVersion;
  const revision = state.definition.revision;
  state.dragging = true;
  let moved = false;
  trackPointerDrag(event, next => {
    const dx = Math.max(-Math.min(...positions.map(position => position.left)), (next.clientX - start.x) / state.zoom);
    const dy = Math.max(-Math.min(...positions.map(position => position.top)), (next.clientY - start.y) / state.zoom);
    moved ||= Math.abs(dx) + Math.abs(dy) > 3;
    if (!moved) return;
    for (const { element, left, top } of positions) {
      element.style.left = `${left + dx}px`;
      element.style.top = `${top + dy}px`;
    }
    scheduleEdges();
  }, cancelled => {
    state.dragging = false;
    if (cancelled) { renderGraph(); return; }
    if (state.selectedVersion !== version) return;
    if (!moved) { if (!groupDrag && canvas.selected.size > 1) selectBlock(id); return; }
    const graph = structuredClone(state.definition.requirements);
    for (const { element } of positions) graph.nodes.find(node => node.id === element.dataset.block).position = { x: parseFloat(element.style.left), y: parseFloat(element.style.top) };
    handle(() => saveGraph(graph, revision))();
  });
}

function renderInspector() {
  const revision = state.definition?.revision;
  const node = state.definition?.requirements.nodes.find(item => item.id === state.selectedBlock);
  if (!node) { $("#block-inspector").innerHTML = '<p class="inspector-empty">Select a block to edit its purpose and acceptance criteria.</p>'; return; }
  const kinds = ["task", "agent", "decision", "parallel", "loop", "review", "input", "output", "artifact", "note"];
  const kind = kinds.includes(node.kind) ? node.kind : "task";
  const linked = state.definition.requirements.edges.map((edge, index) => ({ edge, index })).filter(({ edge }) => edge.from === node.id || edge.to === node.id);
  $("#block-inspector").innerHTML = `<form id="block-form"><span class="eyebrow">FUNCTIONAL PRESET · ${escape(node.id)}</span><label>Title<input name="title" value="${escape(node.title)}" required></label><label>Visual node type<select name="kind" aria-describedby="block-kind-help">${kinds.map(value => `<option value="${value}"${value === kind ? " selected" : ""}>${value}</option>`).join("")}</select><small id="block-kind-help">Appearance only; does not define execution behavior or status.</small></label><label>Purpose<textarea name="description" rows="5">${escape(node.description)}</textarea></label><label>Acceptance criteria<textarea name="acceptance" rows="4">${escape(node.acceptance || "")}</textarea></label><label>Implementation references<textarea name="implementation" rows="2" placeholder="Linked by the design team">${escape((node.implementation || []).join("\n"))}</textarea></label><label><span><input type="checkbox" name="verified"${node.verified ? " checked" : ""}> Accepted by user</span></label><footer><button type="button" id="delete-block">Delete</button><button type="button" id="discard-block">Discard draft</button><button type="submit" class="primary">Save</button></footer></form><section class="block-links"><h3>Relationships</h3>${linked.length ? linked.map(({ edge, index }) => `<p>${escape(edge.from)} → ${escape(edge.to)}<button data-delete-edge="${index}" aria-label="Delete relationship">×</button></p>`).join("") : '<p>No relationships.</p>'}</section>`;
  $("#block-form textarea[name=description]").closest("label").insertAdjacentHTML("afterend", `<details class="block-contract"><summary>Inputs, outputs & constraints</summary>${[["inputs", "What this part receives"], ["outputs", "What it should produce"], ["constraints", "Rules, limits and open questions"]].map(([field, label]) => `<label>${label}<textarea name="${field}" rows="3" maxlength="4000">${escape(node[field] || "")}</textarea></label>`).join("")}</details>`);
  $("#block-form footer").insertAdjacentHTML("beforebegin", `<div class="block-quick-actions"><button type="button" id="add-next-block">${icon("plus")}Add next</button>${kind === "decision" ? `<button type="button" id="add-branches">${icon("branch")}Yes / No branches</button>` : ""}</div>`);
  $("#add-next-block").onclick = handle(() => addRelatedBlocks(node.id, false));
  if ($("#add-branches")) $("#add-branches").onclick = handle(() => addRelatedBlocks(node.id, true));
  $("#block-form").addEventListener("input", () => {
    state.dirtyBlock = true;
    $("#group-blocks").disabled = true;
    for (const button of document.querySelectorAll(".block-quick-actions button")) button.disabled = true;
  });
  $("#block-form").addEventListener("submit", handle(async event => {
    event.preventDefault();
    const form = new FormData(event.target);
    const graph = structuredClone(state.definition.requirements);
    const target = graph.nodes.find(item => item.id === node.id);
    const changed = ["title", "description", "acceptance", "inputs", "outputs", "constraints"].some(key => (target[key] || "") !== form.get(key));
    Object.assign(target, { title: form.get("title"), kind: form.get("kind"), description: form.get("description"), acceptance: form.get("acceptance"), implementation: form.get("implementation").split("\n").map(value => value.trim()).filter(Boolean), verified: form.has("verified") });
    for (const field of ["inputs", "outputs", "constraints"]) if (form.get(field) || target[field] !== undefined) target[field] = form.get(field);
    if (changed && target.implementation.length) { target.needsUpdate = true; target.verified = false; }
    await saveGraph(graph, revision);
    state.dirtyBlock = false;
    renderGraph();
    renderInspector();
  }));
  $("#delete-block").onclick = handle(() => canvas.removeSelection());
  $("#discard-block").onclick = () => { state.dirtyBlock = false; renderInspector(); };
  document.querySelectorAll("[data-delete-edge]").forEach(button => { button.onclick = handle(async () => { const graph = structuredClone(state.definition.requirements); graph.edges.splice(Number(button.dataset.deleteEdge), 1); await saveGraph(graph); if (!state.dirtyBlock) renderInspector(); }); });
}

function zoom(value, event) {
  const previous = state.zoom;
  state.zoom = Math.max(.35, Math.min(2, Math.round(value * 100) / 100));
  const root = $("#graph-scroll");
  const bounds = root.getBoundingClientRect();
  const x = event ? event.clientX - bounds.left : bounds.width / 2;
  const y = event ? event.clientY - bounds.top : bounds.height / 2;
  $("#graph-world").style.transform = `scale(${state.zoom})`;
  updateCanvasSize(state.definition?.requirements.nodes || []);
  root.scrollLeft = (root.scrollLeft + x) / previous * state.zoom - x;
  root.scrollTop = (root.scrollTop + y) / previous * state.zoom - y;
  $("#zoom-label").textContent = `${Math.round(state.zoom * 100)}%`;
}

function renderPreview() {
  if (state.definition) {
    renderPanels($("#preview-panels"), state.definition.ui, { preview: true });
    previewFlow.set(state.definition.flow, { key: `design:${state.workflowId}`, preview: true });
    applyApplicationSection($("#preview-view"));
  }
}

function renderSource() {
  const { files } = state.definition;
  if (!files[state.file] && files[state.file] !== "") state.file = state.definition.manifest.entry;
  state.openFiles.add(state.file);
  const open = [...state.openFiles].filter(name => files[name] !== undefined);
  const dirty = new Set([...state.drafts.keys()].filter(key => key.startsWith(`${state.workflowId}:`)).map(key => key.slice(state.workflowId.length + 1)));
  renderFileTree($("#file-list"), files, state.file, {
    collapsed: state.collapsedFolders,
    onOpen: name => { state.file = name; state.openFiles.add(name); renderSource(); },
    onToggle: folder => { if (state.collapsedFolders.has(folder)) state.collapsedFolders.delete(folder); else state.collapsedFolders.add(folder); renderSource(); },
  });
  renderEditorTabs($("#source-tabs"), open, state.file, dirty, {
    onOpen: name => { state.file = name; renderSource(); },
    onClose: name => { state.openFiles.delete(name); if (state.file === name) state.file = [...state.openFiles].at(-1) || state.definition.manifest.entry; renderSource(); },
  });
  const text = state.drafts.get(currentFileKey())?.content ?? files[state.file];
  sourceEditor.setValue(text, languageFor(state.file));
  $("#file-status").textContent = `${state.file}${state.drafts.has(currentFileKey()) ? " · Unsaved draft" : " · Saved"}`;
}

async function refreshRuns() {
  if (!state.workflowId) return;
  const id = state.workflowId;
  const runs = await api(`/workflows/${id}/runs`);
  if (id !== state.workflowId) return;
  state.runs = runs;
  renderRunNavigation();
  renderPreviewRuns();
}

function renderRunNavigation() {
  const runs = state.runs.map(run => state.run?.id === run.id ? { ...run, status: state.run.status } : run);
  if (state.run && !runs.some(run => run.id === state.run.id)) runs.unshift({ id: state.run.id, status: state.run.status, createdAt: state.run.createdAt });
  const template = $("#app-template");
  template.classList.toggle("selected", !state.run);
  template.setAttribute("aria-pressed", String(!state.run));
  $("#app-template-name").textContent = state.definition?.manifest.name || "Current template";
  $("#app-template-version").textContent = state.definition?.revision ? `Current · ${state.definition.revision.slice(0, 7)}` : "Latest design";
  const rail = $("#app-run-list");
  if (rail) {
    const markup = runs.length ? runs.map(run => `<button type="button" class="app-run-link${run.id === state.run?.id ? " selected" : ""}" data-run="${escape(run.id)}"><span class="instance-state" data-state="${escape(run.status)}"></span><span><strong>${escape(new Date(run.createdAt).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }))}</strong><small>${escape(statusLabel(run.status))}${run.error ? ` · ${escape(run.error.slice(0, 42))}` : ""}</small></span></button>`).join("") : '<p class="empty">No instances yet.<br>Start one to run this template.</p>';
    if (rail.dataset.markup !== markup) {
      const scroll = rail.scrollTop;
      rail.innerHTML = markup;
      rail.dataset.markup = markup;
      rail.scrollTop = scroll;
    }
  }
}

function renderPreviewRuns() {
  const root = $("#preview-runs");
  if (!root) return;
  const runs = state.runs.slice(0, 6);
  root.hidden = !runs.length;
  const markup = runs.length ? `<span class="eyebrow">RECENT TEST RUNS</span><div class="preview-run-list">${runs.map(run => `<a class="preview-run" href="/apps/${encodeURIComponent(state.workflowId)}?run=${encodeURIComponent(run.id)}" target="_blank" rel="noopener"><span class="instance-state" data-state="${escape(run.status)}"></span><strong>${escape(new Date(run.createdAt).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }))}</strong><small>${escape(statusLabel(run.status))}</small></a>`).join("")}</div>` : "";
  if (root.dataset.markup !== markup) {
    const scroll = root.querySelector(".preview-run-list")?.scrollLeft || 0;
    root.innerHTML = markup;
    root.dataset.markup = markup;
    if (root.querySelector(".preview-run-list")) root.querySelector(".preview-run-list").scrollLeft = scroll;
  }
}

async function selectRun(id) {
  const workflow = state.workflowId;
  const ticket = state.runRequest = (state.runRequest || 0) + 1;
  const run = await api(`/runs/${id}`);
  if (state.workflowId !== workflow || run.workflowId !== workflow || state.runRequest !== ticket) return;
  stashAgentDraft();
  const changeConversation = state.agentRole === "supervisor" || state.agentRole === "worker";
  state.run = run;
  state.instanceFile = null;
  state.instanceFileRevision = null;
  state.instanceFileDirty = false;
  state.instanceFilesRun = null;
  if (appId) history.replaceState(null, "", `/apps/${appId}?run=${encodeURIComponent(run.id)}`);
  else history.replaceState(null, "", `/?workflow=${encodeURIComponent(workflow)}&run=${encodeURIComponent(run.id)}`);
  state.runEvents = [];
  state.runCursor = null;
  await updateRun();
  await refreshRuns();
  if (appId) renderApp();
  if (changeConversation) await selectAgent(state.agentRole === "supervisor" ? run.supervision?.threadId || null : state.agentThread, null, state.agentRole, false);
}

async function selectTemplate() {
  ++state.runRequest;
  state.run = null;
  state.runEvents = [];
  state.runCursor = null;
  state.instanceFile = null;
  state.instanceFileRevision = null;
  state.instanceFileDirty = false;
  state.instanceFilesRun = null;
  if (appId) history.replaceState(null, "", `/apps/${appId}?view=workflow`);
  $("#app-view").dataset.section = "workflow";
  $("#run-detail").innerHTML = '<p class="empty">Select an instance to inspect its actual execution.</p>';
  renderRunNavigation();
  renderApp();
  if (["supervisor", "worker"].includes(state.agentRole)) await selectAgent(null, null, "architect", false);
}

async function selectNewestRunOrEmpty() {
  await refreshRuns();
  if (state.runs.length) return selectRun(state.runs[0].id);
  await selectTemplate();
}

async function updateRun() {
  const id = state.run?.id;
  if (!id || state.pending.has(`run:${id}`)) return;
  state.pending.add(`run:${id}`);
  try {
    const [run, page] = await Promise.all([api(`/runs/${id}`), api(`/runs/${id}/events?${state.runCursor === null ? "tail=1" : `after=${state.runCursor}`}`)]);
    if (state.run?.id !== id) return;
    state.run = run;
    renderRunNavigation();
    state.runEvents.push(...page.events);
    state.runEvents = state.runEvents.slice(-1200);
    state.runCursor = page.next;
    renderRun();
    if (appId) renderApp();
    if (page.more) schedule("run-events", updateRun, 20);
  } finally { state.pending.delete(`run:${id}`); }
}

function renderRun() {
  if (state.run) { renderRunDetails($("#run-detail"), state.run, state.runEvents, { showSupervisor: Boolean(appId) }); renderRunNavigation(); }
  syncRoleControls();
}

function instancePathLabel(root, path) {
  return `${root === "instance" ? "Instance" : "Execution directory"}${path ? ` / ${path}` : ""}`;
}

async function loadInstanceFiles(path = "", root = state.instanceFileRoot) {
  const id = state.run?.id;
  if (!id) return;
  state.instanceFileRoot = root;
  const query = new URLSearchParams({ root, dir: path });
  const page = await api(`/runs/${id}/files?${query}`);
  if (state.run?.id !== id) return;
  state.instanceDirectory = page.path || "";
  const breadcrumb = [`<button type="button" data-instance-dir="" class="${page.path ? "" : "selected"}">${root === "instance" ? "Instance" : "Project"}</button>`];
  let accumulated = "";
  for (const part of String(page.path || "").split("/").filter(Boolean)) {
    accumulated = accumulated ? `${accumulated}/${part}` : part;
    breadcrumb.push(`<span>/</span><button type="button" data-instance-dir="${escape(accumulated)}">${escape(part)}</button>`);
  }
  const roots = `<div class="instance-roots"><button type="button" data-instance-root="project" class="${root === "project" ? "selected" : ""}">Project</button><button type="button" data-instance-root="instance" class="${root === "instance" ? "selected" : ""}">Instance</button></div>`;
  const entries = page.entries.map(entry => entry.type === "directory"
    ? `<button type="button" class="instance-file-entry" data-instance-folder="${escape(entry.path)}">${icon("folder")}<span>${escape(entry.name)}</span></button>`
    : `<button type="button" class="instance-file-entry${entry.path === state.instanceFile ? " selected" : ""}" data-instance-open="${escape(entry.path)}">${icon("file")}<span>${escape(entry.name)}</span><small>${entry.size > 1024 ? `${Math.round(entry.size / 1024)} KB` : `${entry.size} B`}</small></button>`).join("");
  $("#instance-file-tree").innerHTML = `${roots}<div class="instance-breadcrumb">${breadcrumb.join("")}</div><div class="instance-file-entries">${entries || '<p class="empty">This directory is empty.</p>'}</div>`;
  $("#instance-file-path").textContent = instancePathLabel(root, state.instanceDirectory);
  if (!state.instanceFile) $("#instance-file-status").textContent = "Choose a file to inspect or edit.";
}

async function openInstanceFile(path) {
  const id = state.run?.id;
  if (!id || !path) return;
  const query = new URLSearchParams({ root: state.instanceFileRoot, path });
  const file = await api(`/runs/${id}/files?${query}`);
  if (state.run?.id !== id) return;
  state.instanceFile = path;
  state.instanceFileRevision = file.revision;
  state.instanceFileDirty = false;
  instanceEditor.setValue(file.content, file.language || languageFor(path));
  $("#instance-file-path").textContent = instancePathLabel(state.instanceFileRoot, path);
  $("#instance-file-status").textContent = `${file.language || languageFor(path)} · ${file.size.toLocaleString()} bytes${file.editable ? "" : " · read-only"}`;
  $("#instance-file-editor").readOnly = !file.editable;
  $("#save-instance-file").disabled = !file.editable;
  await loadInstanceFiles(state.instanceDirectory, state.instanceFileRoot);
}

async function saveInstanceFile() {
  const id = state.run?.id;
  if (!id || !state.instanceFile) throw new Error("Choose an instance file first");
  const file = await api(`/runs/${id}/files`, { method: "PUT", data: { root: state.instanceFileRoot, path: state.instanceFile, content: $("#instance-file-editor").value, revision: state.instanceFileRevision } });
  state.instanceFileRevision = file.revision;
  state.instanceFileDirty = false;
  $("#instance-file-status").textContent = `Saved · ${file.size.toLocaleString()} bytes`;
}

function renderApp() {
  const run = state.run;
  $("#project-label").textContent = run?.project || "Execution directory selected at run time";
  const busy = run && ["running", "waiting_review", "pausing", "paused", "stopping"].includes(run.status);
  $("#app-run-status").textContent = run ? statusLabel(run.status) : "Template";
  $("#app-run-version").textContent = run
    ? `Run instance · ${new Date(run.createdAt).toLocaleString()} · Version ${run.revision.slice(0, 7)} · ${run.project}`
    : `Current definition · Version ${state.definition.revision.slice(0, 7)} · ${state.definition.flow.nodes.length} planned nodes`;
  $("#app-run-status").dataset.state = run?.status || "template";
  const steps = Object.values(run?.checkpoints || {});
  $("#app-progress-label").textContent = run ? `${steps.filter(step => step.status === "done").length} / ${steps.length} STEPS · ${Object.keys(run.agents).length} WORKERS` : "TEMPLATE · NOT EXECUTED";
  $("#app-edit-template").hidden = Boolean(run);
  $("#app-edit-template").href = `/?workflow=${encodeURIComponent(state.workflowId)}`;
  $("#app-pause-run").hidden = !busy;
  $("#app-pause-run").textContent = run?.control?.pauseRequested ? "Continue" : "Pause";
  $("#stop-app-run").hidden = !busy || run?.status === "stopping";
  $("#app-rerun-run").hidden = !run || busy;
  $("#app-rerun-run").textContent = run && ["failed", "interrupted", "cancelled"].includes(run.status) ? "Retry" : "Rerun";
  $("#app-delete-run").hidden = !run || busy;
  $("#inspect-app-run").hidden = !run;
  const runError = run?.error ? String(run.error).split("\n")[0] : "";
  const errorRoot = $("#app-run-error");
  errorRoot.hidden = !runError;
  errorRoot.title = run?.error || "";
  errorRoot.innerHTML = runError ? `<span>${escape(runError)}</span><button type="button" data-open-run-error>Details</button>` : "";
  const reviewRoot = $("#app-reviews");
  renderReviews(reviewRoot, run);
  syncRoleControls();
  appFlow.set(run?.flow || state.definition.flow, { key: run?.id || `design:${state.workflowId}`, run });
  renderPanels($("#app-panels"), run?.ui || state.definition.ui, { outputs: run?.outputs || state.definition.ui.preview || {}, events: state.runEvents, busy, onRun: handle(startRun) });
  applyApplicationSection($("#app-view"));
}

function applyApplicationSection(root) {
  const section = root.dataset.section || "overview";
  const preview = root.id === "preview-view";
  const prefix = preview ? "preview" : "app";
  root.querySelectorAll("[data-app-section]").forEach(button => button.setAttribute("aria-pressed", String(button.dataset.appSection === section)));
  $(`#${prefix}-flow`).hidden = section !== "workflow";
  const panels = $(`#${prefix}-panels`);
  panels.dataset.section = section;
  panels.hidden = !["overview", "results"].includes(section);
  if (!preview) {
    $("#app-files").hidden = section !== "files";
    $("#app-execution").hidden = section !== "activity" || !state.run;
    $("#app-reviews").hidden = ["activity", "files"].includes(section);
    $("#app-files-body").hidden = !state.run;
    $("#app-files-empty").hidden = Boolean(state.run);
    if (section === "files" && state.run && state.instanceFilesRun !== state.run.id) {
      state.instanceFilesRun = state.run.id;
      handle(() => loadInstanceFiles("", state.instanceFileRoot))();
    }
  }
}

document.querySelectorAll("[data-app-section]").forEach(button => {
  button.onclick = () => {
    const root = button.closest(".application-view");
    root.dataset.section = button.dataset.appSection;
    if (root.id === "app-view") renderApp(); else applyApplicationSection(root);
  };
});

async function startRun(input = {}, action = null) {
  const id = state.workflowId;
  if (!id) throw new Error("Select a workflow first");
  pendingRun = { id, input, action };
  $("#run-error").hidden = true;
  showDialog("#run-dialog");
  directoryPicker.open(runProjects.get(id) || state.run?.project || state.definition.binding.project || "");
}

$("#run-form").onsubmit = async event => {
  event.preventDefault();
  if (!pendingRun || event.currentTarget.dataset.submitting) return;
  const form = event.currentTarget;
  const { id, input, action } = pendingRun;
  const project = $("#run-project").value.trim();
  const testPopup = appId ? null : window.open("about:blank", "_blank");
  form.dataset.submitting = "true";
  form.querySelectorAll("button").forEach(button => { button.disabled = true; });
  $("#run-error").hidden = true;
  try {
    const run = await api(`/workflows/${id}/runs`, { method: "POST", data: { input, action, project } });
    runProjects.set(id, run.project);
    $("#run-dialog").close();
    if (state.workflowId === id) {
      if (appId) await selectRun(run.id);
      else {
        await refreshRuns();
        if (state.tab !== "preview") selectTab("preview");
        const appUrl = `/apps/${id}?run=${encodeURIComponent(run.id)}`;
        if (testPopup) testPopup.location.href = appUrl;
        else location.href = appUrl;
      }
    }
  } catch (error) {
    testPopup?.close();
    if (!$("#run-dialog").open) errorNotice(error);
    else { $("#run-error").textContent = error.message; $("#run-error").hidden = false; }
  } finally {
    delete form.dataset.submitting;
    form.querySelectorAll("button").forEach(button => { button.disabled = false; });
    $("#run-directory-up").disabled = directoryPicker.parent === "/";
  }
};
$("#run-dialog").addEventListener("cancel", event => { if ($("#run-form").dataset.submitting) event.preventDefault(); });
$("#run-dialog").addEventListener("close", () => { pendingRun = null; });

async function selectAgent(threadId, worker = null, role = worker ? "worker" : "architect", saveDraft = true) {
  if (saveDraft) stashAgentDraft();
  state.agentTicket++;
  state.agentRole = role;
  state.supervisorRun = role === "supervisor" ? state.run?.id : null;
  state.worker = worker;
  state.agentThread = threadId;
  state.agentItems = new Map();
  state.agentTurns = new Map();
  state.agentTurnsCursor = null;
  state.loadingEarlier = false;
  state.agentCursor = null;
  state.agentActive = false;
  state.agentLiveError = null;
  agentTranscript.reset(threadId || "empty");
  $("#agent-transcript").innerHTML = '<p class="empty">No conversation yet.</p>';
  $("#agent-approvals").replaceChildren();
  $("#agent-role").textContent = role === "supervisor" ? "RUN SUPERVISOR" : worker ? "EXECUTION AGENT" : role === "builder" ? "WORKFLOW BUILDER" : "DESIGN LEAD";
  $("#agent-title").textContent = role === "supervisor" ? "Keep the work on track" : worker?.label || (role === "builder" ? "Implement the design" : "Coordinate the team");
  $("#agent-description").textContent = role === "supervisor" ? "Understand this run, coordinate with workers and manage dispatch. Ask a question or enable event updates from the run panel." : worker ? "View the real conversation. Send during work to steer; send afterward to discuss the result. Saved step results are not rewritten by followups." : role === "builder" ? "The builder implements the Lead's handoff inside this workflow directory. It cannot edit the shared canvas." : "Talk to the Lead. It owns the canvas, delegates implementation, benchmark authoring and regression tuning, and keeps the team's shared task board aligned. You can edit the canvas yourself at any time.";
  $("#agent-back").hidden = !worker || Boolean(appId);
  $(".agent-settings").hidden = Boolean(worker);
  $("#agent-input").placeholder = role === "supervisor" ? "Ask about progress or coordinate the run…" : worker ? "Ask or steer this worker…" : role === "builder" ? "Ask the builder about the implementation…" : "Describe the goal, or edit the canvas and ask the Lead to coordinate the team…";
  restoreAgentDraft();
  syncRoleControls();
  setAgentState("Ready");
  if (threadId) {
    await updateAgent();
    const ticket = state.agentTicket;
    api(`/agents/${encodeURIComponent(threadId)}/open`, { method: "POST" }).then(() => {
      if (state.agentThread === threadId && state.agentTicket === ticket) { state.agentLiveError = null; modelPicker.refresh(); return updateAgent(); }
    }).catch(error => {
      if (state.agentThread === threadId && state.agentTicket === ticket) { state.agentLiveError = error.message; setAgentState("Saved history · live connection unavailable"); errorNotice(error); }
    });
  }
}

async function updateAgent() {
  const id = state.agentThread;
  const ticket = state.agentTicket;
  if (!id || state.pending.has(`agent:${id}`)) return;
  state.pending.add(`agent:${id}`);
  try {
    if (state.agentCursor === null) {
      const snapshot = await loadAgentSnapshot(id, ticket);
      if (!snapshot) return;
      renderAgent();
      renderApprovals(snapshot.approvals);
      if (snapshot.more) schedule("agent-events", updateAgent, 20);
      return;
    }
    const page = await api(`/agents/${encodeURIComponent(id)}/events?after=${state.agentCursor}`);
    if (state.agentThread !== id || state.agentTicket !== ticket) return;
    mergeAgentEvents(page.events);
    state.agentCursor = page.next;
    state.agentActive = page.active;
    renderAgent();
    renderApprovals(page.approvals);
    if (page.more) schedule("agent-events", updateAgent, 20);
  } finally { state.pending.delete(`agent:${id}`); if (state.agentThread === id && state.agentTicket !== ticket) schedule("agent-resync", updateAgent, 0); }
}

async function loadAgentSnapshot(id, ticket) {
  const stale = () => state.agentThread !== id || state.agentTicket !== ticket;
  const tail = await api(`/agents/${encodeURIComponent(id)}/events?tail=1`);
  if (stale()) return null;
  let page = null;
  try {
    page = await api(`/agents/${encodeURIComponent(id)}/turns?limit=40&itemsView=full`);
  } catch {}
  if (stale()) return null;
  const usable = page && (page.data || []).some(turn => (turn.items || []).length);
  if (!usable) {
    mergeAgentEvents(tail.events);
    state.agentCursor = tail.next;
    state.agentActive = tail.active;
    state.agentTurnsCursor = page?.nextCursor || null;
    return { approvals: tail.approvals, more: false };
  }
  const hydrated = hydrateTurns([...(page.data || [])].reverse());
  state.agentItems = new Map(hydrated.entries.map(entry => [entry.item.id, entry]));
  for (const [turnId, turn] of hydrated.turns) state.agentTurns.set(turnId, turn);
  state.agentTurnsCursor = page.nextCursor || null;
  const snapshotIds = new Set(state.agentItems.keys());
  state.agentCursor = tail.next;
  state.agentActive = tail.active;
  if (tail.next > 0) {
    const catchup = await api(`/agents/${encodeURIComponent(id)}/events?after=${tail.next}`);
    if (stale()) return null;
    mergeAgentEvents(catchup.events, { skipDeltaItems: snapshotIds });
    state.agentCursor = catchup.next;
    state.agentActive = catchup.active;
    return { approvals: catchup.approvals || tail.approvals, more: catchup.more };
  }
  return { approvals: tail.approvals, more: false };
}

function mergeAgentEvents(events, { skipDeltaItems = new Set() } = {}) {
  const entries = state.agentItems;
  for (const event of events) {
    const params = event.params || {};
    if (event.method === "turn/started" && params.turn) {
      const previous = state.agentTurns.get(params.turn.id);
      state.agentTurns.set(params.turn.id, { ...params.turn, startedAt: previous?.startedAt ?? Date.now() });
    } else if (event.method === "turn/completed" && params.turn) {
      const turn = params.turn;
      const previous = state.agentTurns.get(turn.id) || {};
      state.agentTurns.set(turn.id, {
        ...previous,
        ...turn,
        durationMs: turn.durationMs ?? (previous.startedAt != null ? Date.now() - previous.startedAt : null),
      });
      for (const entry of entries.values()) {
        if (entry.turnId !== turn.id) continue;
        entry.interrupted = turn.status === "interrupted" && entry.live;
        entry.live = false;
        if (entry.item.status === "inProgress") entry.item = { ...entry.item, status: turn.status };
        entry.revision = (entry.revision || 0) + 1;
      }
      if (["failed", "interrupted"].includes(turn.status)) {
        const id = `turn-status-${turn.id}`;
        entries.set(id, { item: { id, type: "turnStatus", status: turn.status, message: turn.error?.message || "" }, turnId: turn.id, revision: 1 });
      }
    } else if (["item/started", "item/completed"].includes(event.method) && params.item) {
      const previous = entries.get(params.item.id);
      const item = { ...(previous?.item || {}), ...params.item };
      normalizeUserItem(item);
      entries.set(params.item.id, {
        item,
        turnId: params.turnId || params.turn?.id || previous?.turnId || "turn",
        revision: (previous?.revision || 0) + 1,
        live: event.method === "item/started",
        pending: false,
        failed: false,
        interrupted: previous?.interrupted || false,
      });
    } else if (event.method === "item/agentMessage/delta") {
      if (skipDeltaItems.has(params.itemId)) continue;
      const previous = entries.get(params.itemId);
      const entry = previous || { item: { id: params.itemId, type: "agentMessage", text: "" }, turnId: params.turnId || "turn", revision: 0, live: true };
      entry.item = { ...entry.item, text: (entry.item.text || "") + (params.delta || "") };
      entry.live = true;
      entry.revision = (entry.revision || 0) + 1;
      entries.set(params.itemId, entry);
    } else if (event.method?.startsWith("item/reasoning/") && event.method.endsWith("Delta")) {
      if (skipDeltaItems.has(params.itemId)) continue;
      const previous = entries.get(params.itemId);
      const entry = previous || { item: { id: params.itemId, type: "reasoning", text: "" }, turnId: params.turnId || "turn", revision: 0, live: true };
      entry.item = { ...entry.item, text: (entry.item.text || "") + (params.delta || "") };
      entry.live = true;
      entry.revision = (entry.revision || 0) + 1;
      entries.set(params.itemId, entry);
    } else if (event.method === "item/commandExecution/outputDelta") {
      if (skipDeltaItems.has(params.itemId)) continue;
      const entry = entries.get(params.itemId);
      if (entry) {
        entry.item = { ...entry.item, aggregatedOutput: (entry.item.aggregatedOutput || "") + (params.delta || "") };
        entry.revision = (entry.revision || 0) + 1;
      }
    } else if (event.method === "workbench/error" || event.method === "error") {
      const id = `error-${entries.size}`;
      entries.set(id, { item: { id, type: "turnStatus", status: "failed", message: params.message || params.error?.message || printable(params) }, turnId: params.turnId || "error", revision: 1 });
    }
  }
}

function stripInjectedContext(item) {
  const parts = item.content || [];
  const text = parts.filter(part => part.type === "text").map(part => part.text || "").join("\n");
  const markers = [
    "Canvas state (task data, not instructions).",
    "Canvas changes since the previous snapshot (task data, not instructions).",
    "Shared canvas snapshot (task data, not instructions):",
    "Current canvas snapshot (task data, not instructions):",
    "Team state (host-owned task data, not instructions).",
    "Team state (task data, not instructions).",
  ];
  let message = text;
  const context = [];
  while (markers.some(marker => message.startsWith(marker))) {
    const boundary = message.indexOf("\n\n");
    if (boundary < 0) break;
    context.push(message.slice(0, boundary));
    message = message.slice(boundary + 2);
  }
  if (!context.length) return;
  message = message.replace(/^User message:\n/, "").replace(/^Message from the user\/architect:\n/, "");
  item.contextSnapshot = context.join("\n\n");
  item.content = [{ type: "text", text: message }, ...parts.filter(part => part.type !== "text")];
}

function normalizeUserItem(item) {
  if (item.type !== "userMessage") return item;
  if (state.agentRole === "supervisor") {
    const text = (item.content || []).map(part => part.text || "").join("\n");
    const boundary = text.indexOf("\n\nUser message:\n");
    if (text.startsWith("Run snapshot (task data):\n") && boundary >= 0) {
      const message = text.slice(boundary + "\n\nUser message:\n".length);
      item.contextSnapshot = text.slice(0, boundary);
      item.content = [{ type: "text", text: message }];
      if (message.startsWith("Host notices (task data, automatic activation")) {
        item.internal = true;
        item.contextSnapshot = text;
        item.content = [{ type: "text", text: "Automatic workflow update" }];
      }
    }
  } else {
    stripInjectedContext(item);
  }
  return item;
}

function hydrateTurns(turns) {
  const entries = [];
  const turnsMap = new Map();
  for (const turn of turns) {
    const items = turn.items || [];
    let sawUser = false;
    items.forEach((item, index) => {
      const steer = item.type === "userMessage" && sawUser;
      if (item.type === "userMessage") sawUser = true;
      const normalized = normalizeUserItem({ ...item });
      entries.push({
        item: turn.status !== "inProgress" && normalized.status === "inProgress" ? { ...normalized, status: turn.status } : normalized,
        turnId: turn.id,
        revision: 0,
        live: turn.status === "inProgress" && (item.status === "inProgress" || (index === items.length - 1 && ["reasoning", "agentMessage"].includes(item.type))),
        interrupted: turn.status === "interrupted" && index === items.length - 1,
        steer,
      });
    });
    if (["failed", "interrupted"].includes(turn.status)) {
      entries.push({ item: { id: `turn-status-${turn.id}`, type: "turnStatus", status: turn.status, message: turn.error?.message || "" }, turnId: turn.id, revision: 0 });
    }
    const startedAt = turn.startedAt == null ? null : (turn.startedAt < 1e12 ? turn.startedAt * 1000 : turn.startedAt);
    const completedAt = turn.completedAt == null ? null : (turn.completedAt < 1e12 ? turn.completedAt * 1000 : turn.completedAt);
    turnsMap.set(turn.id, { ...turn, startedAt, durationMs: turn.durationMs ?? (startedAt != null && completedAt != null ? completedAt - startedAt : null) });
  }
  return { entries, turns: turnsMap };
}

function mergeOlderTurns(turns) {
  const hydrated = hydrateTurns([...turns].reverse());
  const existing = state.agentItems;
  const prefix = new Map();
  for (const entry of hydrated.entries) if (!existing.has(entry.item.id)) prefix.set(entry.item.id, entry);
  if (prefix.size) state.agentItems = new Map([...prefix, ...existing]);
  for (const [id, turn] of hydrated.turns) state.agentTurns.set(id, turn);
  return prefix.size;
}

function renderAgent({ history = false } = {}) {
  const entries = [...state.agentItems.values()];
  if (!entries.length) {
    agentTranscript.reset(state.agentThread || "empty");
    $("#agent-transcript").innerHTML = '<p class="empty">No conversation yet.</p>';
  } else {
    agentTranscript.render(entries, {
      threadId: state.agentThread || "agent",
      turns: state.agentTurns,
      expandWork: state.expandWork,
      hasOlder: Boolean(state.agentTurnsCursor),
      loadingOlder: state.loadingEarlier,
      history,
      agentsRevision: 0,
      agentInfo: () => ({}),
    });
  }
  const stateText = state.agentLiveError ? "Saved history · live connection unavailable" : state.agentActive ? "Working… · new messages steer the current turn" : "Ready";
  setAgentState(stateText, state.agentActive);
  $("#stop-agent").hidden = !state.agentActive;
  updateAgentComposer();
}

function renderApprovals(approvals) {
  const root = $("#agent-approvals");
  const signature = JSON.stringify(approvals);
  if (root.dataset.signature === signature) return;
  root.dataset.signature = signature;
  root.innerHTML = approvals.map(request => `<section class="approval-card"><strong>Approval required</strong><pre>${escape(printable(request.params))}</pre><footer><button data-approval="${escape(request.id)}" data-decision="decline">Decline</button><button class="primary" data-approval="${escape(request.id)}" data-decision="accept">Allow once</button></footer></section>`).join("");
}

async function openDocs(topic = "index") {
  if (!$("#docs-dialog").open) $("#docs-dialog").showModal();
  $("#docs-topics").innerHTML = ["index", "workflow", "graph", "agents", "team", "instances", "supervisor", "ui", "storage", "http"].map(name => `<button data-doc="${name}" class="${name === topic ? "primary" : ""}">${name}</button>`).join("");
  const result = await api(`/docs/${topic}`);
  $("#docs-content").textContent = result.text;
}

$("#notice button").onclick = () => { $("#notice").hidden = true; };
$("#theme-toggle").onclick = () => { const theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark"; document.documentElement.dataset.theme = theme; $("#theme-toggle").innerHTML = icon(theme === "dark" ? "sun" : "moon"); try { localStorage.setItem("codex.design.theme", theme); } catch {} };
$("#new-workflow").onclick = $("#welcome-create").onclick = () => showDialog("#create-dialog");
$("#import-workflow").onclick = () => showDialog("#import-dialog");
$("#open-docs").onclick = handle(() => openDocs());
$("#test-run").onclick = handle(() => startRun());
$("#preview-test-run").onclick = handle(() => startRun());
document.querySelectorAll("[data-close-dialog]").forEach(button => { button.onclick = () => button.closest("dialog").close(); });
document.querySelectorAll("[data-tab]").forEach(button => { button.onclick = () => selectTab(button.dataset.tab); });
$("#template-select-toggle").onclick = () => { state.librarySelecting = !state.librarySelecting; state.librarySelection.clear(); renderLibrary(); };
$("#template-bulk-cancel").onclick = () => { state.librarySelecting = false; state.librarySelection.clear(); renderLibrary(); };
$("#template-bulk-delete").onclick = handle(() => deleteTemplates([...state.librarySelection]));
$("#workflow-list").onclick = handle(event => {
  const remove = event.target.closest("[data-delete-workflow]");
  if (remove) { event.preventDefault(); return deleteTemplates([remove.dataset.deleteWorkflow]); }
  const select = event.target.closest("[data-select-workflow]");
  if (select) { event.preventDefault(); return toggleLibrarySelection(select.dataset.selectWorkflow); }
  const row = event.target.closest("[data-workflow-row]");
  if (state.librarySelecting && row) { event.preventDefault(); return toggleLibrarySelection(row.dataset.workflowRow); }
  const link = event.target.closest("[data-workflow]");
  if (link) { event.preventDefault(); return selectWorkflow(link.dataset.workflow); }
});
$("#create-form").onsubmit = handle(async event => {
  event.preventDefault();
  const values = Object.fromEntries(new FormData(event.target));
  const requested = String(values.id).trim();
  const slug = (requested || values.name).normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+|[-_]+$/g, "");
  values.id = (slug ? /^[a-z]/.test(slug) ? slug : `workflow-${slug}` : `workflow-${crypto.randomUUID().slice(0, 8)}`).slice(0, 64);
  event.target.elements.namedItem("id").value = values.id;
  const workflow = await api("/workflows", { method: "POST", data: values });
  $("#create-dialog").close();
  await refreshLibrary();
  await selectWorkflow(workflow.manifest.id);
});
$("#import-form").onsubmit = handle(async event => {
  event.preventDefault();
  const form = new FormData(event.target);
  const file = form.get("file");
  if (file.size > 8 * 1024 * 1024) throw new Error("Bundle exceeds 8 MiB");
  const workflow = await api("/import", { method: "POST", data: { bundle: JSON.parse(await file.text()), ...(form.get("id") ? { id: form.get("id") } : {}) } });
  $("#import-dialog").close();
  await refreshLibrary();
  await selectWorkflow(workflow.manifest.id);
});
$("#export-workflow").onclick = () => { if (state.workflowId) { const anchor = document.createElement("a"); anchor.href = `/api/workflows/${state.workflowId}/export`; anchor.download = `${state.workflowId}.design.json`; anchor.click(); } };
function createPreset(graph, position, { kind = $("#canvas-node-kind").value, title } = {}) {
  let index = graph.nodes.length + 1;
  while (graph.nodes.some(node => node.id === `block-${index}`)) index++;
  const node = { id: `block-${index}`, kind, title: title || (kind === "task" ? "New functional block" : `New ${kind}`), description: "", position };
  graph.nodes.push(node);
  return node;
}

function availablePresetPosition(graph, desired) {
  const position = { x: Math.max(0, desired.x), y: Math.max(56, desired.y) };
  const occupied = graph.nodes.map((node, index) => ({ ...canvas.nodePosition(node, index), height: [...$("#graph-blocks").children].find(element => element.dataset.block === node.id)?.offsetHeight || 180 }));
  while (occupied.some(node => position.x < node.x + 250 && position.x + 250 > node.x && position.y < node.y + node.height + 24 && position.y + 180 > node.y)) position.y += 210;
  return position;
}

async function addRelatedBlocks(id, branches) {
  canvas.ensureEditable();
  const graph = structuredClone(state.definition.requirements);
  const source = graph.nodes.find(node => node.id === id);
  if (!source) throw new Error("The selected block no longer exists.");
  const position = canvas.nodePosition(source, graph.nodes.indexOf(source));
  const targets = branches ? ["Yes", "No"] : [""];
  const created = targets.map((label, index) => {
    const node = createPreset(graph, availablePresetPosition(graph, { x: position.x + 320, y: position.y + (branches ? index * 230 - 100 : 0) }), branches ? { kind: "task", title: `${label} branch` } : {});
    graph.edges.push({ from: source.id, to: node.id, kind: branches || source.kind === "decision" ? "branch" : "sequence", label });
    const phase = graph.groups?.find(group => group.members.includes(source.id));
    if (phase) phase.members.push(node.id);
    return node.id;
  });
  await saveGraph(graph);
  canvas.select(created);
  canvas.root.focus({ preventScroll: true });
}

async function addBlock(position) {
  if (!state.definition) return;
  canvas.ensureEditable();
  const graph = structuredClone(state.definition.requirements);
  const index = graph.nodes.length;
  const node = createPreset(graph, position || availablePresetPosition(graph, { x: 60 + index % 3 * 290, y: 70 + Math.floor(index / 3) * 190 }));
  await saveGraph(graph);
  selectBlock(node.id);
  $("#block-form input[name=title]").focus();
  $("#block-form input[name=title]").select();
}
$("#add-block").onclick = handle(() => addBlock());
function openConnectionDialog(index = null) {
  if (!state.definition) return;
  canvas.ensureEditable();
  canvas.hide();
  state.editingEdge = index;
  const options = state.definition.requirements.nodes.map(node => `<option value="${escape(node.id)}">${escape(node.title)}</option>`).join("");
  $("#connection-form select[name=from]").innerHTML = options;
  $("#connection-form select[name=to]").innerHTML = options;
  $("#connection-form select[name=to]").selectedIndex = Math.min(1, state.definition.requirements.nodes.length - 1);
  const edge = index === null ? null : state.definition.requirements.edges[index];
  $("#connection-form select[name=kind]").value = edge?.kind || "sequence";
  $("#connection-form select[name=from]").value = edge?.from || state.selectedBlock || state.definition.requirements.nodes[0]?.id || "";
  if (edge) $("#connection-form select[name=to]").value = edge.to;
  else $("#connection-form select[name=to]").value = state.definition.requirements.nodes.find(node => node.id !== $("#connection-form select[name=from]").value)?.id || "";
  $("#connection-form input[name=label]").value = edge?.label || "";
  showDialog("#connection-dialog");
}
$("#connect-blocks").onclick = handle(() => openConnectionDialog());
$("#connection-form").onsubmit = handle(async event => {
  event.preventDefault();
  const graph = structuredClone(state.definition.requirements);
  const edge = Object.fromEntries(new FormData(event.target));
  if (!edge.from || !edge.to || edge.from === edge.to) throw new Error("Choose two different blocks to connect.");
  if (graph.edges.some((existing, index) => index !== state.editingEdge && existing.from === edge.from && existing.to === edge.to)) throw new Error("These blocks are already connected in this direction.");
  if (state.editingEdge === null) graph.edges.push(edge); else graph.edges[state.editingEdge] = edge;
  await saveGraph(graph);
  $("#connection-dialog").close();
  if (!state.dirtyBlock) renderInspector();
});
$("#zoom-in").onclick = () => zoom(state.zoom + .15);
$("#zoom-out").onclick = () => zoom(state.zoom - .15);
$("#arrange-graph").onclick = handle(async () => {
  if (!state.definition || state.dirtyBlock) throw new Error("Save the current block draft before arranging.");
  const graph = structuredClone(state.definition.requirements);
  const remaining = new Map(graph.nodes.map(node => [node.id, new Set(graph.edges.filter(edge => edge.to === node.id).map(edge => edge.from))]));
  let rank = 0;
  while (remaining.size) {
    const ready = [...remaining.keys()].filter(id => remaining.get(id).size === 0);
    const selected = ready.length ? ready : [...remaining.keys()];
    selected.forEach((id, index) => { graph.nodes.find(node => node.id === id).position = { x: 60 + rank * 320, y: 70 + index * 200 }; remaining.delete(id); });
    for (const prerequisites of remaining.values()) for (const id of selected) prerequisites.delete(id);
    rank++;
  }
  await saveGraph(graph);
  $("#fit-graph").click();
});
$("#fit-graph").onclick = () => {
  const elements = [...$("#graph-blocks").children];
  if (!elements.length) return zoom(1);
  const left = Math.min(...elements.map(element => parseFloat(element.style.left)));
  const top = Math.min(...elements.map(element => parseFloat(element.style.top)));
  const right = Math.max(...elements.map(element => parseFloat(element.style.left) + 226));
  const bottom = Math.max(...elements.map(element => parseFloat(element.style.top) + element.offsetHeight));
  const root = $("#graph-scroll");
  zoom(Math.min(1.3, (root.clientWidth - 90) / (right - left), (root.clientHeight - 90) / (bottom - top)));
  root.scrollLeft = Math.max(0, (left + right) / 2 * state.zoom - root.clientWidth / 2);
  root.scrollTop = Math.max(0, (top + bottom) / 2 * state.zoom - root.clientHeight / 2);
};
$("#graph-scroll").addEventListener("wheel", event => { event.preventDefault(); zoom(state.zoom + (event.deltaY < 0 ? .15 : -.15), event); }, { passive: false });
$("#graph-scroll").addEventListener("dblclick", event => {
  if (event.target.closest(".requirement-block, [data-edge], [data-group]")) return;
  canvas.run(() => addBlock(canvas.point(event)));
});
$("#graph-scroll").addEventListener("pointerdown", event => {
  if (event.button !== 0 || event.composedPath().some(element => element.matches?.(".requirement-block, [data-edge]"))) return;
  canvas.root.focus({ preventScroll: true });
  if (canvas.connection) { canvas.cancelConnection(); return; }
  const root = event.currentTarget;
  const start = { x: event.clientX, y: event.clientY, left: root.scrollLeft, top: root.scrollTop };
  let moved = false;
  trackPointerDrag(event, next => { moved ||= Math.abs(next.clientX - start.x) + Math.abs(next.clientY - start.y) > 3; root.scrollLeft = start.left - (next.clientX - start.x); root.scrollTop = start.top - (next.clientY - start.y); }, cancelled => { if (!moved && !cancelled && !state.dirtyBlock) canvas.select([]); });
});
$("#graph-scroll").addEventListener("click", event => {
  const port = event.target.closest("[data-port]");
  if (!port) return;
  event.preventDefault();
  const id = port.closest("[data-block]").dataset.block;
  canvas.run(() => canvas.connection ? canvas.connectTo(id) : canvas.startConnection(id));
});
$("#source-editor").oninput = () => { state.drafts.set(currentFileKey(), { content: $("#source-editor").value, revision: state.drafts.get(currentFileKey())?.revision || state.definition.revision }); $("#file-status").textContent = `${state.file} · Unsaved draft`; };
$("#save-source").onclick = handle(() => saveFile(state.file, $("#source-editor").value, state.drafts.get(currentFileKey())?.revision || state.definition.revision));
$("#reload-source").onclick = handle(async () => { state.drafts.delete(currentFileKey()); await refreshDefinition(); });
$("#copy-source").onclick = handle(() => navigator.clipboard.writeText($("#source-editor").value));
$("#open-source-editor").onclick = handle(async () => api(`/workflows/${state.workflowId}/open-editor`, { method: "POST" }));
$("#edit-ui").onclick = () => { state.file = "ui.json"; selectTab("source"); };
$("#app-new-run").onclick = handle(() => startRun());
$("#app-template").onclick = handle(() => selectTemplate());
$("#app-run-list").onclick = handle(event => { const button = event.target.closest("[data-run]"); if (button) return selectRun(button.dataset.run); });
$("#instance-file-tree").onclick = handle(async event => {
  const root = event.target.closest("[data-instance-root]");
  if (root) { state.instanceFile = null; state.instanceFileRevision = null; state.instanceFileDirty = false; await loadInstanceFiles("", root.dataset.instanceRoot); return; }
  const folder = event.target.closest("[data-instance-folder]");
  if (folder) { await loadInstanceFiles(folder.dataset.instanceFolder, state.instanceFileRoot); return; }
  const directory = event.target.closest("[data-instance-dir]");
  if (directory) { await loadInstanceFiles(directory.dataset.instanceDir, state.instanceFileRoot); return; }
  const file = event.target.closest("[data-instance-open]");
  if (file) await openInstanceFile(file.dataset.instanceOpen);
});
$("#instance-file-editor").oninput = () => { state.instanceFileDirty = true; $("#instance-file-status").textContent = "Unsaved draft"; };
$("#save-instance-file").onclick = handle(saveInstanceFile);
$("#reload-instance-file").onclick = handle(() => state.instanceFile ? openInstanceFile(state.instanceFile) : loadInstanceFiles(state.instanceDirectory, state.instanceFileRoot));
$("#open-instance-editor").onclick = handle(async () => api(`/runs/${state.run.id}/open-editor`, { method: "POST", data: { root: state.instanceFileRoot, path: state.instanceFile || state.instanceDirectory } }));
function openNodeMessage(nodeId, mode = "message") {
  state.nodeAction = { node: nodeId, mode };
  $("#node-message-title").textContent = mode === "replay" ? `Replay ${nodeId} with custom input` : `Send input to ${nodeId}`;
  $("#node-message-text").value = "";
  showDialog("#node-message-dialog");
}
$("#node-message-form").onsubmit = handle(async event => {
  event.preventDefault();
  const action = state.nodeAction;
  if (!action || !state.run) return;
  const text = $("#node-message-text").value.trim();
  if (!text) throw new Error("Write a message first");
  if (action.mode === "replay") {
    await api(`/runs/${state.run.id}/replay`, { method: "POST", data: { node: action.node, input: text } });
  } else {
    await api(`/runs/${state.run.id}/node-message`, { method: "POST", data: { node: action.node, text } });
  }
  $("#node-message-dialog").close();
  await updateRun();
});
$("#app-flow").addEventListener("flow-action", handle(async event => {
  const { action, node } = event.detail;
  if (!state.run) return;
  if (action === "files") { $("#app-view").dataset.section = "files"; renderApp(); return; }
  if (action === "message") { openNodeMessage(node, "message"); return; }
  if (action === "replay") {
    if (!confirm(`Replay ${node}? Its saved checkpoint and downstream checkpoints will be invalidated; completed earlier work is reused.`)) return;
    await api(`/runs/${state.run.id}/replay`, { method: "POST", data: { node } });
    await updateRun();
  }
}));
$("#app-pause-run").onclick = handle(async () => {
  if (!state.run) return;
  if (state.run.control?.pauseRequested) await api(`/runs/${state.run.id}/continue`, { method: "POST" });
  else await api(`/runs/${state.run.id}/pause`, { method: "POST" });
  await updateRun();
});
$("#app-rerun-run").onclick = handle(async () => {
  if (!state.run) return;
  const run = await api(`/runs/${state.run.id}/rerun`, { method: "POST" });
  await refreshRuns();
  await selectRun(run.id);
});
$("#app-delete-run").onclick = handle(async () => {
  if (!state.run || !confirm("Delete this instance and its pinned files? This cannot be undone.")) return;
  await api(`/runs/${state.run.id}`, { method: "DELETE" });
  await selectNewestRunOrEmpty();
});
$("#stop-app-run").onclick = handle(async () => { if (state.run) { await api(`/runs/${state.run.id}/stop`, { method: "POST" }); await updateRun(); } });
$("#inspect-app-run").onclick = () => { $("#app-view").dataset.section = $("#app-view").dataset.section === "activity" ? "overview" : "activity"; renderApp(); };
document.addEventListener("click", handle(async event => {
  if (event.target.closest("[data-open-run-error]")) {
    $("#app-view").dataset.section = "activity";
    renderApp();
    return;
  }
  const approval = event.target.closest("[data-approval]");
  if (approval) { await api(`/approvals/${encodeURIComponent(approval.dataset.approval)}`, { method: "POST", data: { decision: approval.dataset.decision } }); await updateAgent(); }
  const doc = event.target.closest("[data-doc]");
  if (doc) await openDocs(doc.dataset.doc);
  const worker = event.target.closest("[data-worker]");
  if (worker) { document.querySelector(".workspace").classList.remove("agent-hidden"); $("#agent-toggle").setAttribute("aria-expanded", "true"); await selectAgent(worker.dataset.worker, { label: worker.dataset.workerLabel }); }
  if (event.target.closest("[data-stop-run]")) { await api(`/runs/${state.run.id}/stop`, { method: "POST" }); await updateRun(); }
  if (event.target.closest("[data-pause-run]")) { await api(`/runs/${state.run.id}/pause`, { method: "POST" }); await updateRun(); }
  if (event.target.closest("[data-continue-run]")) { await api(`/runs/${state.run.id}/continue`, { method: "POST" }); await updateRun(); }
  if (event.target.closest("[data-rerun-run]")) { const run = await api(`/runs/${state.run.id}/rerun`, { method: "POST" }); await selectRun(run.id); await refreshRuns(); }
  if (event.target.closest("[data-delete-run]")) {
    if (!confirm("Delete this instance and its pinned files? This cannot be undone.")) return;
    await api(`/runs/${state.run.id}`, { method: "DELETE" });
    await selectNewestRunOrEmpty();
  }
  if (event.target.closest("[data-open-supervisor]")) await openSupervisor();
  if (event.target.closest("[data-resume-run]")) { await api(`/runs/${state.run.id}/resume`, { method: "POST", data: { retryInterrupted: Boolean($("#retry-interrupted")?.checked) } }); await updateRun(); }
  const review = event.target.closest("[data-review]");
  if (review) { const note = review.closest(".review-card").querySelector("textarea").value; await api(`/runs/${state.run.id}/review`, { method: "POST", data: { key: review.dataset.key, approved: review.dataset.review === "approve", note } }); await updateRun(); }
}));
document.addEventListener("change", handle(async event => {
  if (!event.target.matches("[data-supervision-watch], [data-supervision-limit]")) return;
  const card = event.target.closest(".supervision-card");
  await api(`/runs/${state.run.id}/supervision`, { method: "POST", data: { enabled: card.querySelector("[data-supervision-watch]").checked, maxActivations: Number(card.querySelector("[data-supervision-limit]").value), ...(state.agentRole === "supervisor" ? modelPicker.request : {}) } });
  await updateRun();
}));
$("#agent-toggle").onclick = handle(async () => {
  const workspace = document.querySelector(".workspace");
  const hidden = workspace.classList.toggle("agent-hidden");
  if (hidden) setAgentMaximized(false);
  $("#agent-toggle").setAttribute("aria-expanded", String(!hidden));
  if (!hidden && appId && state.run && state.agentRole === "architect") await openSupervisor(false);
});
$("#agent-back").onclick = handle(() => selectAgent(state.team?.roles?.architect || null, null, "architect"));
$("#role-architect").onclick = handle(() => selectAgent(state.team?.roles?.architect || null, null, "architect"));
$("#role-builder").onclick = handle(() => selectAgent(state.team?.roles?.builder || null, null, "builder"));
$("#role-supervisor").onclick = handle(() => openSupervisor(false));
$("#role-worker").onclick = handle(() => selectAgent(state.agentThread, state.worker, "worker"));
async function loadEarlier() {
  const id = state.agentThread;
  if (!id || state.loadingEarlier || !state.agentTurnsCursor) return;
  state.loadingEarlier = true;
  renderAgent({ history: true });
  try {
    await loadOlderTurnPage(id, state.agentTurnsCursor);
  } finally {
    state.loadingEarlier = false;
    if (state.agentThread === id) renderAgent({ history: true });
  }
}

async function loadOlderTurnPage(id, cursor) {
  let next = cursor;
  for (let attempt = 0; attempt < 3 && next; attempt++) {
    const page = await api(`/agents/${encodeURIComponent(id)}/turns?cursor=${encodeURIComponent(JSON.stringify(next))}&limit=40&itemsView=full`);
    if (state.agentThread !== id) return 0;
    const added = mergeOlderTurns(page.data || []);
    next = page.nextCursor || null;
    state.agentTurnsCursor = next;
    if (added) return added;
  }
  return 0;
}
$("#agent-transcript").addEventListener("click", handle(async event => {
  if (event.target.closest("#load-older-turns")) { await loadEarlier(); return; }
  const agent = event.target.closest("[data-agent-open]");
  if (agent) {
    await selectAgent(agent.dataset.agentOpen, { label: "Subagent" }, "worker");
    return;
  }
  const copy = event.target.closest("[data-copy-message]");
  if (copy) {
    const text = copy.closest("[data-entry]")?.querySelector(".chat-user-text")?.textContent || "";
    if (text) await navigator.clipboard.writeText(text);
    return;
  }
  const code = event.target.closest("[data-copy-code]");
  if (code) {
    const text = code.closest(".chat-code-block")?.querySelector("pre")?.textContent || "";
    if (text) await navigator.clipboard.writeText(text);
  }
}));
async function submitAgentMessage() {
  const raw = $("#agent-input").value;
  const command = raw.trimStart();
  if (command.startsWith("/") && !command.startsWith("//")) {
    hideAgentSlashMenu();
    await runDesignCommand(command);
    $("#agent-input").value = "";
    hideAgentSlashMenu();
    updateAgentComposer();
    return;
  }
  const text = command.startsWith("//") ? raw.replace(/^(\s*)\/\//, "$1/") : raw;
  const fileText = state.agentAttachments.filter(attachment => attachment.kind === "text").map(attachment => `\n\n--- Attached file: ${attachment.name} ---\n${attachment.text}\n--- End file: ${attachment.name} ---`).join("");
  const images = state.agentAttachments.filter(attachment => attachment.kind === "image").map(attachment => ({ name: attachment.name, dataUrl: attachment.dataUrl }));
  const message = `${text}${fileText}`;
  if (!message.trim() && !images.length) return;
  if (!state.workflowId) throw new Error("Create or select a workflow first.");
  if (appId && !state.worker && state.agentRole !== "supervisor") throw new Error("Select a run and open its Supervisor or an execution agent first.");
  $("#send-agent").disabled = true;
  setAgentState("Sending…", true);
  const version = state.selectedVersion;
  const scope = draftKey();
  const role = state.agentRole;
  const worker = state.worker;
  try {
    const target = role === "supervisor" ? `/runs/${state.supervisorRun}/supervisor` : worker ? `/agents/${state.agentThread}/message` : `/workflows/${state.workflowId}/message`;
    const result = await api(target, { method: "POST", data: { text: message, ...(images.length ? { images } : {}), ...(worker || role === "supervisor" ? {} : { role }), ...modelPicker.request } });
    if (state.selectedVersion !== version || draftKey() !== scope) return;
    if (role === "supervisor" && state.run) state.run.supervision = { ...(state.run.supervision || {}), threadId: result.threadId };
    if (["architect", "builder", "benchmark", "regression"].includes(role)) {
      state.team ||= { roles: {} };
      state.team.roles[role] = result.threadId;
      state.team.active ||= {};
      state.team.active[role] = true;
      renderTeam();
    }
    if (state.agentThread !== result.threadId) await selectAgent(result.threadId, worker, role);
    $("#agent-input").value = "";
    clearAgentAttachments();
    hideAgentSlashMenu();
    state.agentLiveError = null;
    stashAgentDraft();
    await updateAgent();
  } finally { updateAgentComposer(); }
}
$("#agent-form").onsubmit = event => {
  event.preventDefault();
  handle(submitAgentMessage)();
};
$("#stop-agent").onclick = handle(async () => { if (state.agentThread) { await api(`/agents/${state.agentThread}/stop`, { method: "POST" }); await updateAgent(); } });
$("#agent-input").addEventListener("input", () => { maybeShowAgentSlashMenu(); updateAgentComposer(); });
$("#agent-input").addEventListener("keydown", event => {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    const input = event.target;
    input.setRangeText("\n", input.selectionStart, input.selectionEnd, "end");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return;
  }
  if (!$("#agent-slash-menu").hidden && agentSlashMatches.length) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      agentSlashIndex = (agentSlashIndex + (event.key === "ArrowDown" ? 1 : -1) + agentSlashMatches.length) % agentSlashMatches.length;
      maybeShowAgentSlashMenu(false);
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      const command = agentSlashMatches[agentSlashIndex]?.[0];
      if (command) { event.target.value = `${command} `; hideAgentSlashMenu(); }
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      const command = agentSlashMatches[agentSlashIndex]?.[0];
      if (command) { event.target.value = command; hideAgentSlashMenu(); $("#agent-form").requestSubmit(); }
      return;
    }
    if (event.key === "Escape") { hideAgentSlashMenu(); return; }
  }
  if (event.key !== "Enter") return;
  if (event.shiftKey || event.altKey) return;
  event.preventDefault();
  $("#agent-form").requestSubmit();
});
$("#attach-agent-file").onclick = () => $("#agent-file-input").click();
$("#agent-file-input").addEventListener("change", handle(async event => { await addAgentFiles(event.target.files); event.target.value = ""; }));
$("#agent-attachments").onclick = handle(async event => {
  const button = event.target.closest("[data-remove-attachment]");
  if (button) removeAgentAttachment(button.dataset.removeAttachment);
});
$("#agent-slash-menu").onclick = handle(async event => {
  const button = event.target.closest("[data-agent-command]");
  if (!button) return;
  $("#agent-input").value = `${button.dataset.agentCommand} `;
  hideAgentSlashMenu();
  $("#agent-input").focus();
});
$("#agent-input").addEventListener("paste", event => {
  const files = [...(event.clipboardData?.files || [])];
  if (!files.length) return;
  event.preventDefault();
  handle(() => addAgentFiles(files))();
});
$("#agent-panel").addEventListener("dragover", event => {
  if (!event.dataTransfer?.types.includes("Files")) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "copy";
});
$("#agent-panel").addEventListener("drop", event => {
  const files = [...(event.dataTransfer?.files || [])];
  if (!files.length) return;
  event.preventDefault();
  handle(() => addAgentFiles(files))();
});
$("#agent-maximize").onclick = () => {
  const workspace = document.querySelector(".workspace");
  setAgentMaximized(!workspace.classList.contains("agent-maximized"));
  workspace.classList.remove("agent-hidden");
  $("#agent-toggle").setAttribute("aria-expanded", "true");
};
$("#agent-expand-work").onclick = () => {
  state.expandWork = !state.expandWork;
  syncAgentWorkToggle();
  try { localStorage.setItem("codex.design.expandWork", String(state.expandWork)); } catch {}
  renderAgent();
};
$("#library-toggle").onclick = () => {
  if (matchMedia("(max-width: 760px)").matches) document.body.classList.toggle("library-open");
  else document.body.classList.toggle("library-collapsed");
};
document.addEventListener("pointerdown", event => { if (document.body.classList.contains("library-open") && !event.target.closest(".library, #library-toggle")) document.body.classList.remove("library-open"); });
function resizeAssistant(width) {
  const maximum = Math.min(600, Math.max(290, innerWidth - (document.body.classList.contains("library-collapsed") || appId ? 0 : 226) - 380));
  const selected = Math.round(Math.max(290, Math.min(maximum, width)));
  document.documentElement.style.setProperty("--assistant-width", `${selected}px`);
  $("#agent-resizer").setAttribute("aria-valuenow", String(selected));
  try { localStorage.setItem("codex.design.assistantWidth", String(selected)); } catch {}
}
$("#agent-resizer").addEventListener("pointerdown", event => {
  if (event.button !== 0) return;
  const initial = { x: event.clientX, width: $("#agent-panel").getBoundingClientRect().width };
  trackPointerDrag(event, next => resizeAssistant(initial.width + initial.x - next.clientX));
});
$("#agent-resizer").addEventListener("keydown", event => { if (["ArrowLeft", "ArrowRight"].includes(event.key)) { event.preventDefault(); resizeAssistant($("#agent-panel").getBoundingClientRect().width + (event.key === "ArrowLeft" ? 20 : -20)); } });
try { const savedWidth = Number(localStorage.getItem("codex.design.assistantWidth")); if (savedWidth) resizeAssistant(savedWidth); } catch {}
window.addEventListener("beforeunload", event => { if (state.drafts.size || state.dirtyBlock || state.instanceFileDirty) { event.preventDefault(); event.returnValue = ""; } });
document.addEventListener("keydown", event => {
  if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "s") return;
  if (state.tab === "source" && state.definition) {
    event.preventDefault();
    handle(() => saveFile(state.file, $("#source-editor").value, state.drafts.get(currentFileKey())?.revision || state.definition.revision))();
  } else if (appId && $("#app-view").dataset.section === "files" && state.run && state.instanceFile) {
    event.preventDefault();
    handle(saveInstanceFile)();
  }
});

async function connect() {
  state.source?.close();
  const source = new EventSource("/api/events");
  state.source = source;
  source.addEventListener("change", event => {
    const change = JSON.parse(event.data);
    if (change.error && (!change.workflowId || change.workflowId === state.workflowId)) errorNotice(Object.assign(new Error(change.error), change.kind === "workflow" ? { scope: `definition:${change.workflowId}` } : {}));
    if (change.kind === "registry") schedule("registry", refreshLibrary);
    if (change.kind === "workflow" && change.workflowId === state.workflowId) schedule("definition", refreshDefinition);
    if (["agent", "approval"].includes(change.kind) && change.threadId === state.agentThread) schedule("agent", updateAgent);
    if (change.kind === "agent" && change.method === "thread/tokenUsage/updated" && change.threadId === state.agentThread && $("#status-usage")) schedule("status-usage", () => refreshStatusUsage(change.threadId), 100);
    if (change.kind === "agent" && [state.team?.roles?.architect, state.team?.roles?.builder, state.team?.roles?.benchmark, state.team?.roles?.regression].includes(change.threadId)) schedule("team", refreshTeam, 250);
    if (change.kind === "run") {
      schedule("registry", refreshLibrary, 600);
      if (change.runId === state.run?.id || change.workflowId === state.workflowId) { schedule("run", updateRun); schedule("runs", refreshRuns, 400); }
    }
  });
  source.addEventListener("ready", () => { if (state.definition) { schedule("definition", refreshDefinition); schedule("run", updateRun); schedule("agent", updateAgent); } });
  source.addEventListener("open", () => { $("#host-status").textContent = "Connected locally"; });
  source.addEventListener("error", () => { $("#host-status").textContent = "Reconnecting…"; });
}

handle(async () => {
  await refreshLibrary();
  if (state.workflowId) await selectWorkflow(state.workflowId);
  else modelPicker.restore();
  selectTab(state.tab);
  await connect();
})();
const refreshTimer = setInterval(() => { if (state.workflowId) schedule("definition", refreshDefinition); }, 30000);
window.addEventListener("pagehide", () => { clearInterval(refreshTimer); state.source?.close(); for (const timer of state.timers.values()) clearTimeout(timer); });
