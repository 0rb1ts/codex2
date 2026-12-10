import { escape } from "./components.js";
import { icon } from "./icons.js";

export class DirectoryPicker {
  constructor({ input, list, location, up, root, load }) {
    Object.assign(this, { input, list, location, up, load });
    this.cache = new Map();
    this.version = 0;
    this.matches = [];
    this.selected = -1;
    input.addEventListener("input", () => this.schedule());
    input.addEventListener("keydown", event => {
      if (["ArrowDown", "ArrowUp"].includes(event.key) && this.matches.length && this.renderedValue === input.value) {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        this.selected = this.selected < 0 ? step > 0 ? 0 : this.matches.length - 1 : (this.selected + step + this.matches.length) % this.matches.length;
        this.updateSelection();
      } else if (event.key === "Enter" && this.selected >= 0 && this.renderedValue === input.value) {
        event.preventDefault();
        this.choose(this.matches[this.selected].path);
      }
    });
    list.addEventListener("click", event => {
      const option = event.target.closest("[data-directory-path]");
      if (option && this.renderedValue === input.value) this.choose(option.dataset.directoryPath);
    });
    up.addEventListener("click", () => {
      const parent = this.parent.replace(/\/$/, "");
      this.choose(parent.slice(0, parent.lastIndexOf("/") + 1) || "/");
    });
    root.addEventListener("click", () => this.choose("/"));
    input.closest("dialog")?.addEventListener("close", () => this.cancel());
  }

  cancel() {
    clearTimeout(this.timer);
    this.controller?.abort();
    this.version++;
  }

  open(value = "") {
    this.input.value = value;
    this.selected = -1;
    this.refresh();
  }

  choose(path) {
    this.input.value = path;
    this.input.dispatchEvent(new Event("input", { bubbles: true }));
    this.input.focus({ preventScroll: true });
  }

  schedule() {
    this.cancel();
    this.selected = -1;
    this.input.removeAttribute("aria-activedescendant");
    this.timer = setTimeout(() => this.refresh(), 100);
  }

  async refresh() {
    this.cancel();
    const version = this.version;
    const value = this.input.value;
    const slash = value.lastIndexOf("/");
    this.parent = value.endsWith("/") ? value : value.slice(0, slash + 1) || "/";
    const prefix = value.endsWith("/") ? "" : value.slice(slash + 1);
    this.location.textContent = this.parent;
    this.up.disabled = this.parent === "/";
    if (value && !value.startsWith("/")) {
      this.render([], "", "", "Enter an absolute path starting with /.");
      return;
    }
    this.list.setAttribute("aria-busy", "true");
    const parent = this.parent;
    try {
      let cached = this.cache.get(parent);
      if (!cached || Date.now() - cached.time > 15000) {
        this.controller = new AbortController();
        const payload = await this.load(parent, this.controller.signal);
        if (version !== this.version) return;
        cached = { names: payload.directories, time: Date.now() };
        if (this.cache.size >= 24) this.cache.delete(this.cache.keys().next().value);
        this.cache.set(parent, cached);
      }
      if (version !== this.version || value !== this.input.value) return;
      this.render(cached.names.filter(name => name.startsWith(prefix)), parent, prefix);
    } catch (error) {
      if (version !== this.version || error.name === "AbortError") return;
      this.render([], parent, prefix, error.message);
    }
  }

  render(names, parent, prefix, error = "") {
    this.matches = names.map(name => ({ name, path: `${parent.endsWith("/") ? parent : `${parent}/`}${name}/` }));
    this.selected = -1;
    this.input.removeAttribute("aria-activedescendant");
    const html = this.matches.map(({ name, path }, index) => `<button type="button" role="option" aria-selected="false" id="${this.list.id}-${index}" data-directory-path="${escape(path)}">${icon("folder")}<span>${prefix ? `<strong>${escape(name.slice(0, prefix.length))}</strong>${escape(name.slice(prefix.length))}` : escape(name)}</span>${icon("chevron")}</button>`).join("") || `<p class="directory-empty" role="status">${escape(error || "No matching directories. You can still use this directory.")}</p>`;
    if (this.html !== html) { this.list.innerHTML = html; this.list.scrollTop = 0; }
    this.html = html;
    this.renderedValue = this.input.value;
    this.list.removeAttribute("aria-busy");
    this.updateSelection();
  }

  updateSelection() {
    const options = this.list.querySelectorAll("[role=option]");
    options.forEach((option, index) => option.setAttribute("aria-selected", String(index === this.selected)));
    if (this.selected >= 0) {
      const option = options[this.selected];
      this.input.setAttribute("aria-activedescendant", option.id);
      option.scrollIntoView({ block: "nearest" });
    }
  }
}
