import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

const ignored = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".cache", "target", "dist", "build"]);
const textExtensions = new Set([".c", ".cc", ".cpp", ".css", ".csv", ".go", ".h", ".hpp", ".html", ".ini", ".java", ".js", ".json", ".jsx", ".md", ".mjs", ".py", ".rs", ".sh", ".sql", ".svg", ".toml", ".ts", ".tsx", ".txt", ".xml", ".yaml", ".yml"]);
const maxRead = 2 * 1024 * 1024;

function digest(content) {
  return createHash("sha256").update(content).digest("hex");
}

function language(path) {
  const extension = extname(path).toLowerCase();
  return ({ ".js": "javascript", ".mjs": "javascript", ".jsx": "javascript", ".ts": "typescript", ".tsx": "typescript", ".py": "python", ".json": "json", ".md": "markdown", ".rs": "rust", ".go": "go", ".java": "java", ".c": "c", ".h": "c", ".cc": "cpp", ".cpp": "cpp", ".hpp": "cpp", ".sh": "bash", ".yaml": "yaml", ".yml": "yaml", ".toml": "toml", ".html": "html", ".css": "css", ".sql": "sql", ".xml": "xml" })[extension] || "text";
}

function roots(runtime, id) {
  const run = runtime.current(id);
  return {
    project: { label: "Execution directory", path: realpathSync(run.project) },
    instance: { label: "Instance files", path: realpathSync(runtime.directory(id)) },
  };
}

function rootFor(runtime, id, name) {
  const available = roots(runtime, id);
  const root = available[name];
  if (!root) throw new Error("Choose root=project or root=instance");
  return root;
}

function safePath(root, requested = "") {
  if (typeof requested !== "string" || requested.length > 4096 || requested.includes("\0")) throw new Error("Invalid file path");
  if (isAbsolute(requested)) throw new Error("Use a path relative to the selected root");
  const path = resolve(root, requested);
  const scope = relative(root, path);
  if (scope === ".." || scope.startsWith(`..${sep}`) || isAbsolute(scope)) throw new Error("Path leaves the selected root");
  let parent = path;
  while (!existsSync(parent)) parent = dirname(parent);
  const real = realpathSync(parent);
  const realScope = relative(root, real);
  if (realScope === ".." || realScope.startsWith(`..${sep}`) || isAbsolute(realScope)) throw new Error("Symlinks cannot leave the selected root");
  return path;
}

export function listRunFiles(runtime, id, { root = "project", path = "" } = {}) {
  const selected = rootFor(runtime, id, root);
  const directory = safePath(selected.path, path);
  const stats = lstatSync(directory);
  if (stats.isSymbolicLink()) throw new Error("Symlinks are not shown in the instance file browser");
  if (!stats.isDirectory()) throw new Error("Not a directory");
  const entries = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith(".") && entry.name !== ".env.example") continue;
    if (ignored.has(entry.name)) continue;
    const absolute = join(directory, entry.name);
    let entryStats;
    try { entryStats = lstatSync(absolute); } catch { continue; }
    if (entryStats.isSymbolicLink()) continue;
    const child = path ? `${path.replace(/\/+$/, "")}/${entry.name}` : entry.name;
    if (entry.isDirectory()) entries.push({ name: entry.name, path: child, type: "directory" });
    else if (entry.isFile()) entries.push({ name: entry.name, path: child, type: "file", size: entryStats.size, language: language(child), editable: entryStats.size <= maxRead && textExtensions.has(extname(entry.name).toLowerCase()) });
    if (entries.length >= 500) break;
  }
  entries.sort((left, right) => left.type === right.type ? left.name.localeCompare(right.name) : left.type === "directory" ? -1 : 1);
  return { root, label: selected.label, path: path.replace(/^\/+|\/+$/g, ""), entries, truncated: entries.length >= 500 };
}

export function readRunFile(runtime, id, { root = "project", path } = {}) {
  if (!path) throw new Error("Choose a file");
  const selected = rootFor(runtime, id, root);
  const absolute = safePath(selected.path, path);
  const stats = lstatSync(absolute);
  if (stats.isSymbolicLink() || !stats.isFile()) throw new Error("Not a regular file");
  if (stats.size > maxRead) throw new Error("File exceeds the 2 MiB browser editor limit");
  const content = readFileSync(absolute, "utf8");
  return { root, path, content, revision: digest(content), size: stats.size, language: language(path), editable: textExtensions.has(extname(path).toLowerCase()) };
}

export function writeRunFile(runtime, id, { root = "project", path, content, revision } = {}) {
  if (!path) throw new Error("Choose a file");
  if (typeof content !== "string") throw new Error("content must be text");
  if (Buffer.byteLength(content) > maxRead) throw new Error("File exceeds the 2 MiB browser editor limit");
  if (!textExtensions.has(extname(path).toLowerCase())) throw new Error("Only text files can be edited in the browser");
  if (root === "instance" && ["state.json", "summary.json", "events.jsonl"].includes(path)) throw new Error("Run state files are read-only in the browser");
  const selected = rootFor(runtime, id, root);
  const absolute = safePath(selected.path, path);
  if (existsSync(absolute)) {
    const stats = lstatSync(absolute);
    if (stats.isSymbolicLink() || !stats.isFile()) throw new Error("Not a regular file");
    const current = digest(readFileSync(absolute));
    if (revision && revision !== current) throw Object.assign(new Error("The file changed. Reload before saving; your draft is preserved."), { status: 409 });
  } else if (revision) {
    throw Object.assign(new Error("The file was removed. Reload before saving."), { status: 409 });
  }
  mkdirSync(dirname(absolute), { recursive: true });
  const temporary = `${absolute}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temporary, content, { mode: 0o600 });
    renameSync(temporary, absolute);
  } finally {
    rmSync(temporary, { force: true });
  }
  return { root, path, revision: digest(content), size: statSync(absolute).size, language: language(path), editable: textExtensions.has(extname(path).toLowerCase()) };
}
