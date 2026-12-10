import { escape } from "./components.js";
import { icon } from "./icons.js";

export class ModelPicker {
  constructor(root, { context, load }) {
    this.root = root;
    this.context = context;
    this.load = load;
    this.input = root.querySelector("#model");
    this.list = root.querySelector("#model-options");
    this.effort = root.querySelector("#effort");
    this.toggle = root.querySelector("#choose-model");
    this.models = [];
    this.defaults = {};
    this.ticket = 0;
    this.toggle.innerHTML = icon("chevron");
    this.toggle.onpointerdown = event => event.preventDefault();
    this.toggle.onclick = () => { if (!this.list.hidden) this.close(); else { this.input.focus(); this.open(); } };
    this.input.onfocus = () => this.open();
    this.input.oninput = () => {
      this.model = this.input.value.trim();
      this.query = this.input.value;
      this.active = -1;
      this.updateEffort(true);
      this.open(this.query);
    };
    this.input.onblur = () => { if (!this.input.value.trim()) { this.model = ""; this.renderValue(); this.updateEffort(); } };
    this.input.onkeydown = event => this.keydown(event);
    this.effort.onchange = () => { this.reasoning = this.effort.value; };
    this.list.onpointerdown = event => event.preventDefault();
    this.list.onclick = event => {
      const option = event.target.closest("[data-model-index]");
      if (option) this.choose(this.options[Number(option.dataset.modelIndex)]);
    };
    document.addEventListener("pointerdown", event => {
      if (!event.target.closest(".model-picker") && !this.list.contains(event.target)) this.close();
    });
    window.addEventListener("resize", () => this.close());
    window.addEventListener("blur", () => this.close());
    root.querySelector("#load-models").onclick = () => this.refresh();
  }

  get selection() { return { model: this.model || "", effort: this.reasoning || "" }; }
  get request() { return { model: this.model || undefined, effort: this.reasoning || (this.model ? this.defaultEffort() : undefined) || undefined }; }

  setModel(value) {
    const model = String(value || "").trim();
    if (!model) return false;
    this.model = model;
    this.renderValue();
    this.updateEffort(true);
    this.close();
    return true;
  }

  setEffort(value) {
    const effort = String(value || "").trim();
    if (!effort) return false;
    if (![...this.effort.options].some(option => option.value === effort)) this.effort.add(new Option(effort, effort));
    this.reasoning = effort;
    this.effort.value = effort;
    return true;
  }

  restore(value = {}) {
    this.close();
    const context = JSON.stringify(this.context());
    if (context !== this.scope) this.defaults = {};
    this.scope = context;
    this.model = value.model || "";
    this.reasoning = value.effort || "";
    this.renderValue();
    this.updateEffort();
    this.refresh();
  }

  async refresh() {
    const ticket = ++this.ticket;
    const scope = JSON.stringify(this.context());
    this.loading = true;
    this.input.placeholder = "Loading model…";
    this.root.querySelector("#load-models").disabled = true;
    try {
      const result = await this.load(this.context());
      if (ticket !== this.ticket || scope !== JSON.stringify(this.context())) return;
      this.models = result.data || [];
      this.defaults = result.defaults || {};
      this.error = "";
      this.warning = (result.warnings || []).join(" ");
      this.renderValue();
      this.updateEffort();
      if (!this.list.hidden) this.renderList();
    } catch (error) {
      if (ticket !== this.ticket || scope !== JSON.stringify(this.context())) return;
      this.error = error.message;
      this.input.placeholder = "Enter a model ID";
      this.input.title = `${error.message}. You can still enter a custom model ID.`;
      if (!this.list.hidden) this.renderList();
    } finally {
      if (ticket === this.ticket) {
        this.loading = false;
        this.root.querySelector("#load-models").disabled = false;
      }
    }
  }

  renderValue() {
    this.input.value = this.model || this.defaults.model || "";
    this.input.placeholder = this.defaults.model ? "Choose or enter a model" : "Enter a model ID";
    this.input.title = this.warning || this.input.value;
  }

  defaultEffort() {
    const model = this.model || this.defaults.model;
    if (!this.model || model === this.defaults.model) return this.defaults.effort || null;
    return this.models.find(item => item.model === model || item.id === model)?.defaultReasoningEffort || this.defaults.effort || null;
  }

  updateEffort(modelChanged = false) {
    const selected = this.models.find(item => item.model === (this.model || this.defaults.model) || item.id === (this.model || this.defaults.model));
    const supported = selected?.supportedReasoningEfforts?.map(item => item.reasoningEffort) || [];
    const values = supported.length ? supported : ["none", "minimal", "low", "medium", "high", "xhigh"];
    if (modelChanged && this.reasoning && !values.includes(this.reasoning)) this.reasoning = "";
    const current = this.defaultEffort();
    const choices = [...new Set([...values, ...(this.reasoning ? [this.reasoning] : [])])];
    this.effort.innerHTML = `<option value="">${escape(current ? `${current} (current)` : "Not reported")}</option>${choices.map(value => `<option value="${escape(value)}">${escape(value)}</option>`).join("")}`;
    this.effort.value = this.reasoning || "";
    this.effort.title = current ? `Current reasoning effort: ${current}` : "The backend has not reported the current effort";
  }

  open(query = "") {
    this.query = query;
    this.active = -1;
    this.list.hidden = false;
    this.input.setAttribute("aria-expanded", "true");
    this.renderList();
  }

  renderList() {
    const query = (this.query || "").trim().toLowerCase();
    const configured = this.defaults.model;
    const options = [];
    if (configured && (!query || configured.toLowerCase().includes(query))) options.push({ value: "", model: configured, label: "Current setting", current: true });
    for (const item of this.models) {
      const model = item.model || item.id;
      if (model === configured || query && !`${model} ${item.displayName || ""}`.toLowerCase().includes(query)) continue;
      options.push({ value: model, model, label: item.displayName || model });
    }
    const custom = this.query?.trim();
    if (custom && custom !== configured && !this.models.some(item => item.model === custom || item.id === custom)) options.push({ value: custom, model: custom, label: "Use custom model" });
    this.options = options.slice(0, 1000);
    if (this.active >= this.options.length) this.active = -1;
    this.list.innerHTML = this.options.map((option, index) => `<button type="button" role="option" tabindex="-1" id="model-choice-${index}" data-model-index="${index}" aria-selected="${Boolean(this.model ? option.value === this.model : option.current)}" class="${index === this.active ? "highlighted" : ""}" title="${escape(option.model)}"><span><strong>${escape(option.model)}</strong><small>${escape(option.label)}</small></span>${(this.model ? option.value === this.model : option.current) ? icon("check") : ""}</button>`).join("") + (!options.length ? `<p>${escape(this.error || (this.loading ? "Loading models…" : "Enter a custom model ID"))}</p>` : "");
    const anchor = this.input.closest(".model-picker").getBoundingClientRect();
    this.list.style.width = `${Math.min(Math.max(anchor.width, 290), innerWidth - 16)}px`;
    this.list.style.left = `${Math.max(8, Math.min(anchor.left, innerWidth - this.list.offsetWidth - 8))}px`;
    const below = innerHeight - anchor.bottom - 10;
    const above = anchor.top - 10;
    const upward = below < 180 && above > below;
    this.list.style.maxHeight = `${Math.max(80, Math.min(320, upward ? above : below))}px`;
    this.list.style.top = `${upward ? Math.max(8, anchor.top - this.list.offsetHeight - 5) : anchor.bottom + 5}px`;
    if (this.active >= 0) {
      this.input.setAttribute("aria-activedescendant", `model-choice-${this.active}`);
      this.list.querySelector(`#model-choice-${this.active}`)?.scrollIntoView({ block: "nearest" });
    } else this.input.removeAttribute("aria-activedescendant");
  }

  choose(option) {
    if (!option) return;
    this.model = option.value;
    this.renderValue();
    this.updateEffort(true);
    this.close();
  }

  close() {
    this.list.hidden = true;
    this.input.setAttribute("aria-expanded", "false");
    this.input.removeAttribute("aria-activedescendant");
  }

  keydown(event) {
    if (["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      if (this.list.hidden) this.open();
      if (!this.options.length) return;
      this.active = this.active < 0 ? event.key === "ArrowDown" ? 0 : this.options.length - 1 : (this.active + (event.key === "ArrowDown" ? 1 : -1) + this.options.length) % this.options.length;
      this.renderList();
    } else if (event.key === "Enter" && !this.list.hidden) {
      event.preventDefault();
      if (this.active >= 0) this.choose(this.options[this.active]); else { this.model = this.input.value.trim(); this.close(); }
    } else if (event.key === "Escape" || event.key === "Tab") this.close();
  }
}
