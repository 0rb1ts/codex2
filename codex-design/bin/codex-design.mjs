#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Store, packageRoot, readJson, topics } from "../src/store.mjs";
import { existingHost, serve } from "../src/server.mjs";

const args = process.argv.slice(2);
const positional = [];
const options = {};
const valued = new Set(["home", "port", "project", "name", "id"]);
for (let index = 0; index < args.length; index++) {
  const argument = args[index];
  if (argument.startsWith("--")) {
    const key = argument.slice(2);
    if (![...valued, "json", "open", "help", "version"].includes(key)) throw new Error(`Unknown option: ${argument}`);
    options[key] = valued.has(key) ? args[++index] : true;
    if (valued.has(key) && options[key] === undefined) throw new Error(`${argument} needs a value`);
  } else positional.push(argument);
}

const help = `Codex Design — programmable workflow workbench

codex-design                         Open the design workbench host
codex-design new ID                  Create an empty workflow with a working app
codex-design list [--json]           List installed workflows without a browser
codex-design instances [--json]      List saved template instances
codex-design run ID                  Open only the workflow's application UI
codex-design check ID                Validate config and syntax without execution
codex-design export ID FILE          Export portable source and UI (no credentials)
codex-design import FILE [--id ID]    Import a workflow without running it
codex-design docs [TOPIC]            Read the progressive interface manual

Options: --home DIR, --port PORT (default 4180; 0 chooses a free port), --open
Run opens an application; execution begins only when you submit its Run form.
Choose the execution directory when starting a run in the application.
CODEX2_HOME selects the independent backend home; CODEX_DESIGN_CODEX_BIN overrides codex2.
`;

async function main() {
  if (options.help || positional[0] === "help") return process.stdout.write(help);
  if (options.version) return console.log(`codex-design ${readJson(join(packageRoot, "package.json")).version}`);
  const command = positional[0] || "serve";
  const id = positional[1];
  if (command === "docs") {
    const topic = id || "index";
    if (!topics.includes(topic)) throw new Error(`Topics: ${topics.join(", ")}`);
    return process.stdout.write(readFileSync(join(packageRoot, "docs", `${topic}.md`), "utf8"));
  }
  const store = new Store({ ...(options.home ? { home: options.home } : {}) });
  if (command === "list") {
    const workflows = store.list();
    return console.log(options.json ? JSON.stringify(workflows, null, 2) : workflows.length ? workflows.map(workflow => `${workflow.id}\t${workflow.name}${workflow.error ? `\t${workflow.error}` : ""}`).join("\n") : "No workflows. Create one with codex-design new ID.");
  }
  if (command === "instances") {
    const directory = join(store.home, "runs");
    const instances = readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory() && /^run-[a-z0-9-]+$/.test(entry.name)).flatMap(entry => {
      try {
        const summary = readJson(join(directory, entry.name, "summary.json"));
        return [summary];
      } catch { return []; }
    }).sort((left, right) => right.createdAt.localeCompare(left.createdAt));
    return console.log(options.json ? JSON.stringify(instances, null, 2) : instances.length ? instances.map(item => `${item.id}\t${item.workflowId}\t${item.status}\t${item.createdAt}`).join("\n") : "No instances.");
  }
  if (command === "new") {
    const result = store.create(id, { name: options.name || id, ...(options.project ? { project: resolve(options.project) } : {}) });
    return console.log(`Created ${result.manifest.id}\n${store.directory(result.manifest.id)}`);
  }
  if (command === "export") {
    if (!positional[2]) throw new Error("Choose an export file");
    writeFileSync(resolve(positional[2]), `${JSON.stringify(store.export(id), null, 2)}\n`, { flag: "wx", mode: 0o600 });
    return console.log(`Exported ${id} to ${resolve(positional[2])}`);
  }
  if (command === "import") {
    const workflow = store.import(readJson(resolve(id)), { id: options.id, ...(options.project ? { project: resolve(options.project) } : {}) });
    return console.log(`Imported ${workflow.manifest.id}. No code was executed.`);
  }
  if (command === "check") {
    const workflow = store.read(id);
    const result = spawnSync(process.execPath, ["--check", join(store.directory(id), workflow.manifest.entry)], { encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr || "Syntax check failed");
    return console.log(`${id}: configuration and entry syntax valid. Code was not executed.`);
  }
  if (!["serve", "run"].includes(command)) throw new Error(`Unknown command: ${command}\n${help}`);
  if (command === "run") store.read(id);
  let host = await existingHost(store);
  if (!host) {
    const port = options.port === undefined ? 4180 : Number(options.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid port");
    host = await serve(store, { port });
    const close = async () => { await host.close(); process.exit(0); };
    process.once("SIGINT", close);
    process.once("SIGTERM", close);
  }
  const url = command === "run" ? `${host.url}/apps/${id}` : host.url;
  console.log(`${command === "run" ? "Workflow app" : "Design workbench"}: ${url}`);
  if (options.open) {
    const opener = spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], { stdio: "ignore", detached: true });
    opener.on("error", error => console.error(`Open the URL manually: ${error.message}`));
    opener.unref();
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
