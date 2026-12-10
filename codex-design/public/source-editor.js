import { escape } from "./components.js";
import { icon } from "./icons.js";
import { highlight, languageLabel } from "./highlight.js";

export function languageFor(path) {
  const name = String(path).split("/").at(-1).toLowerCase();
  if (name === "dockerfile") return "dockerfile";
  if (name === "makefile") return "makefile";
  if (name === ".env" || name.startsWith(".env.")) return "dotenv";
  const extension = name.includes(".") ? name.split(".").pop() : "";
  return ({
    js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript",
    ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
    py: "python", pyi: "python",
    json: "json", jsonc: "json",
    md: "markdown", mdx: "markdown",
    rs: "rust", go: "go",
    c: "c", h: "c",
    cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", hxx: "cpp",
    java: "java", kt: "kotlin", kts: "kotlin",
    swift: "swift", rb: "ruby", php: "php", lua: "lua",
    sh: "bash", bash: "bash", zsh: "bash", fish: "bash",
    yaml: "yaml", yml: "yaml", toml: "toml",
    ini: "ini", cfg: "ini", conf: "ini", env: "dotenv",
    html: "html", htm: "html", css: "css", scss: "css", less: "css",
    sql: "sql", xml: "xml", svg: "xml",
    graphql: "graphql", gql: "graphql",
    csv: "csv", tsv: "csv",
  })[extension] || "text";
}

export function buildFileTree(files) {
  const root = { name: "", path: "", type: "directory", children: [] };
  const directories = new Map([["", root]]);
  for (const path of Object.keys(files).sort()) {
    const parts = path.split("/");
    let parent = root;
    let current = "";
    for (const part of parts.slice(0, -1)) {
      current = current ? `${current}/${part}` : part;
      if (!directories.has(current)) {
        const directory = { name: part, path: current, type: "directory", children: [] };
        directories.set(current, directory);
        parent.children.push(directory);
      }
      parent = directories.get(current);
    }
    parent.children.push({ name: parts.at(-1), path, type: "file" });
  }
  const sort = node => {
    node.children.sort((left, right) => left.type === right.type ? left.name.localeCompare(right.name) : left.type === "directory" ? -1 : 1);
    for (const child of node.children) if (child.type === "directory") sort(child);
  };
  sort(root);
  return root;
}

export function renderFileTree(root, files, active, { collapsed = new Set(), onOpen, onToggle } = {}) {
  const tree = buildFileTree(files);
  const render = (node, depth = 0) => node.children.map(child => {
    if (child.type === "directory") {
      const open = !collapsed.has(child.path);
      return `<div class="source-folder" data-depth="${depth}"><button type="button" class="source-folder-toggle" data-folder="${escape(child.path)}" aria-expanded="${open}">${icon(open ? "chevron-down" : "chevron-right")}<span>${escape(child.name)}</span><small>${child.children.length}</small></button>${open ? `<div class="source-folder-children">${render(child, depth + 1)}</div>` : ""}</div>`;
    }
    return `<button type="button" class="source-file${child.path === active ? " selected" : ""}" data-file="${escape(child.path)}" style="--depth:${depth}" title="${escape(child.path)}">${icon("file")}<span>${escape(child.name)}</span><small>${languageLabel(languageFor(child.path))}</small></button>`;
  }).join("");
  root.innerHTML = render(tree) || '<p class="empty">No editable source files.</p>';
  root.onclick = event => {
    const folder = event.target.closest("[data-folder]");
    if (folder) { onToggle?.(folder.dataset.folder); return; }
    const file = event.target.closest("[data-file]");
    if (file) onOpen?.(file.dataset.file);
  };
}

export function renderEditorTabs(root, files, active, dirty, { onOpen, onClose } = {}) {
  root.innerHTML = files.map(path => `<button type="button" class="editor-tab${path === active ? " selected" : ""}" data-tab-file="${escape(path)}"><span>${escape(path.split("/").at(-1))}</span>${dirty.has(path) ? '<i class="dirty-dot" aria-label="Unsaved"></i>' : ""}<b data-close-tab="${escape(path)}" role="button" aria-label="Close ${escape(path)}">×</b></button>`).join("");
  root.onclick = event => {
    const close = event.target.closest("[data-close-tab]");
    if (close) { event.stopPropagation(); onClose?.(close.dataset.closeTab); return; }
    const tab = event.target.closest("[data-tab-file]");
    if (tab) onOpen?.(tab.dataset.tabFile);
  };
}

export class CodeEditor {
  constructor({ textarea, highlight: output, status }) {
    this.textarea = textarea;
    this.output = output;
    this.status = status;
    this.language = "text";
    this.textarea.addEventListener("input", () => this.render());
    this.textarea.addEventListener("scroll", () => this.syncScroll());
    this.textarea.addEventListener("keydown", event => this.keydown(event));
    this.output.setAttribute("aria-hidden", "true");
  }

  setLanguage(language) {
    this.language = language || "text";
    this.render();
  }

  setValue(value, language = this.language) {
    this.language = language || "text";
    if (this.textarea.value !== value) this.textarea.value = value;
    this.render();
  }

  render() {
    this.output.innerHTML = `${highlight(this.textarea.value, this.language)}\n`;
    this.syncScroll();
    if (this.status) this.status.textContent = `${languageLabel(this.language)} · ${this.textarea.value.length.toLocaleString()} characters`;
  }

  syncScroll() {
    this.output.scrollTop = this.textarea.scrollTop;
    this.output.scrollLeft = this.textarea.scrollLeft;
  }

  keydown(event) {
    if (event.key !== "Tab") return;
    event.preventDefault();
    const start = this.textarea.selectionStart;
    const end = this.textarea.selectionEnd;
    this.textarea.setRangeText("  ", start, end, "end");
    this.textarea.dispatchEvent(new Event("input", { bubbles: true }));
  }
}
