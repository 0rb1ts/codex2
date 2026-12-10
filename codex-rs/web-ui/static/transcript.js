/* Message presentation and reading state are independent of the app-server transport. */
window.CodexTranscript = (() => {
  const escape = (value = "") => String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[char]));
  const symbol = (name) => `<svg class="ui-icon" aria-hidden="true"><use href="#icon-${name}" /></svg>`;
  const json = (value) => typeof value === "string" ? value : JSON.stringify(value ?? {}, null, 2);
  const textParts = (parts) => (Array.isArray(parts) ? parts : []).filter((part) => typeof part === "string").join("\n\n");
  const key = (entry) => entry.item.clientId || entry.item.id;
  const mathCache = new Map();
  let mathOptions = { inlineCode: false, codeBlocks: false };
  let renderingRevision = 0;

  function setMathOptions(options) {
    const next = { inlineCode: options.inlineCode === true, codeBlocks: options.codeBlocks === true };
    if (next.inlineCode === mathOptions.inlineCode && next.codeBlocks === mathOptions.codeBlocks) return;
    mathOptions = next;
    renderingRevision++;
  }

  function mathHTML(source, display, original) {
    const cacheKey = JSON.stringify([source, display, original]);
    if (mathCache.has(cacheKey)) return mathCache.get(cacheKey);
    let html;
    try {
      if (source.length > 16000) throw new Error("Formula too long");
      html = CodexMarkdown.katex.renderToString(source, {
        displayMode: display, output: "htmlAndMathml", throwOnError: true,
        trust: false, strict: "ignore", maxExpand: 1000, maxSize: 20,
      });
    } catch {
      return `<span class="chat-math-error">${escape(original)}</span>`;
    }
    if (mathCache.size >= 100) mathCache.delete(mathCache.keys().next().value);
    mathCache.set(cacheKey, html);
    return html;
  }

  function delimitedMath(source, display) {
    const delimiters = display ? [["$$", "$$"], ["\\[", "\\]"]] : [["\\(", "\\)"], ["$", "$"]];
    for (const [open, close] of delimiters) {
      if (!source.startsWith(open) || (!display && source.startsWith("$$"))) continue;
      if (open === "$" && /\s/.test(source[1] || " ")) continue;
      let end = open.length;
      while ((end = source.indexOf(close, end)) !== -1) {
        let escapes = 0;
        for (let index = end - 1; index >= 0 && source[index] === "\\"; index--) escapes++;
        if (escapes % 2) { end += close.length; continue; }
        const body = source.slice(open.length, end);
        if (!body.trim() || (!display && body.includes("\n"))) return;
        if (open === "$" && (/\s/.test(body.at(-1)) || /\d/.test(source[end + 1] || ""))) { end++; continue; }
        return { raw: source.slice(0, end + close.length), text: body, display };
      }
    }
  }

  function codeMath(source, display, latex = false) {
    const raw = source.trim();
    if (!raw || raw.length > 16000) return;
    const delimited = delimitedMath(raw, true) || delimitedMath(raw, false);
    let text = raw;
    if (delimited?.raw === raw) text = delimited.text;
    else if (!latex && !raw.startsWith("\\")) {
      if (!/[_^Α-ω∑∏∫]/u.test(raw)
        || !/^[\sA-Za-z0-9Α-ω∑∏∫∞·×÷≤≥≠~{}\[\]()<>=+*/|.,:;_^!%\-]+$/u.test(raw)
        || /(?:==|=>|\*\*|\/\/|\.\w|\w\.\D|\(\s*\))/.test(raw)) return;
      const functions = new Set(["log", "ln", "exp", "sin", "cos", "tan", "lim", "max", "min", "argmax", "argmin", "Pr", "Var", "Cov", "KL"]);
      const identifiers = new Set();
      for (const line of raw.split(/\r?\n/)) {
        const expression = line.replace(/[_^](?:\{[^{}]*\}|<?[A-Za-z0-9Α-ω]+(?:_[A-Za-z0-9Α-ω]+)*)/gu, "");
        for (const match of expression.matchAll(/[A-Za-z]+/g)) {
          const word = match[0];
          if (word.length === 1 || functions.has(word)) continue;
          if (!/[=+*/~|<>≤≥≠()Α-ω∑∏∫]/u.test(line)
            || !/(?:^|[=+*/|,(<>≤≥≠~\-])[ \t]*$/.test(expression.slice(0, match.index))
            || !/^[ \t]*(?:[=+*/|,)<>≤≥≠~\-]|$)/.test(expression.slice(match.index + word.length))) return;
          identifiers.add(word);
        }
      }
      const symbols = {
        α: "\\alpha", β: "\\beta", γ: "\\gamma", δ: "\\delta", ε: "\\varepsilon", ζ: "\\zeta",
        η: "\\eta", θ: "\\theta", κ: "\\kappa", λ: "\\lambda", μ: "\\mu", ν: "\\nu", ξ: "\\xi",
        π: "\\pi", ρ: "\\rho", σ: "\\sigma", τ: "\\tau", υ: "\\upsilon", φ: "\\varphi", χ: "\\chi", ψ: "\\psi", ω: "\\omega",
        Γ: "\\Gamma", Δ: "\\Delta", Θ: "\\Theta", Λ: "\\Lambda", Ξ: "\\Xi", Π: "\\prod", Σ: "\\sum", Φ: "\\Phi", Ψ: "\\Psi", Ω: "\\Omega",
        "∑": "\\sum", "∏": "\\prod", "∫": "\\int", "∞": "\\infty", "·": "\\cdot", "×": "\\times", "÷": "\\div", "≤": "\\le", "≥": "\\ge", "≠": "\\ne", "~": "\\sim",
      };
      text = raw.replace(/([_^])(<?[A-Za-z0-9Α-ω]+(?:_[A-Za-z0-9Α-ω]+)*)/gu, "$1{$2}")
        .replace(/[A-Za-z]{2,}/g, word => functions.has(word) ? `\\operatorname{${word}}` : identifiers.has(word) ? `\\mathrm{${word}}` : word)
        .replace(/[^\x00-\x7F]|~/gu, char => `${symbols[char] || char} `);
      if (display && text.includes("\n")) {
        const equations = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => {
          let depth = 0;
          for (let index = 0; index < line.length; index++) {
            const char = line[index];
            if ("([{".includes(char)) depth++;
            else if (")]}".includes(char)) depth--;
            else if (char === "=" && depth === 0) return `${line.slice(0, index)}&${line.slice(index)}`;
          }
          return null;
        });
        if (equations.length > 1 && equations.every(Boolean)) text = `\\begin{aligned}${equations.join(" \\\\ ")}\\end{aligned}`;
      }
    }
    const token = { text, display, raw: source };
    if (!mathHTML(text, display, source).startsWith('<span class="chat-math-error">')) return token;
  }

  function markdown(text) {
    const formulas = [];
    const marker = crypto.randomUUID();
    const placeholder = (token) => {
      const index = formulas.push(token) - 1;
      return `<span data-chat-math="${marker}-${index}"></span>`;
    };
    const parser = new CodexMarkdown.Marked({
      renderer: {
        codespan(token) {
          if (!mathOptions.inlineCode) return false;
          const formula = codeMath(token.text, false);
          return formula ? placeholder(formula) : false;
        },
      },
      extensions: [
      {
        name: "displayMath", level: "block",
        start: source => source.search(/(?:^|\n)(?:\$\$|\\\[)/),
        tokenizer(source) {
          const token = delimitedMath(source, true);
          if (token) return { type: "displayMath", ...token };
        },
        renderer: placeholder,
      },
      {
        name: "inlineMath", level: "inline",
        start: source => source.search(/\$|\\\(/),
        tokenizer(source) {
          const token = delimitedMath(source, true) || delimitedMath(source, false);
          if (token) return { type: "inlineMath", ...token };
        },
        renderer: placeholder,
      },
    ] });
    const html = parser.parse(String(text || ""), { async: false, gfm: true, breaks: false });
    const clean = CodexMarkdown.DOMPurify.sanitize(html, {
      USE_PROFILES: { html: true },
      FORBID_TAGS: ["style", "form", "input", "button", "iframe"],
      FORBID_ATTR: ["style", "id", "name"],
    });
    if (!formulas.length) return clean;
    const fragment = document.createElement("template");
    fragment.innerHTML = clean;
    for (const node of fragment.content.querySelectorAll("[data-chat-math]")) {
      const value = node.dataset.chatMath;
      if (!value.startsWith(`${marker}-`)) continue;
      const token = formulas[Number(value.slice(marker.length + 1))];
      if (!token) continue;
      node.removeAttribute("data-chat-math");
      node.className = `chat-math${token.display ? " chat-math-display" : ""}`;
      node.innerHTML = mathHTML(token.text, token.display, token.raw);
    }
    return fragment.innerHTML;
  }

  function updateCodePreview(block, enabled) {
    const pre = block.querySelector("pre");
    const button = block.querySelector("[data-math-preview]");
    if (!pre || !button) return;
    let preview = block.querySelector(".chat-code-preview");
    if (enabled) {
      if (!preview) {
        preview = document.createElement("div");
        preview.className = "chat-code-preview";
        block.append(preview);
      }
      const language = pre.querySelector("code")?.className.match(/(?:^|\s)language-(\S+)/)?.[1] || "";
      const formula = codeMath((pre.querySelector("code") || pre).textContent, true, /^(?:math|latex|tex)$/i.test(language));
      preview.replaceChildren();
      if (formula) {
        const content = document.createElement("div");
        content.className = "chat-math chat-math-display";
        content.innerHTML = mathHTML(formula.text, true, formula.raw);
        preview.append(content);
      } else {
        const notice = document.createElement("p");
        notice.className = "chat-preview-notice";
        notice.textContent = "Cannot reliably preview this block as a formula. The source is shown unchanged.";
        preview.append(notice);
      }
      pre.hidden = Boolean(formula);
    } else pre.hidden = false;
    if (preview) preview.hidden = !enabled;
    button.setAttribute("aria-pressed", String(enabled));
    button.textContent = enabled ? "Source" : "Formula preview";
    button.title = enabled ? "Show source" : "Preview as a formula (best effort)";
    button.setAttribute("aria-label", enabled ? "Show source" : "Formula preview");
  }

  function reasoningHeader(item) {
    return textParts(item?.summary).split("\n").reverse().map((line) => line.trim())
      .find((line) => line && !line.startsWith("<!--"))?.replace(/^#+\s*/, "").replace(/\*\*/g, "").slice(0, 180) || "";
  }

  function duration(ms) {
    if (!Number.isFinite(ms)) return "";
    const seconds = Math.max(0, Math.floor(ms / 1000));
    return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`;
  }

  function contentText(value) {
    if (typeof value === "string") return value;
    if (Array.isArray(value)) return value.map(contentText).filter(Boolean).join("\n");
    if (!value) return "";
    if (value.type === "image" || value.type === "inputImage") return "[Image]";
    if (typeof value.text === "string") return value.text;
    if (value.content) return contentText(value.content);
    if (value.message) return String(value.message);
    return json(value);
  }

  function itemState(entry) {
    const item = entry.item;
    if (entry.pending) return "Sending";
    if (entry.failed || item.status === "failed" || item.error || item.success === false || (item.exitCode != null && item.exitCode !== 0)) return "Failed";
    if (item.status === "declined") return "Declined";
    if (entry.interrupted) return "Interrupted";
    if (entry.live || item.status === "inProgress") return "Running";
    return "Completed";
  }

  function tool(entry, title, iconName, body, output = "") {
    const status = entry.activityState || itemState(entry);
    return `<article class="chat-tool" data-status="${status.toLowerCase()}">
      <details class="chat-tool-details" data-disclosure="tool">
        <summary><span class="chat-tool-icon">${symbol(iconName)}</span><span class="chat-tool-title">${escape(title)}</span><span class="chat-tool-state">${escape(status)}</span><span class="chat-tool-duration">${duration(entry.item.durationMs)}</span>${symbol("chevron-right")}</summary>
        <div class="chat-tool-body">${body}${output ? `<pre class="chat-output">${escape(output)}</pre>` : ""}</div>
      </details>
    </article>`;
  }

  function render(entry, options = {}) {
    const item = entry.item;
    switch (item.type) {
      case "userMessage": {
        const text = (item.content || []).filter((part) => part.type === "text").map((part) => part.text).join("\n");
        const images = (item.content || []).filter((part) => part.type === "image" && /^data:image\/(png|jpe?g|gif|webp);base64,/i.test(part.url || ""))
          .map((part) => `<img class="chat-image" src="${escape(part.url)}" alt="Attached image" />`).join("");
        return `<article class="chat-user${entry.steer ? " chat-steer" : ""}"><div class="chat-message-label">${String(item.clientId || "").startsWith("supervisor-") ? "Supervisor" : "You"}${entry.steer ? "<span>Added during turn</span>" : ""}${entry.failed ? '<span class="chat-error">Not sent</span>' : entry.pending ? '<span>Sending</span>' : ""}</div><div class="chat-user-body markdown-body"><span class="chat-user-text">${escape(text)}</span>${images}</div></article>`;
      }
      case "agentMessage":
        if (!item.text) return "";
        return `<article class="chat-assistant ${item.phase === "commentary" ? "chat-commentary" : ""}"><div class="chat-message-label">Codex${entry.live ? '<span class="chat-writing">Writing</span>' : entry.interrupted ? '<span>Interrupted</span>' : ""}</div><div class="markdown-body">${markdown(item.text)}</div></article>`;
      case "reasoning": {
        const summary = textParts(item.summary);
        if (!summary.trim()) return "";
        return `<article class="chat-reasoning"><div class="chat-message-label">${entry.live ? "Thinking" : "Reasoning summary"}</div><div class="markdown-body">${markdown(summary)}</div></article>`;
      }
      case "commandExecution": {
        const actions = item.commandActions || [];
        const action = actions.length === 1 ? actions[0] : null;
        const titles = { read: "Read", listFiles: "List", search: "Search" };
        const title = action && titles[action.type] ? `${titles[action.type]} ${action.name || action.path || action.query || item.command}` : item.command || "Command";
        const body = `<pre class="chat-command">${escape(item.command)}</pre>${item.cwd ? `<div class="chat-tool-meta">${escape(item.cwd)}</div>` : ""}${item.exitCode != null ? `<div class="chat-tool-meta">Exit code ${escape(item.exitCode)}</div>` : ""}`;
        return tool(entry, title, "terminal", body, item.aggregatedOutput || "");
      }
      case "fileChange": {
        const changes = item.changes || [];
        const rows = CodexDiff.fromItem(entry).map(CodexDiff.link).join("");
        return tool(entry, `Changed ${changes.length} ${changes.length === 1 ? "file" : "files"}`, "file", rows, item.output || "");
      }
      case "mcpToolCall":
        return tool(entry, `${item.server} / ${item.tool}`, "tool", `<pre class="chat-command">${escape(json(item.arguments))}</pre>`, contentText(item.error || item.result));
      case "dynamicToolCall": {
        const source = item.namespace === "code_mode" && item.tool === "exec" && typeof item.arguments?.code === "string" ? item.arguments.code : json(item.arguments);
        return tool(entry, [item.namespace, item.tool].filter(Boolean).join(" / "), "tool", `<pre class="chat-command">${escape(source)}</pre>`, [contentText(item.contentItems), contentText(item.error)].filter(Boolean).join("\n\n"));
      }
      case "functionCallOutput":
        return tool(entry, [item.namespace, item.name].filter(Boolean).join(" / ") || "Tool result", "tool", "", contentText(item.output));
      case "webSearch": {
        const action = item.action || {};
        const label = action.type === "openPage" ? "Open page" : action.type === "findInPage" ? "Find in page" : "Search web";
        return tool(entry, `${label}: ${item.query || action.query || action.url || action.pattern || ""}`, "globe", `<pre class="chat-command">${escape(json(item.action || { query: item.query }))}</pre>`);
      }
      case "plan":
        return item.text ? `<article class="chat-plan"><div class="chat-message-label">Proposed plan</div><div class="markdown-body">${markdown(item.text)}</div></article>` : "";
      case "planUpdate":
        return `<article class="chat-plan"><div class="chat-message-label">Plan</div>${item.explanation ? `<p>${escape(item.explanation)}</p>` : ""}<ol class="chat-plan-steps">${(item.steps || []).map((step) => `<li data-status="${escape(step.status)}"><span class="chat-step-state">${step.status === "completed" ? "[x]" : step.status === "inProgress" ? "[>]" : "[ ]"}</span>${escape(step.step)}</li>`).join("")}</ol></article>`;
      case "collabAgentToolCall":
        return tool(entry, `Agent: ${item.tool}`, "message", `<div class="chat-tool-meta">${(item.receiverThreadIds || []).map(threadId => `<button type="button" class="agent-conversation-link" data-agent-open="${escape(threadId)}" title="Open agent conversation">Agent ${escape(threadId.slice(0, 8))}</button>`).join(" ")}</div>${item.prompt ? `<div class="markdown-body">${markdown(item.prompt)}</div>` : ""}`, Object.values(item.agentsStates || {}).map((agent) => [agent.status, agent.message].filter(Boolean).join(": ")).join("\n"));
      case "subAgentActivity": {
        const info = options.agentInfo?.(item.agentThreadId) || {};
        const prompt = item.prompt || (item.kind === "started" ? info.thread?.taskPrompt : "");
        const children = info.children || [];
        return tool({ ...entry, activityState: ({ started: "Started", interacted: "Message sent", interrupted: "Interrupted", completed: "Completed" })[item.kind] }, `Agent ${item.agentPath || item.agentThreadId}${children.length ? ` · ${children.length} ${children.length === 1 ? "subagent" : "subagents"}` : ""}`, "agents", `<div class="chat-tool-meta">${escape([item.model || info.thread?.model, item.reasoningEffort || info.thread?.reasoningEffort].filter(Boolean).join(" · "))}</div>${prompt ? `<div class="markdown-body">${markdown(prompt)}</div>` : item.kind === "started" ? '<p class="chat-tool-meta">No readable task text is available locally. Native agent messages may arrive encrypted.</p>' : ""}<button type="button" class="agent-conversation-link" data-agent-open="${escape(item.agentThreadId)}" title="Open agent conversation">Open agent conversation</button>${children.length ? `<div class="agent-activity-children">${children.map(child => `<button type="button" class="agent-conversation-link" data-agent-open="${escape(child.id)}" title="Open agent conversation">${escape(child.agentPath || child.source?.subAgent?.thread_spawn?.agent_path || child.agentNickname || child.id.slice(0, 8))}</button>`).join(" ")}</div>` : ""}`);
      }
      case "contextCompaction":
        return `<article class="chat-notice">${symbol("refresh")}<span>${entry.live ? "Compacting context" : "Context compacted"}</span></article>`;
      case "enteredReviewMode":
      case "exitedReviewMode":
        return `<article class="chat-notice"><span>${item.type === "enteredReviewMode" ? "Review started" : "Review completed"}${item.review ? `: ${escape(item.review)}` : ""}</span></article>`;
      case "imageView":
        return tool(entry, `View image: ${item.path || ""}`, "image-plus", `<code>${escape(item.path)}</code>`);
      case "imageGeneration":
        return tool(entry, "Generate image", "image-plus", `<div class="markdown-body">${markdown(item.revisedPrompt || "")}</div>`, item.savedPath || "");
      case "sleep":
        return `<article class="chat-notice"><span>${entry.live ? "Waiting" : "Wait completed"}</span></article>`;
      case "workPlaceholder":
        return `<article class="chat-work-loading" data-status="${escape(item.hydrationStatus || "idle")}"><span class="run-spinner" aria-hidden="true"></span><span>${item.hydrationStatus === "failed" ? `Activity unavailable${item.error ? `: ${escape(item.error)}` : ""}` : "Loading activity"}</span>${item.hydrationStatus === "failed" ? `<button type="button" class="icon-button" data-retry-work="${escape(entry.turnId)}" title="Retry loading activity" aria-label="Retry loading activity">${symbol("refresh")}</button>` : ""}</article>`;
      case "turnStatus":
        return `<article class="chat-notice ${item.status === "failed" ? "chat-error" : ""}">${symbol(item.status === "failed" ? "alert" : "stop")}<span class="chat-error-message">${item.willRetry ? "Retrying: " : ""}${escape(item.message || (item.status === "interrupted" ? "Turn interrupted" : "Turn failed"))}</span></article>`;
      case "hookPrompt":
        return `<article class="chat-notice"><div class="markdown-body">${markdown(contentText(item.fragments))}</div></article>`;
      default:
        return `<article class="chat-notice"><details data-disclosure="event"><summary>${escape(item.type || "Event")}</summary><pre class="chat-output">${escape(json(item))}</pre></details></article>`;
    }
  }

  class View {
    constructor(area, followButton) {
      this.area = area;
      this.button = followButton;
      this.records = new Map();
      this.groups = new Map();
      this.follow = true;
      this.unseen = false;
      this.threadId = null;
      this.height = 0;
      this.viewport = 0;
      this.suppressScroll = false;
      this.entries = [];
      this.events = new AbortController();
      area.addEventListener("scroll", () => {
        if (this.suppressScroll) return;
        if (area.scrollHeight === this.height && area.clientHeight === this.viewport) {
          this.follow = this.atBottom();
          if (this.follow) this.unseen = false;
        }
        this.anchor = this.captureAnchor();
        this.updateControl();
      }, { passive: true });
      area.addEventListener("wheel", (event) => { if (event.deltaY < 0) this.pause(); }, { passive: true });
      area.addEventListener("touchmove", () => this.pause(), { passive: true });
      area.addEventListener("pointerdown", () => this.pause());
      area.addEventListener("keydown", (event) => {
        if (["ArrowUp", "PageUp", "Home"].includes(event.key) || (event.key === " " && event.shiftKey)) this.pause();
      });
      area.addEventListener("click", (event) => {
        const preview = event.target.closest("[data-math-preview]");
        if (preview) {
          const block = preview.closest(".chat-code-block");
          const record = this.records.get(block.closest("[data-entry]")?.dataset.entry);
          if (!record) return;
          const enabled = preview.getAttribute("aria-pressed") !== "true";
          record.codePreviews.set(block.dataset.codeIndex, { language: block.dataset.codeLanguage, enabled });
          const anchor = this.captureAnchor();
          updateCodePreview(block, enabled);
          this.restorePosition(this.follow, anchor);
          return;
        }
        const retry = event.target.closest("[data-retry-work]");
        if (retry) { this.options?.onWorkOpen?.(retry.dataset.retryWork); return; }
        const details = event.target.closest("summary")?.parentElement;
        if (!(details instanceof HTMLDetailsElement)) return;
        if (details.classList.contains("chat-work")) {
          event.preventDefault();
          details.open = Boolean(this.options?.expandWork || !details.open);
          if (!this.options?.expandWork) details.dataset.manualOpen = String(details.open);
          if (details.open) this.options?.onWorkOpen?.(details.dataset.workTurn);
          return;
        }
        details.dataset.manualOpen = String(!details.open);
      });
      area.addEventListener("pointerover", (event) => {
        const work = event.target.closest(".chat-work");
        if (work) this.options?.onWorkPrefetch?.(work.dataset.workTurn);
      }, { passive: true });
      followButton.addEventListener("click", () => this.pin());
      document.addEventListener("selectionchange", () => {
        const selection = document.getSelection();
        if (selection && !selection.isCollapsed && area.contains(selection.anchorNode)) this.pause();
        else if (this.deferred) { this.deferred = false; this.render(this.entries, this.options); }
      }, { signal: this.events.signal });
      document.addEventListener("copy", (event) => this.copyUserSelection(event), { signal: this.events.signal });
      this.observer = new ResizeObserver(() => {
        if (!this.list?.isConnected) return;
        this.restorePosition(this.follow, this.anchor);
      });
      this.observer.observe(area);
    }

    destroy() {
      this.events.abort();
      this.observer.disconnect();
      cancelAnimationFrame(this.scrollFrame);
      this.records.clear();
      this.groups.clear();
      this.entries = [];
      this.area.replaceChildren();
    }

    atBottom() { return this.area.scrollHeight - this.area.clientHeight - this.area.scrollTop <= 2; }
    copyUserSelection(event) {
      if (event.defaultPrevented || !event.clipboardData || event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target?.isContentEditable) return;
      const selection = document.getSelection();
      if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return;
      const range = selection.getRangeAt(0);
      if (!this.area.contains(range.startContainer) || !this.area.contains(range.endContainer)) return;
      const ancestor = range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE ? range.commonAncestorContainer : range.commonAncestorContainer.parentElement;
      const candidates = ancestor.matches(".chat-user-text") ? [ancestor] : [...ancestor.querySelectorAll(".chat-user-text")].filter(node => range.intersectsNode(node));
      if (candidates.length !== 1) return;
      const text = candidates[0];
      const entry = text.closest("[data-entry]");
      if (!text.firstChild || [...entry.querySelectorAll("img")].some(node => range.intersectsNode(node))) return;
      const entryBounds = document.createRange();
      entryBounds.selectNodeContents(entry);
      if (range.compareBoundaryPoints(Range.START_TO_START, entryBounds) < 0) {
        const before = range.cloneRange(); before.setEnd(entryBounds.startContainer, entryBounds.startOffset);
        if (before.toString().trim()) return;
      }
      if (range.compareBoundaryPoints(Range.END_TO_END, entryBounds) > 0) {
        const after = range.cloneRange(); after.setStart(entryBounds.endContainer, entryBounds.endOffset);
        if (after.toString().trim()) return;
      }
      const bounds = document.createRange();
      bounds.selectNodeContents(text);
      const selected = range.cloneRange();
      if (selected.compareBoundaryPoints(Range.START_TO_START, bounds) < 0) selected.setStart(bounds.startContainer, bounds.startOffset);
      if (selected.compareBoundaryPoints(Range.END_TO_END, bounds) > 0) selected.setEnd(bounds.endContainer, bounds.endOffset);
      event.clipboardData.clearData();
      event.clipboardData.setData("text/plain", selected.toString());
      event.preventDefault();
    }
    pause() { this.follow = false; this.anchor = this.captureAnchor(); this.updateControl(); }
    pin() {
      this.follow = true;
      this.unseen = false;
      this.restorePosition(true);
      this.updateControl();
    }
    jumpToRecord(key) {
      const node = this.records.get(key)?.node;
      if (!node?.isConnected) return false;
      this.follow = false;
      this.unseen = false;
      this.suppressScroll = true;
      const work = node.closest(".chat-work");
      if (work) { work.open = true; work.dataset.manualOpen = "true"; }
      const bounds = node.getBoundingClientRect();
      const offset = Math.max(16, (this.area.clientHeight - bounds.height) / 2);
      this.area.scrollTop += bounds.top - this.area.getBoundingClientRect().top - offset;
      this.height = this.area.scrollHeight;
      this.viewport = this.area.clientHeight;
      this.anchor = {
        key,
        offset: node.getBoundingClientRect().top - this.area.getBoundingClientRect().top,
        scrollTop: this.area.scrollTop,
      };
      cancelAnimationFrame(this.scrollFrame);
      this.scrollFrame = requestAnimationFrame(() => { this.suppressScroll = false; });
      this.updateControl();
      return true;
    }
    reset(threadId) {
      if (this.list) this.observer.unobserve(this.list);
      this.threadId = threadId;
      this.records.clear();
      this.groups.clear();
      this.area.replaceChildren();
      this.list = document.createElement("div");
      this.list.className = "transcript-list";
      this.area.append(this.list);
      this.observer.observe(this.list);
      this.follow = true;
      this.unseen = false;
      this.anchor = null;
    }
    captureAnchor() {
      if (!this.list) return null;
      const top = this.area.getBoundingClientRect().top;
      for (const node of this.list.querySelectorAll("[data-entry], [data-work-turn]")) {
        const target = node.dataset.workTurn ? node.firstElementChild : node;
        if (target.checkVisibility() && target.getBoundingClientRect().bottom > top) {
          return { key: node.dataset.entry, group: node.dataset.workTurn, offset: target.getBoundingClientRect().top - top, scrollTop: this.area.scrollTop };
        }
      }
      return { scrollTop: this.area.scrollTop };
    }
    restorePosition(follow, anchor) {
      this.suppressScroll = true;
      if (follow) this.area.scrollTop = this.area.scrollHeight;
      else if (anchor) {
        const node = anchor.group ? this.groups.get(anchor.group)?.node.firstElementChild : this.records.get(anchor.key)?.node;
        if (node?.isConnected && node.checkVisibility()) this.area.scrollTop += node.getBoundingClientRect().top - this.area.getBoundingClientRect().top - anchor.offset;
        else this.area.scrollTop = anchor.scrollTop;
      }
      this.height = this.area.scrollHeight;
      this.viewport = this.area.clientHeight;
      this.anchor = this.captureAnchor();
      cancelAnimationFrame(this.scrollFrame);
      this.scrollFrame = requestAnimationFrame(() => { this.suppressScroll = false; });
      this.updateControl();
    }
    updateControl() {
      this.button.hidden = !this.threadId || this.atBottom();
      this.button.querySelector("span").textContent = this.unseen ? "New activity" : "Back to bottom";
    }
    workGroup(turnId) {
      let group = this.groups.get(turnId);
      if (!group) {
        const node = document.createElement("details");
        node.className = "chat-work";
        node.dataset.workTurn = turnId;
        node.innerHTML = `<summary>${symbol("chevron-right")}<span class="chat-work-label"></span><span class="chat-work-status"></span></summary><div class="chat-work-items"></div>`;
        group = { node, body: node.lastElementChild };
        this.groups.set(turnId, group);
      }
      return group;
    }
    updateWorkLabels(turns = this.options?.turns) {
      for (const [turnId, group] of this.groups) {
        const turn = turns?.get(turnId);
        const running = turn?.status === "inProgress";
        const ms = running && turn.startedAt != null ? Date.now() - turn.startedAt : turn?.durationMs;
        const elapsed = duration(ms);
        const label = `${running ? "Working" : "Worked"}${elapsed ? ` for ${elapsed}` : ""}`;
        const node = group.node.querySelector(".chat-work-label");
        if (node.textContent !== label) node.textContent = label;
        const failed = group.failedTools || 0;
        group.node.dataset.status = turn?.status === "completed" && failed ? "failed" : turn?.status || "completed";
        group.node.querySelector(".chat-work-status").textContent = turn?.status === "failed" ? "Failed" : turn?.status === "interrupted" ? "Interrupted" : failed ? `${failed} failed ${failed === 1 ? "tool" : "tools"}` : "";
      }
    }
    render(entries, options = {}) {
      this.entries = entries;
      this.options = options;
      if (options.threadId !== this.threadId || !this.list?.isConnected) this.reset(options.threadId);
      const follow = this.follow;
      const anchor = this.captureAnchor();
      if (!this.older) {
        this.older = document.createElement("button");
        this.older.id = "load-older-turns";
        this.older.className = "load-older-turns";
      }
      this.older.hidden = !options.hasOlder;
      this.older.disabled = Boolean(options.loadingOlder);
      this.older.textContent = options.loadingOlder ? "Loading earlier messages..." : "Load earlier messages";
      if (this.older.parentNode !== this.list) this.list.prepend(this.older);
      const keep = new Set();
      const groupIds = new Set();
      const children = new Map([[this.list, [this.older]]]);
      const lastByTurn = new Map();
      for (const group of this.groups.values()) group.failedTools = 0;
      for (const entry of entries) {
        if (!["userMessage", "turnStatus"].includes(entry.item.type)) lastByTurn.set(entry.turnId, entry);
      }
      for (const entry of entries) {
        const id = key(entry);
        if (!id) continue;
        keep.add(id);
        let record = this.records.get(id);
        if (!record) {
          const node = document.createElement("div");
          node.dataset.entry = id;
          node.className = "transcript-entry";
          record = { node, codePreviews: new Map() };
          this.records.set(id, record);
        }
        const item = entry.item;
        const copyable = item.type === "userMessage" && (item.content || []).some(part => part.type === "text" && part.text);
        const finalMessage = item.type === "agentMessage" && (item.phase === "final_answer" || (!item.phase && lastByTurn.get(entry.turnId) === entry && options.turns?.get(entry.turnId)?.status !== "inProgress"));
        const work = (entry.steer || !["userMessage", "turnStatus", "plan"].includes(item.type)) && !finalMessage;
        let parent = this.list;
        if (work) {
          const turnId = entry.turnId || `item-${id}`;
          const group = this.workGroup(turnId);
          if (item.type !== "workPlaceholder" && item.type !== "userMessage" && itemState(entry) === "Failed") group.failedTools = (group.failedTools || 0) + 1;
          if (!groupIds.has(turnId)) {
            children.get(this.list).push(group.node);
            children.set(group.body, []);
            groupIds.add(turnId);
          }
          parent = group.body;
        }
        children.get(parent).push(record.node);
        const metadataRevision = ["subAgentActivity", "collabAgentToolCall"].includes(item.type) ? options.agentsRevision : 0;
        if (record.entry === entry && record.revision === entry.revision && record.metadataRevision === metadataRevision && record.renderingRevision === renderingRevision) continue;
        const selection = document.getSelection();
        if (selection && !selection.isCollapsed && (record.node.contains(selection.anchorNode) || record.node.contains(selection.focusNode))) {
          this.deferred = true;
          continue;
        }
        const html = render(entry, options);
        const actions = html && entry.turnId && !entry.pending && !entry.failed && !entry.live && !["turnStatus", "workPlaceholder"].includes(item.type)
          ? `<div class="record-actions" role="group" aria-label="Record actions">${copyable ? `<button type="button" class="icon-button" data-copy-message title="Copy message" aria-label="Copy message">${symbol("copy")}</button>` : ""}<button type="button" class="icon-button" data-history-action="context" title="Ask in this session" aria-label="Ask in this session">${symbol("message")}</button><button type="button" class="icon-button" data-history-action="ask" title="Ask in split view" aria-label="Ask in split view">${symbol("panel-right")}</button>${item.type === "userMessage" && !entry.steer ? `<button type="button" class="icon-button" data-history-action="rewind" title="Rewind before this turn" aria-label="Rewind before this turn">${symbol("rewind")}</button>` : ""}</div>` : "";
        if (record.html !== html + actions || record.renderingRevision !== renderingRevision) {
          const disclosures = new Map([...record.node.querySelectorAll("details[data-disclosure]")].map((node) => [node.dataset.disclosure, { open: node.open, manual: node.dataset.manualOpen }]));
          const positions = [...record.node.querySelectorAll("pre")].map((node) => [node.scrollTop, node.scrollLeft]);
          record.node.innerHTML = html;
          if (actions) (record.node.querySelector(".chat-tool-body") || record.node).insertAdjacentHTML("beforeend", actions);
          const codeBlocks = [...record.node.querySelectorAll(".markdown-body pre, pre.chat-command, pre.chat-output")];
          for (const [index, pre] of codeBlocks.entries()) {
            const block = document.createElement("div");
            block.className = `chat-code-block${pre.matches(".chat-command, .chat-output") ? " chat-code-tool" : ""}`;
            const language = pre.querySelector("code")?.className.match(/(?:^|\s)language-(\S+)/)?.[1] || "";
            block.dataset.codeIndex = String(index);
            block.dataset.codeLanguage = language;
            const toolbar = document.createElement("div");
            toolbar.className = "chat-code-toolbar";
            const button = document.createElement("button");
            const label = pre.matches(".chat-output") ? "Copy output" : "Copy code";
            button.type = "button";
            button.className = "icon-button chat-code-copy";
            button.dataset.copyCode = "";
            button.dataset.copyLabel = label;
            button.title = label;
            button.setAttribute("aria-label", label);
            button.innerHTML = symbol("copy");
            if (!block.classList.contains("chat-code-tool") && /^(?:text|txt|plaintext|math|latex|tex)?$/i.test(language)) {
              const preview = document.createElement("button");
              preview.type = "button";
              preview.className = "chat-math-preview-button";
              preview.dataset.mathPreview = "";
              preview.setAttribute("aria-pressed", "false");
              preview.setAttribute("aria-label", "Formula preview");
              preview.title = "Preview as a formula (best effort)";
              preview.textContent = "Formula preview";
              toolbar.append(preview);
            }
            toolbar.append(button);
            pre.replaceWith(block);
            block.append(toolbar, pre);
            const savedPreview = record.codePreviews.get(String(index));
            if (savedPreview?.language === language) updateCodePreview(block, savedPreview.enabled);
            else {
              record.codePreviews.delete(String(index));
              if (mathOptions.codeBlocks && toolbar.querySelector("[data-math-preview]") && codeMath((pre.querySelector("code") || pre).textContent, true, /^(?:math|latex|tex)$/i.test(language))) updateCodePreview(block, true);
            }
          }
          for (const index of record.codePreviews.keys()) if (Number(index) >= codeBlocks.length) record.codePreviews.delete(index);
          record.node.hidden = !html;
          for (const node of record.node.querySelectorAll("details[data-disclosure]")) {
            const saved = disclosures.get(node.dataset.disclosure);
            if (saved) {
              node.open = saved.open;
              if (saved.manual) node.dataset.manualOpen = saved.manual;
            }
          }
          record.node.querySelectorAll("pre").forEach((node, index) => {
            if (positions[index]) [node.scrollTop, node.scrollLeft] = positions[index];
          });
          record.node.querySelectorAll("a[href]").forEach((node) => { node.target = "_blank"; node.rel = "noopener noreferrer"; });
          if (!follow && html && !options.history) this.unseen = true;
          record.html = html + actions;
        }
        record.entry = entry;
        record.revision = entry.revision;
        record.metadataRevision = metadataRevision;
        record.renderingRevision = renderingRevision;
      }
      for (const [id, record] of this.records) {
        if (!keep.has(id)) { record.node.remove(); this.records.delete(id); }
      }
      for (const [id, group] of this.groups) {
        if (!groupIds.has(id)) { group.node.remove(); this.groups.delete(id); }
      }
      // Move keyed nodes without rebuilding either disclosure level.
      for (const [parent, nodes] of children) {
        let cursor = parent.firstElementChild;
        for (const node of nodes) {
          if (node !== cursor) parent.insertBefore(node, cursor);
          cursor = node.nextElementSibling;
        }
      }
      for (const group of this.groups.values()) {
        group.node.open = Boolean(options.expandWork || group.node.dataset.manualOpen === "true");
      }
      this.updateWorkLabels(options.turns);
      this.restorePosition(follow, anchor);
    }
  }

  return { View, markdown, reasoningHeader, duration, render, key, setMathOptions };
})();
