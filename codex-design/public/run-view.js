import { escape, printable } from "./components.js";
import { icon } from "./icons.js";

const viewStates = new Map();
const activeStates = new Set(["running", "waiting_review", "pausing", "paused", "stopping"]);
const number = value => new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(value);
export const statusLabel = status => ({ waiting_review: "Needs your review", paused: "Dispatch paused", pausing: "Pausing dispatch", interrupted: "Recovery needed" })[status] || status?.replaceAll("_", " ") || "Ready";

function update(root, selector, markup) {
  const element = root.querySelector(selector);
  if (element.dataset.markup === markup) return;
  const opened = [...element.querySelectorAll("details[open]")].map(detail => detail.dataset.detail);
  element.innerHTML = markup;
  element.dataset.markup = markup;
  for (const detail of element.querySelectorAll("details")) if (opened.includes(detail.dataset.detail)) detail.open = true;
}

export function renderReviews(root, run) {
  const existing = new Map([...root.children].map(element => [element.dataset.reviewKey, element]));
  for (const [key, review] of Object.entries(run?.reviews || {})) {
    if (review.decision) continue;
    let element = existing.get(key);
    if (!element) {
      element = document.createElement("section");
      element.className = "review-card";
      element.dataset.reviewKey = key;
      element.innerHTML = `<span class="eyebrow">HUMAN REVIEW REQUIRED</span><p></p><textarea data-review-note="${escape(key)}" placeholder="Review note" rows="2"></textarea><footer><button data-review="reject" data-key="${escape(key)}">Reject</button><button class="primary" data-review="approve" data-key="${escape(key)}">Approve</button></footer>`;
      root.append(element);
    }
    element.querySelector("p").textContent = review.question;
    existing.delete(key);
  }
  for (const element of existing.values()) element.remove();
}

function remember(root) {
  if (!root.dataset.run) return;
  viewStates.set(root.dataset.run, {
    scroll: root.scrollTop,
    open: [...root.querySelectorAll("details[open]")].map(element => element.dataset.detail),
    notes: Object.fromEntries([...root.querySelectorAll("[data-review-note]")].map(element => [element.dataset.reviewNote, element.value])),
  });
  while (viewStates.size > 10) viewStates.delete(viewStates.keys().next().value);
}

export function renderRunDetails(root, run, events, { showSupervisor = true } = {}) {
  const changedRun = root.dataset.run !== run.id;
  if (changedRun) {
    remember(root);
    root.dataset.run = run.id;
    root.innerHTML = `<header class="run-summary"><div><span class="state-pill" data-run-state></span><h2 data-run-title></h2><p data-run-version></p></div><div class="run-actions" data-run-actions></div></header><div data-run-error></div><div class="run-metrics" data-run-metrics></div><div class="step-progress"><span></span></div><div data-recovery></div><div data-run-reviews></div><section class="supervision-card"><div class="supervision-heading">${icon("shield")}<h3>Supervisor</h3><button data-open-supervisor>Ask supervisor</button></div><p data-supervisor-description></p><label><input type="checkbox" data-supervision-watch>Watch exceptions and completion</label><small><span data-supervisor-count></span><select aria-label="Automatic supervisor activation limit" data-supervision-limit><option value="3">3 updates</option><option value="5">5 updates</option><option value="10">10 updates</option><option value="20">20 updates</option></select></small><p data-supervisor-error hidden></p><details data-detail="supervisor-answer" hidden><summary>Latest supervisor response</summary><div class="document-text" data-supervisor-answer></div></details></section><section class="run-section"><h3>${icon("layers")}Execution steps</h3><div data-run-steps></div></section><section class="run-section"><h3>${icon("chat")}Agent conversations</h3><div data-run-workers></div></section><section class="run-section"><h3>${icon("file")}Published results</h3><div data-output-summary></div><details data-detail="outputs"><summary>Inspect output data</summary><pre class="run-record" data-run-outputs></pre></details></section><details data-detail="events"><summary>Detailed execution events</summary><pre class="run-record" data-run-events></pre><p class="muted">Recent events. Native agent activity is available in each conversation.</p></details><details data-detail="state"><summary>Full saved run record</summary><pre class="run-record" data-run-record></pre></details>`;
    root.addEventListener("toggle", event => {
      if (!event.target.open) return;
      fillDetails(root);
    }, { capture: true, signal: replaceListener(root) });
  }
  root.runData = run;
  root.runEvents = events;
  const steps = Object.entries(run.checkpoints);
  const done = steps.filter(([, step]) => step.status === "done").length;
  const active = activeStates.has(run.status);
  const retry = ["failed", "interrupted", "cancelled"].includes(run.status);
  const tokenUsage = run.usage?.totals;
  const knownUsage = Object.values(run.usage?.turns || {}).some(turn => turn.known);
  const elapsed = Math.max(0, Math.floor(((run.endedAt ? Date.parse(run.endedAt) : active ? Date.now() : Date.parse(run.updatedAt)) - Date.parse(run.createdAt)) / 1000));
  const duration = elapsed < 60 ? `${elapsed}s` : `${Math.floor(elapsed / 60)}m ${elapsed % 60}s`;
  const pill = root.querySelector("[data-run-state]");
  pill.dataset.state = run.status;
  pill.textContent = statusLabel(run.status);
  root.querySelector("[data-run-title]").textContent = new Date(run.createdAt).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  root.querySelector("[data-run-version]").textContent = `Saved source ${run.revision.slice(0, 10)} · ${run.project}`;
  update(root, "[data-run-actions]", `<a class="button" target="_blank" rel="noopener" href="/apps/${encodeURIComponent(run.workflowId)}?run=${encodeURIComponent(run.id)}">${icon("graph")}Open app run</a>${active && run.status !== "stopping" ? run.control?.pauseRequested ? `<button data-continue-run>${icon("play")}Continue</button>` : `<button data-pause-run>${icon("pause")}Pause</button>` : ""}${active ? `<button data-stop-run>${icon("stop")}Stop</button>` : retry ? `<button data-resume-run>${icon("refresh")}Resume saved run</button>` : ""}${!active ? `<button data-rerun-run>${icon("refresh")}${retry ? "Retry" : "Rerun"} as new instance</button><button data-delete-run>${icon("trash")}Delete instance</button>` : ""}`);
  update(root, "[data-run-error]", run.error ? `<p class="run-error">${escape(run.error)}</p>` : "");
  update(root, "[data-run-metrics]", `<div><span>Steps completed</span><strong>${done}<small> / ${steps.length}</small></strong></div><div><span>Reported tokens${tokenUsage?.unknownTurns ? " · partial" : ""}</span><strong title="${knownUsage ? tokenUsage.totalTokens : "No usable usage reported"}">${knownUsage ? number(tokenUsage.totalTokens) : "—"}</strong><small>${knownUsage ? `${number(tokenUsage.workerTokens)} workers · ${number(tokenUsage.supervisorTokens)} supervisor` : tokenUsage?.unknownTurns ? `${tokenUsage.unknownTurns} turn(s) have unknown usage` : "Provider usage appears during work"}</small></div><div><span>Elapsed</span><strong>${duration}</strong></div>`);
  root.querySelector(".step-progress>span").style.width = `${steps.length ? done / steps.length * 100 : 0}%`;
  update(root, "[data-recovery]", ["failed", "interrupted", "cancelled"].includes(run.status) ? '<label><span><input type="checkbox" id="retry-interrupted"> I inspected unfinished effects and allow retrying them.</span></label>' : "");
  renderReviews(root.querySelector("[data-run-reviews]"), run);
  const supervision = run.supervision;
  const supervisionCard = root.querySelector(".supervision-card");
  if (supervisionCard) supervisionCard.hidden = !showSupervisor;
  const watch = root.querySelector("[data-supervision-watch]");
  if (document.activeElement !== watch) watch.checked = Boolean(supervision?.enabled);
  const limit = root.querySelector("[data-supervision-limit]");
  if (document.activeElement !== limit) {
    const value = supervision?.maxActivations || 3;
    if (![...limit.options].some(option => option.value === String(value))) limit.add(new Option(`${value} updates`, value));
    limit.value = String(value);
  }
  root.querySelector("[data-supervisor-count]").textContent = `${supervision?.activations || 0} automatic updates used · limit `;
  root.querySelector("[data-supervisor-description]").textContent = supervision?.inFlight ? "Working on a run update… You can open the conversation to follow along." : supervision?.enabled ? "Watches meaningful events. Can inspect, coordinate with workers and manage dispatch." : "Ask about progress or coordinate the work. Automatic updates are off until you enable them.";
  const error = root.querySelector("[data-supervisor-error]");
  error.textContent = supervision?.error || "";
  error.hidden = !supervision?.error;
  const answer = root.querySelector("[data-supervisor-answer]");
  answer.textContent = supervision?.latestAnswer || "";
  answer.closest("details").hidden = !supervision?.latestAnswer;
  update(root, "[data-run-steps]", steps.map(([key, step]) => `<div class="step-row"><div>${icon(step.status === "done" ? "check" : step.status === "running" ? "clock" : "layers")}<strong>${escape(key)}</strong></div><span class="state-pill" data-state="${escape(step.status)}">${escape(step.status)}</span></div>`).join("") || '<p class="empty">Steps appear here as the workflow runs.</p>');
  update(root, "[data-run-workers]", Object.values(run.agents).map((worker, index) => `<div class="worker-row"><div><strong>${escape(worker.key)}${worker.attempt > 1 ? ` · ${worker.attempt}` : ""}</strong><div><span class="state-pill" data-state="${escape(worker.status)}">${escape(worker.status)}</span></div>${worker.maxToolCalls ? `<small class="muted">${worker.toolCalls || 0} / ${worker.maxToolCalls} tool calls${worker.budgetExceeded ? " · interrupted at hard limit" : ""}</small>` : ""}${worker.cwd ? `<p class="worker-directory" title="Working directory">${escape(worker.cwd)}</p>` : ""}${worker.prompt ? `<details data-detail="worker-${index}"><summary>Task description</summary><p>${escape(worker.prompt)}</p></details>` : ""}${worker.error ? `<p>${escape(worker.error)}</p>` : ""}</div><button data-worker="${escape(worker.threadId)}" data-worker-label="${escape(worker.key)}">Open conversation ${icon("arrow")}</button></div>`).join("") || '<p class="empty">This workflow has not created agents.</p>');
  update(root, "[data-output-summary]", Object.keys(run.outputs).length ? `<div class="output-keys">${Object.keys(run.outputs).map(key => `<span>${icon("file")}${escape(key)}</span>`).join("")}</div>` : '<p class="empty">Published results appear as the work progresses.</p>');
  fillDetails(root);
  if (changedRun) {
    const saved = viewStates.get(run.id);
    if (saved) {
      for (const detail of root.querySelectorAll("details")) if (saved.open.includes(detail.dataset.detail)) detail.open = true;
      for (const note of root.querySelectorAll("[data-review-note]")) note.value = saved.notes[note.dataset.reviewNote] || "";
      root.scrollTop = saved.scroll;
    } else root.scrollTop = 0;
  }
}

function replaceListener(root) {
  root.detailsListener?.abort();
  root.detailsListener = new AbortController();
  return root.detailsListener.signal;
}

function fillDetails(root) {
  const run = root.runData;
  if (!run) return;
  for (const key of ["outputs", "state", "events"]) {
    const detail = root.querySelector(`details[data-detail="${key}"]`);
    if (!detail?.open) continue;
    const target = detail.querySelector("pre");
    const value = key === "outputs" ? printable(run.outputs) : key === "state" ? printable(run) : root.runEvents.filter(event => event.type !== "agent.event").slice(-80).map(event => JSON.stringify(event, null, 2)).join("\n\n");
    if (target.textContent !== value) target.textContent = value;
  }
}
