import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validateFlow } from "./flow.mjs";

export const packageRoot = fileURLToPath(new URL("../", import.meta.url));
export const maxBytes = 8 * 1024 * 1024;
export const topics = ["index", "workflow", "graph", "agents", "team", "instances", "supervisor", "ui", "storage", "http"];
const reservedFiles = new Set(["design.json", "requirements.json", "flow.json", "ui.json", "workflow.ts", "workflow.mjs", "team-state.json"]);

export function identifier(value, field = "Workflow ID") {
  if (typeof value !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(value)) throw new Error(`${field} ${JSON.stringify(value) ?? "(missing)"} is invalid. Use 1–64 lowercase letters, numbers, _ or -, starting with a letter (for example: research-demo).`);
  return value;
}

export function contentKey(value, field = "Content key") {
  if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_:/.-]{0,127}$/.test(value) || ["constructor", "prototype"].includes(value)) throw new Error(`${field} ${JSON.stringify(value) ?? "(missing)"} is invalid. Use 1–128 letters, numbers, _, -, /, : or ., starting with a letter or number.`);
  return value;
}

export function digest(value) {
  return createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex");
}

export function readJson(path) {
  if (lstatSync(path).size > maxBytes) throw new Error("File exceeds 8 MiB");
  return JSON.parse(readFileSync(path, "utf8"));
}

export function atomicJson(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function validate(manifest, requirements, ui, flow = { nodes: [], edges: [] }) {
  validateFlow(flow);
  if (manifest?.format !== "codex-design" || manifest.version !== 1) throw new Error("Unsupported design format/version");
  identifier(manifest.id);
  if (typeof manifest.name !== "string" || !manifest.name.trim() || manifest.name.trim().length > 120) throw new Error("A design needs a name of 1–120 characters");
  if (!["workflow.ts", "workflow.mjs"].includes(manifest.entry)) throw new Error("entry must be workflow.ts or workflow.mjs");
  if (!Array.isArray(requirements?.nodes) || !Array.isArray(requirements.edges) || requirements.nodes.length > 1000 || requirements.edges.length > 4000) throw new Error("Invalid requirement graph (maximum 1000 blocks / 4000 links)");
  const nodes = new Set();
  for (const node of requirements.nodes) {
    contentKey(node.id, `Requirement block ID (${node.title || "untitled"})`);
    if (nodes.has(node.id)) throw new Error(`Duplicate requirement: ${node.id}`);
    nodes.add(node.id);
    if (typeof node.title !== "string" || typeof node.description !== "string") throw new Error("Blocks need a title and description");
    if (node.position && ![node.position.x, node.position.y].every(Number.isFinite)) throw new Error("Invalid block position");
    if (node.implementation && (!Array.isArray(node.implementation) || !node.implementation.every(key => typeof key === "string"))) throw new Error("implementation must contain code/step references");
    for (const field of ["inputs", "outputs", "constraints"]) if (node[field] !== undefined && (typeof node[field] !== "string" || node[field].length > 4000)) throw new Error(`Block ${node.id} ${field} must be text of at most 4000 characters`);
    for (const [field, max] of [["workers", 32], ["queueCapacity", 10000], ["batchSize", 10000], ["flushAfterMs", 86400000]]) {
      if (node[field] !== undefined && (!Number.isInteger(node[field]) || node[field] < (field === "flushAfterMs" ? 0 : 1) || node[field] > max)) throw new Error(`Block ${node.id} ${field} must be an integer within range`);
    }
  }
  if (requirements.groups !== undefined && (!Array.isArray(requirements.groups) || requirements.groups.length > 200)) throw new Error("A blueprint supports at most 200 phases");
  const groups = new Set();
  const grouped = new Set();
  for (const group of requirements.groups || []) {
    contentKey(group.id, "Phase ID");
    if (groups.has(group.id)) throw new Error(`Duplicate phase: ${group.id}`);
    groups.add(group.id);
    if (typeof group.title !== "string" || !group.title.trim() || group.title.length > 120) throw new Error("Phases need a title of 1–120 characters");
    if (!Array.isArray(group.members) || new Set(group.members).size !== group.members.length || group.members.some(id => !nodes.has(id) || grouped.has(id))) throw new Error("Each phase member must exist and belong to only one phase");
    if (group.position !== undefined && (!group.position || ![group.position.x, group.position.y].every(Number.isFinite))) throw new Error("Invalid phase position");
    if (group.size !== undefined && (!group.size || !Number.isFinite(group.size.width) || !Number.isFinite(group.size.height) || group.size.width < 1 || group.size.height < 1)) throw new Error("Invalid phase size");
    if (!group.members.length && !(group.position && group.size)) throw new Error("Empty phases need a fixed position and size");
    for (const id of group.members) grouped.add(id);
  }
  for (const edge of requirements.edges) {
    if (!nodes.has(edge.from) || !nodes.has(edge.to)) throw new Error("A connection references a missing block");
    if (edge.kind !== undefined && !["sequence", "data", "dependency", "branch", "feedback"].includes(edge.kind)) throw new Error("Unknown blueprint relationship type");
    if (edge.label !== undefined && (typeof edge.label !== "string" || edge.label.length > 500)) throw new Error("Relationship labels are limited to 500 characters");
  }
  if (ui?.mode !== undefined && !["components", "custom"].includes(ui.mode)) throw new Error("UI mode must be components or custom");
  if (ui?.mode === "custom") {
    const entry = ui.custom?.entry;
    if (typeof entry !== "string" || !entry.endsWith(".html") || !portablePath(entry)) throw new Error("Custom UI needs ui.custom.entry pointing to a portable HTML file");
  } else if (!Array.isArray(ui?.panels) || ui.panels.length > 40) throw new Error("UI needs panels (maximum 40)");
  if (ui?.panels !== undefined && (!Array.isArray(ui.panels) || ui.panels.length > 40)) throw new Error("UI panels must be an array (maximum 40)");
  const panels = new Set();
  for (const panel of ui.panels || []) {
    contentKey(panel.id, `Panel ID (${panel.title || "untitled"})`);
    if (panels.has(panel.id)) throw new Error(`Duplicate panel: ${panel.id}`);
    panels.add(panel.id);
    if (!["document", "table", "metrics", "logs", "form", "cards"].includes(panel.type)) throw new Error(`Unknown component: ${panel.type}`);
    if (typeof panel.title !== "string") throw new Error("Panels need a title");
    if (panel.source !== undefined) contentKey(panel.source, `Source key for panel ${panel.id}`);
    if (panel.action !== undefined && panel.action !== null) contentKey(panel.action, `Action for panel ${panel.id}`);
    if (panel.mode !== undefined && !["run", "event", "control"].includes(panel.mode)) throw new Error(`Panel ${panel.id} mode must be run, event or control`);
    if (panel.mode !== undefined && panel.type !== "form") throw new Error(`Panel ${panel.id} can only use event mode on a form`);
    if (panel.event !== undefined) contentKey(panel.event, `Event name for panel ${panel.id}`);
    if (panel.node !== undefined) contentKey(panel.node, `Input node for panel ${panel.id}`);
    if (panel.type === "form" && (!Array.isArray(panel.fields) || panel.fields.some(field => typeof field.name !== "string" || !["text", "textarea", "number", "checkbox"].includes(field.type)))) throw new Error("Invalid form fields");
    if (panel.type === "cards") {
      for (const field of ["titleKey", "statusKey", "detailKey"]) if (panel[field] !== undefined && (typeof panel[field] !== "string" || !panel[field].trim() || panel[field].length > 80)) throw new Error(`cards.${field} must be a short field name`);
      if (panel.columns !== undefined && (!Array.isArray(panel.columns) || panel.columns.length > 12 || panel.columns.some(column => typeof column !== "string" || !column.trim() || column.length > 80))) throw new Error("cards.columns must contain at most 12 field names");
    }
  }
}

const portableExtensions = "ts|tsx|mts|cts|js|jsx|mjs|cjs|py|pyi|json|jsonc|md|mdx|txt|yaml|yml|toml|ini|cfg|conf|env|sh|bash|zsh|fish|html|htm|css|scss|less|sql|xml|svg|rs|go|c|h|cc|cpp|cxx|hpp|hh|hxx|java|kt|kts|swift|rb|php|lua|vue|svelte|graphql|gql|csv|tsv";
const portableNames = new Set(["Dockerfile", "Makefile", ".env.example"]);
const portablePattern = new RegExp(`^(?:[a-zA-Z0-9_-]+/)*[a-zA-Z0-9_.-]+\\.(?:${portableExtensions})$`);

function portablePath(path) {
  if (typeof path !== "string" || path.split("/").some(part => part === "." || part === "..")) return false;
  if (path.startsWith("interfaces/") || ["binding.json", "team-state.json", "package.json", "AGENTS.md", "sdk.mjs", "sdk.d.ts", "sdk.d.mts", "auth.json", "credentials.json"].includes(path)) return false;
  return portableNames.has(path.split("/").at(-1)) || portablePattern.test(path);
}

export class Store {
  constructor({ home = process.env.CODEX_DESIGN_HOME || join(homedir(), ".codex2", "design"), codexHome = process.env.CODEX2_HOME || join(homedir(), ".codex2") } = {}) {
    this.home = resolve(home);
    this.codexHome = resolve(codexHome);
    if (this.codexHome === resolve(homedir(), ".codex")) throw new Error("Codex Design requires an independent Codex2 home");
    if (existsSync(this.codexHome) && existsSync(join(homedir(), ".codex")) && realpathSync(this.codexHome) === realpathSync(join(homedir(), ".codex"))) throw new Error("Codex2 home must not resolve to the official Codex home");
    mkdirSync(join(this.home, "workflows"), { recursive: true, mode: 0o700 });
    mkdirSync(join(this.home, "runs"), { recursive: true, mode: 0o700 });
  }

  directory(id) {
    const directory = join(this.home, "workflows", identifier(id));
    if (existsSync(directory) && realpathSync(directory) !== directory) throw new Error("Workflow symlinks are not supported");
    return directory;
  }

  file(id, name) {
    if (!portablePath(name)) throw new Error("Unsupported workflow file path");
    const path = join(this.directory(id), name);
    let parent = path;
    while (parent !== this.directory(id)) {
      if (existsSync(parent) && lstatSync(parent).isSymbolicLink()) throw new Error("Workflow symlinks are not supported");
      parent = dirname(parent);
    }
    return path;
  }

  files(id) {
    const directory = this.directory(id);
    const files = {};
    const walk = (relative = "") => {
      for (const entry of readdirSync(join(directory, relative), { withFileTypes: true })) {
        const name = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink()) throw new Error("Workflow symlinks are not supported");
        if (entry.isDirectory() && /^[a-zA-Z0-9_-]+$/.test(entry.name) && entry.name !== "interfaces" && entry.name !== "node_modules") walk(name);
        else if (entry.isFile() && portablePath(name)) {
          if (lstatSync(join(directory, name)).size > maxBytes) throw new Error("Workflow file exceeds 8 MiB");
          files[name] = readFileSync(join(directory, name), "utf8");
        }
      }
    };
    walk();
    if (Buffer.byteLength(JSON.stringify(files)) > maxBytes) throw new Error("Workflow bundle exceeds 8 MiB");
    return files;
  }

  read(id) {
    const files = this.files(id);
    const manifest = JSON.parse(files["design.json"]);
    const requirements = JSON.parse(files["requirements.json"]);
    const ui = JSON.parse(files["ui.json"]);
    const flow = files["flow.json"] ? JSON.parse(files["flow.json"]) : { nodes: [], edges: [] };
    validate(manifest, requirements, ui, flow);
    if (ui.mode === "custom" && typeof files[ui.custom.entry] !== "string") throw new Error(`Custom UI entry is missing: ${ui.custom.entry}`);
    if (manifest.id !== id) throw new Error("design.json ID must match its workflow directory");
    if (typeof files[manifest.entry] !== "string") throw new Error("Workflow entry is missing");
    return { manifest, requirements, flow, ui, files, binding: readJson(join(this.directory(id), "binding.json")), revision: digest(files) };
  }

  list() {
    return readdirSync(join(this.home, "workflows"), { withFileTypes: true }).filter(entry => entry.isDirectory() && /^[a-z][a-z0-9_-]{0,63}$/.test(entry.name)).map(entry => {
      try {
        const directory = this.directory(entry.name);
        const manifest = readJson(join(directory, "design.json"));
        const binding = readJson(join(directory, "binding.json"));
        if (manifest.format !== "codex-design" || manifest.version !== 1 || manifest.id !== entry.name) throw new Error("Invalid workflow manifest");
        return { ...manifest, project: binding.project };
      } catch (error) {
        return { id: entry.name, name: entry.name, error: error.message };
      }
    });
  }

  project(path) {
    if (typeof path !== "string" || !isAbsolute(path)) throw new Error("Choose an absolute execution directory");
    const project = realpathSync(path);
    if (!lstatSync(project).isDirectory()) throw new Error("Execution path must be a directory");
    return project;
  }

  create(id, { name = id, project } = {}) {
    identifier(id);
    if (project !== undefined) project = this.project(project);
    const directory = this.directory(id);
    mkdirSync(directory, { mode: 0o700 });
    try {
      atomicJson(join(directory, "design.json"), { format: "codex-design", version: 1, id, name, description: "", entry: "workflow.ts" });
      atomicJson(join(directory, "requirements.json"), { nodes: [], edges: [] });
      atomicJson(join(directory, "flow.json"), { nodes: [{ id: "welcome", kind: "task", title: "Build response" }, { id: "output/result", kind: "artifact", title: "Result" }], edges: [{ from: "welcome", to: "output/result", kind: "data" }] });
      atomicJson(join(directory, "ui.json"), { panels: [{ id: "input", type: "form", title: "Run workflow", fields: [{ name: "message", type: "textarea", label: "Input" }] }, { id: "result", type: "document", title: "Result", source: "result" }, { id: "events", type: "logs", title: "Activity" }], preview: { result: "Your workflow output appears here. Edit ui.json to compose the application using built-in components." } });
      writeFileSync(join(directory, "workflow.ts"), 'import { defineWorkflow } from "./sdk.mjs";\n\nexport default defineWorkflow({\n  async run(ctx, input) {\n    const result = await ctx.step("welcome", async () => ({ message: input.message || "Hello from Codex Design" }), { input });\n    await ctx.publish("result", result);\n    return result;\n  },\n});\n', { mode: 0o600 });
      atomicJson(join(directory, "binding.json"), { project, mode: "solo" });
      this.installInterfaces(directory);
      return this.read(id);
    } catch (error) {
      rmSync(directory, { recursive: true, force: true });
      throw error;
    }
  }

  installInterfaces(directory) {
    this.syncInterfaces(directory);
    writeFileSync(join(directory, "sdk.mjs"), readFileSync(join(packageRoot, "sdk.mjs")));
    atomicJson(join(directory, "package.json"), { private: true, type: "module" });
    writeFileSync(join(directory, "AGENTS.md"), "This is a Codex Design workflow project. Read interfaces/index.md first, then only the topic needed. The default mode is one designer who owns the whole loop: align requirements.json through canvas tools, implement workflow.ts/flow.json/ui.json, check syntax, then run the smallest useful test. Team mode is optional for large designs. Never edit requirements.json directly with a file tool, and never edit design.json, binding.json, team-state.json, sdk.mjs, sdk.d.ts, interfaces/ or the workbench. Use stable keys and meaningful dynamic task/result nodes. Graph nodes may declare fields.controls for live parameters read with ctx.control(); only add controls the workflow actually consumes. Persistent workflows use persistent: true with handle(ctx, event), durable ctx.state and mode: event UI forms; unique event checkpoints use the event id. Register durable timers with ctx.schedule.upsert({id,every,event,node,data}); each firing is an event handled by handle(), and ctx.schedule.list/remove manage tasks. A scheduled node is visible in flow.json and pulses while its event is handled. Pending events are durable, spill to disk after 1000, and survive pause/stop/resume; ctx.queue exposes them. Preserve user requirements unless asked to change them; never mark a requirement verified without evidence. Preview does not execute code. Do not start model requests, commands or the workflow just to preview it. Publish valid files atomically. See interfaces/workflow.md, interfaces/team.md and interfaces/instances.md.\n");
  }

  syncInterfaces(directory) {
    const managed = [join(directory, "interfaces"), ...topics.map(topic => join(directory, "interfaces", `${topic}.md`)), join(directory, "sdk.d.ts"), join(directory, "sdk.d.mts")];
    if (managed.some(path => existsSync(path) && lstatSync(path).isSymbolicLink())) throw new Error("Interface symlinks are not supported");
    mkdirSync(join(directory, "interfaces"), { recursive: true });
    writeFileSync(join(directory, "sdk.d.ts"), readFileSync(join(packageRoot, "sdk.d.ts")));
    writeFileSync(join(directory, "sdk.d.mts"), readFileSync(join(packageRoot, "sdk.d.ts")));
    for (const topic of topics) writeFileSync(join(directory, "interfaces", `${topic}.md`), readFileSync(join(packageRoot, "docs", `${topic}.md`)));
  }

  updateFile(id, name, content, revision) {
    const current = this.read(id);
    if (revision !== current.revision) throw Object.assign(new Error("The workflow changed. Reload before saving; your draft is preserved."), { status: 409 });
    if (typeof content !== "string" || Buffer.byteLength(content) > maxBytes) throw new Error("Invalid file content");
    const path = this.file(id, name);
    const next = { ...current.files, [name]: content };
    const nextUi = JSON.parse(next["ui.json"]);
    validate(JSON.parse(next["design.json"]), JSON.parse(next["requirements.json"]), nextUi, next["flow.json"] ? JSON.parse(next["flow.json"]) : undefined);
    if (nextUi.mode === "custom" && typeof next[nextUi.custom.entry] !== "string") throw new Error(`Custom UI entry is missing: ${nextUi.custom.entry}`);
    if (JSON.parse(next["design.json"]).id !== id) throw new Error("Workflow ID cannot be edited");
    if (reservedFiles.has(name) && name.endsWith(".json")) JSON.parse(content);
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.${randomUUID()}.tmp`;
    writeFileSync(temporary, content, { mode: 0o600 });
    renameSync(temporary, path);
    return this.read(id);
  }

  rename(id, name) {
    if (typeof name !== "string" || !name.trim() || name.trim().length > 120) throw new Error("Template names need 1–120 characters");
    const current = this.read(id);
    return this.updateFile(id, "design.json", `${JSON.stringify({ ...current.manifest, name: name.trim() }, null, 2)}\n`, current.revision);
  }

  export(id) {
    const { files } = this.read(id);
    return { format: "codex-design-bundle", version: 1, files };
  }

  import(bundle, { id, project } = {}) {
    if (bundle?.format !== "codex-design-bundle" || bundle.version !== 1 || !bundle.files || Array.isArray(bundle.files) || typeof bundle.files !== "object") throw new Error("Unsupported workflow bundle");
    if (Buffer.byteLength(JSON.stringify(bundle)) > maxBytes) throw new Error("Workflow bundle exceeds 8 MiB");
    for (const [name, content] of Object.entries(bundle.files)) if (!portablePath(name) || typeof content !== "string") throw new Error(`Unsupported bundled file: ${name}`);
    const manifest = JSON.parse(bundle.files["design.json"]);
    manifest.id = identifier(id || manifest.id);
    validate(manifest, JSON.parse(bundle.files["requirements.json"]), JSON.parse(bundle.files["ui.json"]), bundle.files["flow.json"] ? JSON.parse(bundle.files["flow.json"]) : undefined);
    if (!bundle.files[manifest.entry]) throw new Error("Workflow entry is missing");
    if (project !== undefined) project = this.project(project);
    const directory = this.directory(manifest.id);
    mkdirSync(directory, { mode: 0o700 });
    try {
      for (const [name, content] of Object.entries(bundle.files)) {
        const path = this.file(manifest.id, name);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content, { mode: 0o600 });
      }
      atomicJson(join(directory, "design.json"), manifest);
      atomicJson(join(directory, "binding.json"), { project, mode: "solo" });
      this.installInterfaces(directory);
      return this.read(manifest.id);
    } catch (error) {
      rmSync(directory, { recursive: true, force: true });
      throw error;
    }
  }

  delete(id) {
    identifier(id);
    const directory = this.directory(id);
    if (!existsSync(directory)) throw Object.assign(new Error(`Template ${id} does not exist.`), { status: 404 });
    rmSync(directory, { recursive: true, force: true });
    return { id, deleted: true };
  }
}
