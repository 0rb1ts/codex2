export const escape = value => String(value ?? "").replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
export const printable = value => typeof value === "string" ? value : value === undefined ? "No data yet." : JSON.stringify(value, null, 2);

export function renderPanels(root, ui, { outputs = {}, events = [], preview = false, busy = false, canEvent = false, canControl = false, onRun, onEvent, onControl } = {}) {
  const primary = ui.panels.find(panel => panel.type === "document") || ui.panels.find(panel => panel.type === "table") || ui.panels.find(panel => panel.type === "cards");
  const existing = new Map([...root.querySelectorAll(".app-card[data-panel]")].map(element => [element.dataset.panel, element]));
  const groups = Object.fromEntries(["summary", "content", "configuration"].map(name => {
    let group = root.querySelector(`[data-panel-group="${name}"]`);
    if (!group) {
      group = document.createElement("div");
      group.className = "application-panel-group";
      group.dataset.panelGroup = name;
      root.append(group);
    }
    return [name, group];
  }));
  root.dataset.hasPrimary = String(Boolean(primary));
  root.dataset.hasForm = String(ui.panels.some(panel => panel.type === "form"));
  root.dataset.hasSummary = String(ui.panels.some(panel => panel.type === "metrics"));
  const groupOrder = new Map();
  for (const panel of ui.panels) {
    let element = existing.get(panel.id);
    const signature = JSON.stringify(panel);
    if (element && element.dataset.signature !== signature) { element.remove(); element = null; }
    if (!element) {
      element = document.createElement("section");
      element.className = `app-card component-${panel.type}`;
      element.dataset.panel = panel.id;
      element.dataset.type = panel.type;
      element.dataset.primary = String(panel.id === primary?.id);
      element.dataset.signature = signature;
      element.innerHTML = `<header><div><span class="component-label">${escape(panel.type === "form" ? panel.mode === "custom" ? "CUSTOM" : panel.mode === "event" ? "EVENT INPUT" : panel.mode === "control" ? "RUNTIME CONTROLS" : "RUN CONFIGURATION" : { document: "DOCUMENT", table: "DATA", cards: "CANDIDATES", metrics: "AT A GLANCE", logs: "EXECUTION LOG" }[panel.type])}</span><h2>${escape(panel.title)}</h2></div>${["document", "table", "cards"].includes(panel.type) ? `<button type="button" class="icon-button panel-copy" title="Copy ${escape(panel.title)}" aria-label="Copy ${escape(panel.title)}">${icon("copy")}</button>` : ""}</header><div class="component-body"></div>`;
      const copy = element.querySelector(".panel-copy");
      if (copy) copy.onclick = async () => {
        try { await navigator.clipboard.writeText(printable(element.panelValue)); copy.title = "Copied"; }
        catch { copy.title = "Could not copy. Select the content to copy manually."; }
      };
    }
    const group = groups[panel.type === "metrics" ? "summary" : panel.type === "form" ? "configuration" : "content"];
    const index = groupOrder.get(group) || 0;
    if (group.children[index] !== element) group.insertBefore(element, group.children[index] || null);
    groupOrder.set(group, index + 1);
    existing.delete(panel.id);
    const content = element.querySelector(".component-body");
    const value = (preview ? ui.preview || {} : outputs)[panel.source || panel.id];
    element.panelValue = value;
    element.dataset.primary = String(panel.id === primary?.id);
    if (panel.type === "form") {
      const eventMode = panel.mode === "event";
      const controlMode = panel.mode === "control";
      if (!content.firstChild) {
        content.innerHTML = `<form class="workflow-form"><details class="run-configuration"><summary>${controlMode ? "Runtime controls" : eventMode ? "Event input" : "Run settings"}<span>${panel.fields.length} ${panel.fields.length === 1 ? "parameter" : "parameters"}</span></summary><div class="workflow-fields">${panel.fields.map(field => field.type === "checkbox" ? `<label class="checkbox-field"><input name="${escape(field.name)}" type="checkbox" ${field.value ? "checked" : ""}><span>${escape(field.label || field.name)}</span></label>` : `<label>${escape(field.label || field.name)}${field.type === "textarea" ? `<textarea name="${escape(field.name)}" rows="4">${escape(field.value || "")}</textarea>` : `<input name="${escape(field.name)}" type="${escape(field.type)}" value="${escape(field.value ?? "")}">`}</label>`).join("")}</div></details><footer><span>${preview ? "Preview only · no execution" : controlMode ? "Persist for the selected instance; applied live when running" : eventMode ? "Queue for the selected persistent instance" : "Start a new run with these settings"}</span><button class="primary" type="submit">${icon(controlMode ? "sliders" : eventMode ? "send" : "play")}${escape(panel.submitLabel || (controlMode ? "Apply controls" : eventMode ? "Send event" : "Run"))}</button></footer></form>`;
        const settings = content.querySelector("details");
        settings.querySelector("summary").addEventListener("click", () => { settings.dataset.userToggled = "true"; });
        settings.querySelector(".workflow-fields").addEventListener("focusin", () => { settings.dataset.userToggled = "true"; });
        content.querySelector("form").addEventListener("submit", event => {
          event.preventDefault();
          const input = {};
          for (const field of panel.fields) {
            const control = event.target.elements.namedItem(field.name);
            input[field.name] = field.type === "checkbox" ? control.checked : field.type === "number" ? control.value === "" ? null : Number(control.value) : control.value;
          }
          if (controlMode) onControl?.(input, panel);
          else if (eventMode) onEvent?.(input, panel);
          else onRun?.(input, panel.action || null);
        });
      }
      const settings = content.querySelector("details");
      if (!settings.dataset.userToggled) {
        const narrow = (root.closest("main")?.clientWidth || root.clientWidth) <= 720;
        const mainValue = primary && (preview ? ui.preview || {} : outputs)[primary.source || primary.id];
        settings.open = !narrow || mainValue == null || mainValue === "";
      }
      content.querySelector("button[type=submit]").disabled = preview || (controlMode ? !canControl : eventMode ? !canEvent : busy);
      continue;
    }
    const payload = panel.type === "logs" ? events.slice(-80) : value;
    const renderedSignature = JSON.stringify(payload) ?? "undefined";
    if (content.dataset.value === renderedSignature) continue;
    content.dataset.value = renderedSignature;
    if (panel.type === "cards") {
      const rows = Array.isArray(value) ? value : [];
      const titleKey = panel.titleKey || "title";
      const statusKey = panel.statusKey || "status";
      const detailKey = panel.detailKey || "summary";
      const columns = panel.columns || [];
      content.innerHTML = rows.length ? `<div class="candidate-grid">${rows.slice(0, 100).map(row => {
        const item = row && typeof row === "object" ? row : { value: row };
        const title = item[titleKey] ?? item.name ?? item.id ?? "Item";
        const status = item[statusKey] ?? item.state ?? "";
        const detail = item[detailKey] ?? item.description ?? "";
        return `<article class="candidate-card"><header><strong>${escape(printable(title))}</strong>${status ? `<span class="candidate-status" data-state="${escape(String(status).toLowerCase())}">${escape(printable(status))}</span>` : ""}</header>${detail ? `<p>${escape(printable(detail))}</p>` : ""}${columns.length ? `<dl>${columns.map(column => `<div><dt>${escape(column)}</dt><dd>${escape(printable(item[column]))}</dd></div>`).join("")}</dl>` : ""}</article>`;
      }).join("")}</div>${rows.length > 100 ? `<p class="muted">Showing 100 of ${rows.length} candidates. Full data is available in the run record.</p>` : ""}` : '<p class="empty">No candidates yet.</p>';
    } else if (panel.type === "table") {
      const rows = Array.isArray(value) ? value : [];
      const columns = panel.columns || [...new Set(rows.slice(0, 20).flatMap(row => row && typeof row === "object" ? Object.keys(row) : ["value"]))].slice(0, 12);
      content.innerHTML = rows.length ? `<div class="table-scroll"><table><thead><tr>${columns.map(column => `<th>${escape(column)}</th>`).join("")}</tr></thead><tbody>${rows.slice(0, 100).map(row => `<tr>${columns.map(column => `<td>${escape(printable(typeof row === "object" && row !== null ? row[column] : row))}</td>`).join("")}</tr>`).join("")}</tbody></table></div>${rows.length > 100 ? `<p class="muted">Showing 100 of ${rows.length} rows. Full data is available in the run record.</p>` : ""}` : '<p class="empty">No rows yet.</p>';
    } else if (panel.type === "metrics") {
      content.innerHTML = value && typeof value === "object" ? `<dl class="metrics">${Object.entries(value).map(([label, metric]) => {
        const text = printable(metric);
        const description = typeof metric === "object" || text.length > 24 || text.includes("\n");
        return `<div${description ? ' class="metric-detail"' : ""}><dt>${escape(label)}</dt><dd${description ? ' class="metric-description"' : text.length > 12 ? ' class="metric-value-text"' : ""}>${escape(text)}</dd></div>`;
      }).join("")}</dl>` : '<p class="empty">No metrics yet.</p>';
    } else if (panel.type === "logs") {
      const visible = events.filter(event => event.type !== "agent.event").slice(-80);
      content.innerHTML = visible.length ? `<ol class="activity-list">${visible.map(event => `<li><time>${escape(event.time?.slice(11, 19) || "")}</time><span><strong>${escape(event.type)}</strong>${escape(event.text || event.key || event.error || "")}</span></li>`).join("")}</ol>` : '<p class="empty">Execution activity appears here.</p>';
    } else if (value === undefined || value === null || value === "") {
      content.innerHTML = '<div class="panel-empty"><span>Nothing published yet</span><p>Results appear here as the workflow progresses.</p></div>';
    } else if (typeof value === "string") {
      if (!content.querySelector(".document-content")) content.innerHTML = '<article class="document-content"></article>';
      renderMarkdown(content.querySelector(".document-content"), value);
    } else {
      content.innerHTML = `<pre class="document-text">${escape(printable(value))}</pre>`;
    }
  }
  for (const element of existing.values()) element.remove();
}
import { renderMarkdown } from "./markdown.js";
import { icon } from "./icons.js";
