window.CodexDiff = (() => {
  const escape = (value = "") => String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
  const icon = name => `<svg class="ui-icon" aria-hidden="true"><use href="#icon-${name}" /></svg>`;
  const cache = new WeakMap();
  let lastPatch = null;
  let lastPatchFiles = [];

  function describe(change) {
    if (cache.has(change)) return cache.get(change);
    const kind = typeof change.kind === "string" ? change.kind : change.kind?.type || "update";
    const movePath = change.kind?.move_path || change.kind?.movePath || null;
    const path = change.path || "File";
    let raw = change.diff || "";
    let patches = [];
    let unavailable = false;
    if (kind === "add" || kind === "delete") {
      raw = CodexMarkdown.createTwoFilesPatch(kind === "add" ? "/dev/null" : path,
        kind === "delete" ? "/dev/null" : path, kind === "add" ? "" : raw, kind === "delete" ? "" : raw);
    }
    const suffix = movePath ? `\n\nMoved to: ${movePath}` : "";
    const patchText = suffix && raw.endsWith(suffix) ? raw.slice(0, -suffix.length) : raw;
    try { patches = CodexMarkdown.parsePatch(patchText); }
    catch { unavailable = true; }
    const hunks = patches.flatMap(patch => patch.hunks || []);
    const added = hunks.reduce((count, hunk) => count + hunk.lines.filter(line => line.startsWith("+")).length, 0);
    const removed = hunks.reduce((count, hunk) => count + hunk.lines.filter(line => line.startsWith("-")).length, 0);
    const result = { path, movePath, kind, raw, hunks, added, removed, unavailable: unavailable || (!hunks.length && Boolean(patchText.trim()) && !["add", "delete"].includes(kind)) };
    cache.set(change, result);
    return result;
  }

  function fromItem(entry) {
    return (entry.item.changes || []).map((change, index) => ({ ...describe(change),
      id: `${entry.item.id}:${index}`, status: entry.item.status, itemId: entry.item.id, index, turnId: entry.turnId }));
  }

  function parseAggregate(raw) {
    if (!raw) return [];
    try {
      const patches = CodexMarkdown.parsePatch(raw);
      if (patches.length && patches.every(patch => (patch.oldFileName || patch.newFileName) && patch.hunks?.length)) {
        return patches.map((patch, index) => {
          const added = patch.oldFileName === "/dev/null";
          const deleted = patch.newFileName === "/dev/null";
          const oldPath = (patch.oldFileName || "").replace(/^a\//, "");
          const newPath = (patch.newFileName || "").replace(/^b\//, "");
          const data = describe({ path: deleted ? oldPath : newPath, kind: { type: "update" }, diff: CodexMarkdown.formatPatch(patch) });
          return { ...data, id: `aggregate:${index}`, index, aggregate: true,
            kind: added ? "add" : deleted ? "delete" : "update", movePath: !added && !deleted && oldPath !== newPath ? newPath : null,
            path: !added && !deleted && oldPath !== newPath ? oldPath : data.path };
        });
      }
    } catch {}
    return [{ ...describe({ path: "Latest turn diff", diff: raw }), id: "aggregate:raw", aggregate: true, index: 0 }];
  }

  function fromPatch(raw) {
    if (raw !== lastPatch) { lastPatch = raw; lastPatchFiles = parseAggregate(raw); }
    return lastPatchFiles;
  }

  function counts(file) {
    if (file.unavailable) return "";
    return `<span class="change-counts"><span class="change-added">+${file.added}</span><span class="change-removed">-${file.removed}</span></span>`;
  }

  function kindLabel(file) {
    return file.movePath ? "Renamed" : ({ add: "Added", delete: "Deleted", update: "Modified" })[file.kind] || file.kind;
  }

  function link(file) {
    const source = file.aggregate ? 'data-diff-aggregate="true"' : `data-change-item="${escape(file.itemId)}"`;
    return `<button type="button" class="change-detail-link" ${source} data-change-index="${file.index}" title="View diff: ${escape(file.path)}" aria-label="View diff: ${escape(file.path)}">${icon("file")}<span class="change-detail-path">${escape(file.path)}${file.movePath ? `<small>to ${escape(file.movePath)}</small>` : ""}</span><span class="change-kind">${escape(kindLabel(file))}</span>${counts(file)}${icon("chevron-right")}</button>`;
  }

  function rows(hunk) {
    let oldLine = hunk.oldStart;
    let newLine = hunk.newStart;
    return hunk.lines.map(line => {
      const marker = line[0];
      return { kind: marker === "+" ? "added" : marker === "-" ? "removed" : marker === " " ? "context" : "note",
        oldLine: marker === " " || marker === "-" ? oldLine++ : "",
        newLine: marker === " " || marker === "+" ? newLine++ : "",
        marker: marker === "\\" ? "" : marker, text: marker === "\\" ? line : line.slice(1) };
    });
  }

  function table(file, mode) {
    const split = mode === "split";
    const cell = (line, side) => `<td class="diff-number">${line?.[side === "old" ? "oldLine" : "newLine"] ?? ""}</td><td class="diff-code ${line?.kind || "empty"}">${line ? `<span class="diff-marker">${escape(line.marker)}</span><code>${escape(line.text)}</code>` : ""}</td>`;
    let body = "";
    file.hunks.forEach((hunk, index) => {
      body += `<tr class="diff-hunk" data-hunk="${index}"><td colspan="4">${escape(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`)}</td></tr>`;
      const changes = rows(hunk);
      if (!split) {
        body += changes.map(line => `<tr class="${line.kind}"><td class="diff-number">${line.oldLine}</td><td class="diff-number">${line.newLine}</td><td class="diff-marker">${escape(line.marker)}</td><td class="diff-code"><code>${escape(line.text)}</code></td></tr>`).join("");
      } else {
        let removed = [], added = [];
        const flush = () => {
          for (let i = 0; i < Math.max(removed.length, added.length); i++) body += `<tr>${cell(removed[i], "old")}${cell(added[i], "new")}</tr>`;
          removed = []; added = [];
        };
        for (const line of changes) {
          if (line.kind === "removed") removed.push(line);
          else if (line.kind === "added") added.push(line);
          else {
            flush();
            body += line.kind === "note" ? `<tr class="note"><td colspan="4">${escape(line.text)}</td></tr>` : `<tr>${cell(line, "old")}${cell(line, "new")}</tr>`;
          }
        }
        flush();
      }
    });
    return `<table class="file-diff-table ${split ? "split" : "unified"}"><colgroup>${split ? '<col class="number-column"><col><col class="number-column"><col>' : '<col class="number-column"><col class="number-column"><col class="marker-column"><col>'}</colgroup><thead><tr>${split ? '<th colspan="2">Before</th><th colspan="2">After</th>' : '<th>Old</th><th>New</th><th></th><th>Changes</th>'}</tr></thead><tbody>${body}</tbody></table>`;
  }

  function open(getFiles, initialIndex = 0, notify = () => {}) {
    let files = getFiles();
    if (!files.length) { notify("No file changes available", "error"); return; }
    let selected = Math.min(initialIndex, files.length - 1);
    let mode = "unified";
    let hunkIndex = 0;
    const dialog = document.createElement("dialog");
    dialog.className = "modal-dialog diff-dialog";
    dialog.setAttribute("aria-labelledby", "file-diff-title");
    dialog.innerHTML = `<div class="file-diff-header"><h2 id="file-diff-title">File changes</h2><span class="file-diff-feedback" role="status" aria-live="polite"></span><button class="icon-button" data-diff-close title="Close diff" aria-label="Close diff">${icon("close")}</button></div>
      <div class="file-diff-controls"><select id="diff-file-select" aria-label="Changed file"></select><div class="diff-modes" role="group" aria-label="Diff view">${["unified", "split", "raw"].map(value => `<button type="button" data-diff-mode="${value}" aria-pressed="${value === mode}">${value[0].toUpperCase() + value.slice(1)}</button>`).join("")}</div><label class="diff-wrap-control"><input id="diff-wrap" type="checkbox" ${innerWidth < 760 ? "checked" : ""}>Wrap</label><div class="diff-commands"><button class="icon-button" data-diff-refresh title="Refresh changes" aria-label="Refresh changes">${icon("refresh")}</button><button class="icon-button" data-diff-copy title="Copy diff" aria-label="Copy diff">${icon("copy")}</button><button class="icon-button" data-diff-download title="Download patch" aria-label="Download patch">${icon("download")}</button></div></div>
      <div class="file-diff-meta"><div class="file-diff-path"></div><span class="file-diff-kind"></span><span class="file-diff-status"></span><span class="file-diff-counts"></span><div class="diff-hunk-nav"><button class="icon-button" data-diff-prev title="Previous change" aria-label="Previous change">${icon("chevron-left")}</button><span class="diff-hunk-position"></span><button class="icon-button" data-diff-next title="Next change" aria-label="Next change">${icon("chevron-right")}</button></div></div><div class="file-diff-body" tabindex="0" aria-label="File diff"></div>`;
    const select = dialog.querySelector("#diff-file-select");
    const body = dialog.querySelector(".file-diff-body");
    const feedback = message => { dialog.querySelector(".file-diff-feedback").textContent = message; };
    const updateNav = () => {
      const total = mode === "raw" ? 0 : files[selected].hunks.length;
      dialog.querySelector(".diff-hunk-position").textContent = total ? `${hunkIndex + 1} / ${total}` : "";
      dialog.querySelector("[data-diff-prev]").disabled = !total || hunkIndex === 0;
      dialog.querySelector("[data-diff-next]").disabled = !total || hunkIndex >= total - 1;
    };
    const draw = () => {
      const file = files[selected];
      feedback("");
      select.innerHTML = files.map((entry, index) => `<option value="${index}">${escape(entry.path)}</option>`).join("");
      select.value = String(selected);
      dialog.querySelector(".file-diff-path").textContent = file.movePath ? `${file.path} -> ${file.movePath}` : file.path;
      dialog.querySelector(".file-diff-kind").textContent = kindLabel(file);
      dialog.querySelector(".file-diff-status").textContent = ({ inProgress: "In progress", failed: "Failed", declined: "Declined", completed: "Applied" })[file.status] || "";
      dialog.querySelector(".file-diff-counts").innerHTML = counts(file);
      dialog.querySelectorAll("[data-diff-mode]").forEach(button => button.setAttribute("aria-pressed", String(button.dataset.diffMode === mode)));
      body.classList.toggle("wrap", dialog.querySelector("#diff-wrap").checked);
      body.innerHTML = mode === "raw" || file.unavailable
        ? `${file.unavailable && mode !== "raw" ? '<p class="diff-unavailable">Structured diff unavailable. Original content:</p>' : ""}<pre class="raw-file-diff">${escape(file.raw)}</pre>`
        : file.hunks.length ? table(file, mode) : `<p class="diff-unavailable">${file.kind === "update" && !file.movePath ? "No diff content available" : "No textual changes"}</p>`;
      body.scrollTop = 0; body.scrollLeft = 0;
      hunkIndex = 0; updateNav();
    };
    select.addEventListener("change", () => { selected = Number(select.value); draw(); });
    dialog.querySelector("#diff-wrap").addEventListener("change", event => body.classList.toggle("wrap", event.target.checked));
    body.addEventListener("scroll", () => {
      const top = body.getBoundingClientRect().top;
      const headings = [...body.querySelectorAll("[data-hunk]")];
      const bottom = body.scrollHeight > body.clientHeight && body.scrollHeight - body.clientHeight - body.scrollTop <= 2;
      hunkIndex = bottom ? Math.max(0, headings.length - 1) : Math.max(0, headings.findLastIndex(node => node.getBoundingClientRect().top <= top + 40));
      updateNav();
    }, { passive: true });
    dialog.addEventListener("click", async event => {
      if (event.target === dialog || event.target.closest("[data-diff-close]")) { dialog.close(); return; }
      const button = event.target.closest("button");
      if (!button) return;
      if (button.dataset.diffMode) { mode = button.dataset.diffMode; draw(); }
      if (button.hasAttribute("data-diff-refresh")) {
        const id = files[selected].id;
        const next = getFiles();
        if (!next.length) { feedback("These changes are no longer available"); return; }
        files = next;
        selected = Math.max(0, files.findIndex(file => file.id === id));
        draw();
      }
      if (button.hasAttribute("data-diff-copy")) {
        try { await navigator.clipboard.writeText(files[selected].raw); feedback("Diff copied"); }
        catch { feedback("Could not copy diff"); }
      }
      if (button.hasAttribute("data-diff-download")) {
        const url = URL.createObjectURL(new Blob([files[selected].raw], { type: "text/plain;charset=utf-8" }));
        const link = document.createElement("a");
        link.href = url; link.download = `${files[selected].path.split(/[\\/]/).at(-1) || "changes"}.patch`;
        link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      if (button.hasAttribute("data-diff-prev") || button.hasAttribute("data-diff-next")) {
        hunkIndex += button.hasAttribute("data-diff-prev") ? -1 : 1;
        const target = body.querySelector(`[data-hunk="${hunkIndex}"]`);
        if (target) body.scrollTop += target.getBoundingClientRect().top - body.getBoundingClientRect().top - 28;
        updateNav();
      }
    });
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    document.querySelector("#modal-root").append(dialog);
    draw(); dialog.showModal();
    select.focus();
    return dialog;
  }

  return { fromItem, fromPatch, link, open };
})();
