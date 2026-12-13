import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { atomicJson, digest, identifier, maxBytes, packageRoot, readJson, topics } from "./store.mjs";
import { CodexClient } from "./codex.mjs";
import { Runtime } from "./runtime.mjs";
import { Supervisor } from "./supervisor.mjs";
import { DesignTeam } from "./team.mjs";
import { listDirectories } from "./directories.mjs";
import { listRunFiles, readRunFile, writeRunFile } from "./run-files.mjs";
import { openInEditor } from "./editor.mjs";
import { buildCustomDocument } from "./custom.mjs";

const publicFiles = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/canvas-editor.js", ["canvas-editor.js", "text/javascript; charset=utf-8"]],
  ["/edge-router.js", ["edge-router.js", "text/javascript; charset=utf-8"]],
  ["/flow-view.js", ["flow-view.js", "text/javascript; charset=utf-8"]],
  ["/flow-view.css", ["flow-view.css", "text/css; charset=utf-8"]],
  ["/model-picker.js", ["model-picker.js", "text/javascript; charset=utf-8"]],
  ["/directory-picker.js", ["directory-picker.js", "text/javascript; charset=utf-8"]],
  ["/components.js", ["components.js", "text/javascript; charset=utf-8"]],
  ["/icons.js", ["icons.js", "text/javascript; charset=utf-8"]],
  ["/run-view.js", ["run-view.js", "text/javascript; charset=utf-8"]],
  ["/highlight.js", ["highlight.js", "text/javascript; charset=utf-8"]],
  ["/source-editor.js", ["source-editor.js", "text/javascript; charset=utf-8"]],
  ["/markdown.js", ["markdown.js", "text/javascript; charset=utf-8"]],
  ["/team-transcript.js", ["team-transcript.js", "text/javascript; charset=utf-8"]],
  ["/style.css", ["style.css", "text/css; charset=utf-8"]],
]);

async function body(request) {
  const chunks = [];
  let count = 0;
  for await (const chunk of request) {
    count += chunk.length;
    if (count > maxBytes) throw Object.assign(new Error("Request exceeds 8 MiB"), { status: 413 });
    chunks.push(chunk);
  }
  return count ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

function cursorParam(value) {
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value);
    return parsed === null ? undefined : parsed;
  } catch {
    return value;
  }
}

export async function existingHost(store) {
  const path = join(store.home, "server.json");
  if (!existsSync(path)) return null;
  try {
    const saved = readJson(path);
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(saved.url)) return null;
    const response = await fetch(`${saved.url}/healthz`, { signal: AbortSignal.timeout(1200) });
    const health = await response.json();
    if (health.instance === saved.instance && saved.home === store.home) return saved;
  } catch {}
  return null;
}

export async function serve(store, { port = 4180, codex = new CodexClient(store) } = {}) {
  const lockPath = join(store.home, "host.lock");
  const instance = randomBytes(16).toString("hex");
  if (existsSync(lockPath)) {
    let alive = true;
    try {
      const lock = readJson(lockPath);
      try { process.kill(lock.pid, 0); } catch (error) { if (error.code === "ESRCH") alive = false; }
    } catch {}
    if (alive) throw new Error("A Codex Design host already owns this state directory. Reuse its URL or stop it first.");
    rmSync(lockPath);
  }
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, instance }), { flag: "wx", mode: 0o600 });
  let runtime;
  try { runtime = new Runtime(store, codex); }
  catch (error) { rmSync(lockPath, { force: true }); throw error; }
  const supervisor = new Supervisor(runtime, codex);
  const team = new DesignTeam(store, codex, runtime);
  for (const workflow of store.list()) {
    if (workflow.error) continue;
    try { store.syncInterfaces(store.directory(workflow.id)); }
    catch (error) { console.error(`Cannot update interface manuals for ${workflow.id}: ${error.message}`); }
  }
  const token = randomBytes(32).toString("hex");
  const clients = new Set();
  const watched = new Map();
  const customAssets = new Map();
  const customTokens = new Map();
  let customOrigin;
  let origin;
  let closing = false;
  const broadcast = value => {
    for (const response of clients) if (!response.writableNeedDrain) response.write(`event: change\ndata: ${JSON.stringify(value)}\n\n`);
  };
  runtime.on("change", broadcast);
  codex.on("change", broadcast);
  const json = (response, value, status = 200) => { response.writeHead(status, { "content-type": "application/json; charset=utf-8" }); response.end(JSON.stringify(value)); };
  const customUrl = (kind, id) => {
    const key = `${kind}:${id}`;
    let customToken = customTokens.get(key);
    if (!customToken) {
      customToken = randomBytes(16).toString("hex");
      customTokens.set(key, customToken);
      customAssets.set(customToken, { kind, id });
    }
    return `${customOrigin}/custom/${customToken}`;
  };
  const customServer = createServer((request, response) => {
    response.setHeader("cache-control", "no-store");
    response.setHeader("x-content-type-options", "nosniff");
    response.setHeader("referrer-policy", "no-referrer");
    response.setHeader("content-security-policy", `default-src * data: blob: 'unsafe-inline' 'unsafe-eval'; connect-src * data: blob:; img-src * data: blob:; media-src * data: blob:; font-src * data:; frame-src * data: blob:; form-action *; worker-src * data: blob:; frame-ancestors ${origin || "http://127.0.0.1:*"}`);
    if (request.method !== "GET" && request.method !== "HEAD") { response.writeHead(405); response.end(); return; }
    const path = decodeURIComponent(new URL(request.url, customOrigin).pathname);
    const match = path.match(/^\/custom\/([a-f0-9]{32})$/);
    const asset = match && customAssets.get(match[1]);
    if (!asset) { response.writeHead(404, { "content-type": "text/plain; charset=utf-8" }); response.end("Custom application not found"); return; }
    try {
      const html = asset.kind === "run" ? runtime.customHTML(asset.id) : buildCustomDocument(store.read(asset.id).files, store.read(asset.id).ui);
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(request.method === "HEAD" ? undefined : html);
    } catch (error) {
      response.writeHead(asset.kind === "run" ? 409 : 404, { "content-type": "text/plain; charset=utf-8" });
      response.end(error.message);
    }
  });
  try {
    await new Promise((resolve, reject) => { customServer.once("error", reject); customServer.listen(0, "127.0.0.1", resolve); });
    customOrigin = `http://127.0.0.1:${customServer.address().port}`;
  } catch (error) {
    rmSync(lockPath, { force: true });
    await runtime.close();
    await codex.close();
    throw error;
  }
  const server = createServer(async (request, response) => {
    response.setHeader("cache-control", "no-store");
    response.setHeader("x-content-type-options", "nosniff");
    response.setHeader("referrer-policy", "no-referrer");
    response.setHeader("content-security-policy", `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-src 'self' ${customOrigin}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`);
    try {
      if (request.headers.host !== new URL(origin).host || (request.headers.origin && request.headers.origin !== origin)) throw Object.assign(new Error("Local workbench origin required"), { status: 403 });
      if (!["GET", "HEAD"].includes(request.method)) {
        const supplied = String(request.headers["x-design-token"] || "");
        if (request.headers.origin !== origin || supplied.length !== token.length || !timingSafeEqual(Buffer.from(supplied), Buffer.from(token))) throw Object.assign(new Error("Workbench session token required"), { status: 403 });
      }
      const url = new URL(request.url, origin);
      const path = decodeURIComponent(url.pathname);
      const method = request.method;
      if (method === "GET" && path === "/healthz") return json(response, { instance, product: "codex-design" });
      if (method === "GET" && path === "/api/bootstrap") return json(response, { token, workflows: store.list(), instances: runtime.listAll(), version: "0.6.0", capabilities: { sdk: 1, flowGraph: 1, supervisor: true, pauseDispatch: true, soloDesign: true, designModes: ["solo", "team"], soloRole: "designer", team: true, teamRoles: ["architect", "builder", "benchmark", "regression"], teamState: true, schedules: true, instances: true, nodeReplay: true, instanceFiles: true, components: ["document", "table", "cards", "metrics", "logs", "form"], maxAgentsPerRun: 4, customFrontend: true } });
      if (method === "GET" && path === "/api/directories") {
        if (request.headers["x-design-token"] !== token) throw Object.assign(new Error("Workbench session token required"), { status: 403 });
        return json(response, await listDirectories(url.searchParams.get("path"), url.searchParams.get("prefix") || ""));
      }
      if (method === "GET" && path === "/api/events") {
        response.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
        response.write("event: ready\ndata: {}\n\n");
        clients.add(response);
        request.on("close", () => clients.delete(response));
        return;
      }
      if (method === "POST" && path === "/api/workflows") {
        const input = await body(request);
        const workflow = store.create(input.id, input);
        broadcast({ kind: "registry" });
        return json(response, workflow, 201);
      }
      if (method === "POST" && path === "/api/import") {
        const input = await body(request);
        const workflow = store.import(input.bundle, input);
        broadcast({ kind: "registry" });
        return json(response, workflow, 201);
      }
      if (method === "POST" && path === "/api/workflows/delete") {
        const input = await body(request);
        if (!Array.isArray(input.ids) || !input.ids.length || input.ids.length > 200) throw new Error("Select between 1 and 200 templates to delete.");
        const ids = [...new Set(input.ids.map(value => identifier(value, "Template ID")))];
        const plans = [];
        for (const id of ids) {
          store.read(id);
          const status = await team.status(id);
          const activeRoles = Object.entries(status.active).filter(([, active]) => active).map(([role]) => role);
          if (activeRoles.length) throw Object.assign(new Error(`Template ${id} has an active design turn (${activeRoles.join(", ")}). Wait for it to finish before deleting.`), { status: 409 });
          plans.push({ id, runs: runtime.assertWorkflowDeletable(id) });
        }
        const results = plans.map(plan => runtime.deleteWorkflow(plan.id));
        broadcast({ kind: "registry" });
        return json(response, { deleted: results, deletedRuns: results.reduce((total, result) => total + result.deletedRuns, 0) });
      }
      if (method === "GET" && path === "/api/instances") {
        const names = new Map(store.list().map(workflow => [workflow.id, workflow.name]));
        return json(response, runtime.listAll().map(run => ({ ...run, workflowName: names.get(run.workflowId) || run.workflowId })));
      }
      let match = path.match(/^\/api\/workflows\/([^/]+)\/team\/reset$/);
      if (match && method === "POST") {
        const input = await body(request);
        const result = await team.reset(match[1], { roles: input.roles, includeState: input.includeState === true });
        broadcast({ kind: "workflow", workflowId: match[1] });
        return json(response, result);
      }
      match = path.match(/^\/api\/workflows\/([^/]+)\/team\/sandbox$/);
      if (match && method === "POST") {
        const input = await body(request);
        const result = team.setSandbox(match[1], input.role || (team.mode(match[1]) === "solo" ? "designer" : "architect"), input.sandbox);
        broadcast({ kind: "workflow", workflowId: match[1] });
        return json(response, { ...result, status: await team.status(match[1]) });
      }
      match = path.match(/^\/api\/workflows\/([^/]+)\/team\/mode$/);
      if (match && method === "POST") {
        const input = await body(request);
        const result = await team.setMode(match[1], input.mode);
        broadcast({ kind: "workflow", workflowId: match[1] });
        return json(response, result);
      }
      match = path.match(/^\/api\/workflows\/([^/]+)(?:\/(file|export|message|runs|team|open-editor))?$/);
      if (match) {
        const [, id, action] = match;
        if (method === "PATCH" && !action) {
          const input = await body(request);
          const workflow = store.rename(id, input.name);
          broadcast({ kind: "registry" });
          broadcast({ kind: "workflow", workflowId: id });
          return json(response, workflow.ui?.mode === "custom" ? { ...workflow, customUrl: customUrl("workflow", id) } : workflow);
        }
        if (method === "DELETE" && !action) {
          store.read(id);
          const status = await team.status(id);
          const activeRoles = Object.entries(status.active).filter(([, active]) => active).map(([role]) => role);
          if (activeRoles.length) throw Object.assign(new Error(`This template has an active design turn (${activeRoles.join(", ")}). Wait for it to finish before deleting.`), { status: 409 });
          const result = runtime.deleteWorkflow(id);
          broadcast({ kind: "registry" });
          return json(response, result);
        }
        if (method === "GET" && !action) {
          const workflow = store.read(id);
          watched.set(id, { revision: workflow.revision, until: Date.now() + 90000 });
          return json(response, workflow.ui?.mode === "custom" ? { ...workflow, customUrl: customUrl("workflow", id) } : workflow);
        }
        if (method === "PUT" && action === "file") {
          const input = await body(request);
          const workflow = store.updateFile(id, input.name, input.content, input.revision);
          broadcast({ kind: "workflow", workflowId: id });
          return json(response, workflow.ui?.mode === "custom" ? { ...workflow, customUrl: customUrl("workflow", id) } : workflow);
        }
        if (method === "GET" && action === "export") {
          response.setHeader("content-disposition", `attachment; filename="${id}.design.json"`);
          return json(response, store.export(id));
        }
        if (method === "GET" && action === "team") return json(response, await team.status(id));
        if (method === "POST" && action === "message") {
          const input = await body(request);
          const role = input.role || (team.mode(id) === "solo" ? "designer" : "architect");
          if (!["designer", "architect", "builder", "benchmark", "regression"].includes(role)) throw new Error("Choose the designer, Lead, builder, benchmark or regression teammate");
          const result = await team.message(id, role, input.text, { model: input.model, effort: input.effort, images: input.images, sandbox: input.sandbox, clientUserMessageId: input.clientUserMessageId });
          broadcast({ kind: "workflow", workflowId: id });
          return json(response, result);
        }
        if (method === "POST" && action === "open-editor") return json(response, openInEditor(store.directory(id)));
        if (method === "GET" && action === "runs") return json(response, runtime.list(id));
        if (method === "POST" && action === "runs") return json(response, runtime.start(id, await body(request)), 201);
      }
      match = path.match(/^\/api\/runs\/([^/]+)\/schedules(?:\/([^/]+))?$/);
      if (match) {
        const [, id, scheduleId] = match;
        if (method === "GET" && !scheduleId) return json(response, runtime.listSchedules(id));
        if (method === "POST" && !scheduleId) return json(response, runtime.upsertSchedule(id, await body(request)), 201);
        if (method === "DELETE" && scheduleId) return json(response, runtime.removeSchedule(id, scheduleId));
      }
      if (method === "POST" && path === "/api/runs/delete") {
        const input = await body(request);
        return json(response, runtime.deleteMany(input.ids));
      }
      match = path.match(/^\/api\/runs\/([^/]+)(?:\/(events|queue|controls|stop|resume|review|pause|continue|supervisor|supervision|rerun|replay|node-message|files|open-editor))?$/);
      if (match) {
        const [, id, action] = match;
        if (method === "GET" && !action) {
          const run = runtime.read(id);
          return json(response, run.ui?.mode === "custom" ? { ...run, customUrl: customUrl("run", id) } : run);
        }
        if (method === "DELETE" && !action) return json(response, runtime.delete(id));
        if (method === "GET" && action === "events") return json(response, runtime.events(id, Number(url.searchParams.get("after") || 0), { tail: url.searchParams.has("tail"), ...(url.searchParams.has("before") ? { before: Number(url.searchParams.get("before")) } : {}) }));
        if (method === "POST" && action === "events") {
          const input = await body(request);
          return json(response, runtime.injectEvent(id, { event: input.event, node: input.node, data: input.data }));
        }
        if (method === "GET" && action === "queue") return json(response, runtime.queueSnapshot(id, { limit: Number(url.searchParams.get("limit") || 200) }));
        if (method === "DELETE" && action === "queue") return json(response, runtime.clearEventQueue(id));
        if (method === "POST" && action === "controls") return json(response, runtime.setControls(id, (await body(request)).values));
        if (method === "GET" && action === "controls") {
          const run = runtime.read(id);
          return json(response, { controls: run.controls || {}, controlledAt: run.controlledAt || null, history: run.controlHistory || [] });
        }
        if (method === "POST" && action === "stop") return json(response, runtime.stop(id));
        if (method === "POST" && action === "resume") return json(response, runtime.resume(id, await body(request)));
        if (method === "POST" && action === "rerun") return json(response, runtime.rerun(id), 201);
        if (method === "POST" && action === "replay") {
          const input = await body(request);
          return json(response, runtime.replayNode(id, input.node, { input: input.input }));
        }
        if (method === "POST" && action === "node-message") {
          const input = await body(request);
          return json(response, await runtime.messageNode(id, input.node, input.text));
        }
        if (method === "GET" && action === "files") {
          const root = url.searchParams.get("root") || "project";
          const file = url.searchParams.get("path");
          if (file !== null) return json(response, readRunFile(runtime, id, { root, path: file }));
          return json(response, listRunFiles(runtime, id, { root, path: url.searchParams.get("dir") || "" }));
        }
        if (method === "PUT" && action === "files") return json(response, writeRunFile(runtime, id, await body(request)));
        if (method === "POST" && action === "open-editor") {
          const input = await body(request);
          const run = runtime.read(id);
          const target = input.root === "instance" ? runtime.directory(id) : run.project;
          const requested = input.path ? resolve(target, input.path) : target;
          if (requested !== target && !requested.startsWith(`${target}${sep}`)) throw new Error("Editor path leaves the selected root");
          return json(response, openInEditor(requested));
        }
        if (method === "POST" && action === "review") return json(response, runtime.review(id, await body(request)));
        if (method === "POST" && action === "pause") return json(response, runtime.pause(id));
        if (method === "POST" && action === "continue") return json(response, runtime.continue(id));
        if (method === "POST" && action === "supervision") return json(response, supervisor.configure(id, await body(request)));
        if (method === "POST" && action === "supervisor") {
          const input = await body(request);
          return json(response, await supervisor.message(id, input.text, { model: input.model, effort: input.effort, images: input.images, clientUserMessageId: input.clientUserMessageId }));
        }
      }
      match = path.match(/^\/api\/agents\/([^/]+)\/(message|stop|events|turns|usage|open|compact|revert)$/);
      if (match) {
        const [, id, action] = match;
        if (method === "GET" && action === "usage") return json(response, { tokenUsage: codex.usageFor(id) });
        if (method === "GET" && action === "events") {
          return json(response, codex.events(id, Number(url.searchParams.get("after") || 0), { tail: url.searchParams.has("tail"), ...(url.searchParams.has("before") ? { before: Number(url.searchParams.get("before")) } : {}) }));
        }
        if (method === "GET" && action === "turns") {
          const limit = Math.max(1, Math.min(80, Number(url.searchParams.get("limit") || 40)));
          return json(response, await codex.turns(id, cursorParam(url.searchParams.get("cursor")), { limit, itemsView: url.searchParams.get("itemsView") || "full" }));
        }
        if (method === "POST" && action === "open") { await codex.load(id); return json(response, { opened: true }); }
        if (method === "POST" && action === "message") {
          const input = await body(request);
          return json(response, await codex.message(id, input.text, { images: input.images, model: input.model, effort: input.effort, sandbox: input.sandbox, clientUserMessageId: input.clientUserMessageId }));
        }
        if (method === "POST" && action === "compact") return json(response, await codex.compact(id));
        if (method === "POST" && action === "revert") {
          const input = await body(request);
          return json(response, await codex.revert(id, input.beforeTurnId));
        }
        if (method === "POST" && action === "stop") { await codex.stop(id); return json(response, { stopped: true }); }
      }
      match = path.match(/^\/api\/approvals\/([^/]+)$/);
      if (match && method === "POST") { codex.approve(match[1], (await body(request)).decision); return json(response, { resolved: true }); }
      if (method === "GET" && path === "/api/models") return json(response, await codex.modelSettings({ workflowId: url.searchParams.get("workflow") || undefined, threadId: url.searchParams.get("thread") || undefined, role: url.searchParams.get("role") || undefined }));
      match = path.match(/^\/api\/docs\/([^/]+)$/);
      if (method === "GET" && match && topics.includes(match[1])) return json(response, { text: readFileSync(join(packageRoot, "docs", `${match[1]}.md`), "utf8") });
      const asset = publicFiles.get(path.startsWith("/apps/") ? "/" : path);
      if (asset && method === "GET") {
        response.writeHead(200, { "content-type": asset[1] });
        response.end(readFileSync(join(packageRoot, "public", asset[0])));
        return;
      }
      json(response, { error: "Not found" }, 404);
    } catch (error) {
      if (!response.headersSent) json(response, { error: error.message }, error.status || (error.code === "ENOENT" ? 404 : 400));
      else response.end();
    }
  });
  try {
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
  } catch (error) {
    rmSync(lockPath, { force: true });
    throw error;
  }
  origin = `http://127.0.0.1:${server.address().port}`;
  atomicJson(join(store.home, "server.json"), { url: origin, home: store.home, pid: process.pid, instance });
  const timer = setInterval(() => {
    for (const [id, watch] of watched) {
      if (Date.now() > watch.until) { watched.delete(id); continue; }
      try {
        const revision = digest(store.files(id));
        if (revision !== watch.revision || watch.error) {
          watch.revision = revision;
          watch.error = null;
          broadcast({ kind: "workflow", workflowId: id });
        }
      } catch (error) { if (watch.error !== error.message) broadcast({ kind: "workflow", workflowId: id, error: error.message }); watch.error = error.message; }
    }
    for (const response of clients) if (!response.writableNeedDrain) response.write(": heartbeat\n\n");
  }, 1000);
  timer.unref();
  return {
    url: origin, runtime, codex, supervisor, team,
    async close() {
      if (closing) return;
      closing = true;
      clearInterval(timer);
      for (const response of clients) response.end();
      team.close();
      supervisor.close();
      await runtime.close();
      await codex.close();
      await new Promise(resolve => { server.close(resolve); server.closeIdleConnections(); });
      await new Promise(resolve => { customServer.close(resolve); customServer.closeIdleConnections(); });
      customAssets.clear();
      customTokens.clear();
      codex.off("change", broadcast);
      runtime.off("change", broadcast);
      rmSync(lockPath, { force: true });
      if (existsSync(join(store.home, "server.json")) && readJson(join(store.home, "server.json")).instance === instance) rmSync(join(store.home, "server.json"));
    },
  };
}
