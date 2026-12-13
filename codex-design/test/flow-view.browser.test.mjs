import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { test } from "node:test";

let chromium;
try { ({ chromium } = createRequire(new URL("../../codex-rs/web-ui/frontend/package.json", import.meta.url))("playwright")); } catch {}

const node = (id, options = {}) => ({ id, title: id, kind: "task", origin: "declared", status: "completed", ...options });
const fixture = () => ({ nodes: [
  node("inputs", { kind: "group", position: { x: 40, y: 120 } }),
  node("validate", { title: "校验表单与项目根", parent: "inputs", position: { x: 40, y: 210 } }),
  ...Array.from({ length: 30 }, (_, index) => node(`business-${index}`, { position: { x: 280 + index * 240, y: 210 } })),
  ...Array.from({ length: 5 }, (_, index) => node(`note-${index}`, { kind: "note", position: { x: 40 + index * 240, y: 20 } })),
  node("artifact", { kind: "artifact", parent: "inputs" }), node("observed", { kind: "artifact", origin: "observed", refs: { output: "demo" } }),
], edges: [{ from: "inputs", to: "validate", kind: "contains" }, { from: "validate", to: "business-0" }, ...Array.from({ length: 29 }, (_, index) => ({ from: `business-${index}`, to: `business-${index + 1}` }))] });

test("graph browser interactions remain readable, filterable, navigable and read only", { skip: !chromium, timeout: 90000 }, async context => {
  const browser = await chromium.launch({ headless: true });
  context.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1560, height: 1000 } });
  page.setDefaultTimeout(10000);
  const errors = [];
  const unexpected = [];
  page.on("pageerror", error => errors.push(error.message));
  const files = new Set(["flow-view.js", "flow-view.css", "components.js", "icons.js", "run-view.js", "edge-router.js", "style.css", "markdown.js"]);
  await page.route("**/*", async route => {
    const path = new URL(route.request().url()).pathname.slice(1);
    if (path === "flow-test") return route.fulfill({ contentType: "text/html", body: '<!doctype html><html><head><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/flow-view.css"></head><body><main style="display:flex;flex-direction:column;overflow:auto"><div id="graph"></div></main><script type="module">import {FlowView} from "/flow-view.js"; window.flow = new FlowView(document.querySelector("#graph"), error => {throw error});</script></body></html>' });
    if (files.has(path) && route.request().method() === "GET") return route.fulfill({ contentType: path.endsWith("css") ? "text/css" : "text/javascript", body: await readFile(new URL(`../public/${path}`, import.meta.url), "utf8") });
    unexpected.push(`${route.request().method()} ${path}`);
    return route.abort();
  });
  await page.goto("http://127.0.0.1:4180/flow-test");
  await page.waitForFunction(() => Boolean(window.flow));
  const saved = process.env.FLOW_REFERENCE_FILE ? JSON.parse(await readFile(process.env.FLOW_REFERENCE_FILE, "utf8")) : null;
  const graph = saved?.flow || saved || fixture();
  const run = saved?.flow ? saved : { outputs: { demo: "saved output" }, checkpoints: {}, agents: {}, reviews: {} };
  await page.evaluate(({ graph, run }) => window.flow.set(graph, { key: "reference", run }), { graph, run });
  await page.waitForFunction(() => document.querySelector(".flow-node"));
  if (process.env.FLOW_SCREENSHOT) await page.screenshot({ path: process.env.FLOW_SCREENSHOT });
  assert.ok(await page.evaluate(() => window.flow.zoom >= .85));
  assert.ok(await page.locator(".flow-scroll").evaluate(element => element.clientHeight >= 480));
  assert.equal(await page.locator('.flow-node[data-kind="note"]').count(), 0);
  const zoom = await page.evaluate(() => window.flow.zoom);
  const canvas = page.locator(".flow-scroll");
  await canvas.hover();
  await page.mouse.wheel(500, 260);
  await page.waitForFunction(() => window.flow.scroll.scrollLeft > 0 || window.flow.scroll.scrollTop > 0);
  assert.equal(await page.evaluate(() => window.flow.zoom), zoom);
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -100);
  await page.keyboard.up("Control");
  await page.waitForFunction(previous => window.flow.zoom > previous, zoom);
  await page.locator("[data-flow-fit]").click();
  assert.ok(await page.evaluate(() => window.flow.zoom < .85));
  const note = graph.nodes.find(item => item.kind === "note");
  await page.locator(".flow-search input").fill(note.id);
  await page.locator(`.flow-search-results [data-flow-jump="${note.id}"]`).click();
  await page.waitForFunction(id => document.querySelector(`[data-flow-node="${id}"]`), note.id);
  assert.ok(await page.evaluate(() => window.flow.zoom >= .85));
  assert.equal(await page.locator("[data-node-title]").textContent(), note.title);
  assert.equal(await page.locator('[data-flow-view="main"]').getAttribute("aria-pressed"), "true");
  const selected = await page.locator(`[data-flow-node="${note.id}"]`).boundingBox();
  const bounds = await canvas.boundingBox();
  assert.ok(selected.x >= bounds.x && selected.x + selected.width <= bounds.x + bounds.width + 1);
  const observed = graph.nodes.find(item => item.origin === "observed" && item.refs?.output);
  if (observed) {
    await page.locator(".flow-search input").fill(observed.id);
    await page.locator(`.flow-search-results [data-flow-jump="${observed.id}"]`).click();
    await page.waitForFunction(id => document.querySelector(`[data-flow-node="${id}"]`), observed.id);
    assert.equal(await page.locator("[data-node-title]").textContent(), observed.title);
    assert.ok(await page.locator("[data-node-result] pre").textContent());
  }
  await page.locator('[data-flow-view="all"]').click();
  await page.locator("[data-flow-close]").click();
  await page.locator("[data-flow-overview]").click();
  await page.waitForFunction(() => window.flow.graph.nodes.some(node => node.kind === "note" && !window.flow.hiddenNode(node)));
  await page.locator("[data-flow-groups]").click();
  await page.locator('[data-flow-scope="inputs"]').click();
  assert.equal(await page.locator('[data-flow-scope="inputs"]').getAttribute("aria-pressed"), "true");
  await page.locator("[data-flow-options]").click();
  await page.locator("[data-flow-status]").selectOption("attention");
  await page.waitForFunction(() => !document.querySelector(".flow-empty").hidden);
  await page.locator(".flow-search input").fill("validate");
  await page.locator('.flow-search-results [data-flow-jump="validate"]').click();
  await page.waitForFunction(() => document.querySelector('[data-flow-node="validate"]'));
  assert.equal(await page.locator("[data-node-title]").textContent(), graph.nodes.find(item => item.id === "validate").title);
  await page.evaluate(() => { document.querySelector("#graph").hidden = true; });
  await page.setViewportSize({ width: 1100, height: 900 });
  await page.evaluate(() => { document.querySelector("#graph").hidden = false; window.flow.scroll.scrollLeft = 0; });
  await page.waitForFunction(() => window.flow.scroll.clientWidth > 0 && document.querySelector(".flow-node"));
  await page.locator(".flow-search input").fill("validate");
  await page.locator('.flow-search-results [data-flow-jump="validate"]').click();
  assert.ok(await canvas.evaluate(element => element.clientWidth > 0 && element.clientHeight > 0));
  await page.locator("[data-flow-close]").click();
  await page.locator("[data-flow-status]").selectOption("all");
  await page.locator('[data-flow-scope=""]').click();
  await page.locator("[data-flow-layout]").selectOption("compact");
  assert.equal(await page.evaluate(() => window.flow.compact), true);
  assert.ok(await page.evaluate(() => window.flow.positions.get("business-29").y > window.flow.positions.get("business-0").y));
  await page.locator("[data-flow-overview]").click();
  const beforeMapPan = await canvas.evaluate(element => element.scrollTop);
  await page.locator(".flow-minimap").focus();
  await page.keyboard.press("ArrowDown");
  assert.ok(await canvas.evaluate(element => element.scrollTop) > beforeMapPan);
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator(".flow-search input").fill("validate");
  await page.locator('.flow-search-results [data-flow-jump="validate"]').click();
  assert.ok(await page.locator(".flow-inspector").evaluate(element => element.clientWidth > 300));
  await page.setViewportSize({ width: 1560, height: 1000 });
  const large = { nodes: Array.from({ length: 700 }, (_, index) => node(`task-${index}`)), edges: Array.from({ length: 699 }, (_, index) => ({ from: `task-${index}`, to: `task-${index + 1}` })) };
  await page.evaluate(graph => { document.documentElement.dataset.theme = "light"; window.flow.set(graph, { key: "large" }); }, large);
  await page.waitForFunction(() => document.querySelector('[data-flow-node="task-0"]'));
  assert.ok(await page.locator(".flow-node").count() < 50);
  await page.locator(".flow-search input").fill("task-699");
  await page.locator('.flow-search-results [data-flow-jump="task-699"]').click();
  await page.waitForFunction(() => document.querySelector('[data-flow-node="task-699"]'));
  const viewport = await canvas.evaluate(element => ({ left: element.scrollLeft, top: element.scrollTop }));
  large.nodes.push(node("task-700")); large.edges.push({ from: "task-699", to: "task-700" });
  await page.evaluate(graph => window.flow.set(graph, { key: "large" }), large);
  await page.waitForFunction(() => document.querySelector("[data-flow-summary]").textContent.includes("701 nodes"));
  assert.deepEqual(await canvas.evaluate(element => ({ left: element.scrollLeft, top: element.scrollTop })), viewport);
  const kinds = ["task", "agent", "decision", "parallel", "loop", "review", "schedule", "input", "output", "artifact", "note"];
  const visual = {
    nodes: kinds.map((kind, index) => node(`visual-${kind}`, { kind, title: `${kind} node`, status: kind === "agent" ? "running" : "completed", position: { x: 60 + index % 4 * 270, y: 50 + Math.floor(index / 4) * 170 } })),
    edges: [{ from: "visual-task", to: "visual-agent", kind: "data" }, { from: "visual-decision", to: "visual-parallel", kind: "dependency" }, { from: "visual-loop", to: "visual-review", kind: "feedback" }],
  };
  await page.evaluate(graph => { window.visualGraph = graph; window.flow.set(graph, { key: "visual", run: { agents: {}, reviews: {}, outputs: {}, checkpoints: {} } }); }, visual);
  await page.locator('[data-flow-view="all"]').click();
  await page.locator("[data-flow-layout]").selectOption("authored");
  await page.waitForFunction(() => document.querySelectorAll(".flow-node").length === 11);
  const appearance = await page.locator(".flow-node").evaluateAll(elements => elements.map(element => ({ kind: element.dataset.kind, shape: element.querySelector(".flow-node-shape path").getAttribute("d"), color: getComputedStyle(element.querySelector(".flow-node-shape path")).fill })));
  assert.ok(new Set(appearance.map(item => item.shape)).size >= 7);
  assert.ok(new Set(appearance.map(item => item.color)).size >= 8);
  const running = page.locator('[data-flow-node="visual-agent"]');
  assert.equal(await running.locator(".flow-node-shape").evaluate(element => getComputedStyle(element).animationName), "flow-running-pulse");
  assert.equal(await running.locator(".flow-node-shape").evaluate(element => getComputedStyle(element).animationDuration), "1.8s");
  assert.match(await page.locator("[data-flow-now]").textContent(), /Running now/);
  assert.equal(await page.locator('.flow-edge[data-kind=data]').evaluate(element => getComputedStyle(element).animationName), "flow-edge-dash");
  assert.notEqual(await page.locator('.flow-edge[data-kind=data]').evaluate(element => getComputedStyle(element).strokeDasharray), "none");
  assert.notEqual(await page.locator('.flow-edge[data-kind=dependency]').evaluate(element => getComputedStyle(element).strokeDasharray), "none");
  assert.notEqual(await page.locator('.flow-edge[data-kind=feedback]').evaluate(element => getComputedStyle(element).strokeDasharray), "none");
  assert.equal(await page.locator('.flow-edge[data-to="visual-agent"]').getAttribute("data-active"), "true");
  await page.locator("[data-flow-legend]").click();
  assert.equal(await page.locator(".flow-legend").isVisible(), true);
  assert.match(await page.locator(".flow-legend").textContent(), /soft pulse/);
  await page.locator("[data-flow-legend-close]").click();
  await page.locator("[data-flow-options]").click();
  await page.locator("[data-flow-expand]").click();
  await page.waitForFunction(() => document.querySelector("#graph").classList.contains("flow-expanded"));
  assert.equal(await page.locator("#graph").evaluate(element => element.parentElement.tagName), "BODY");
  const expandedBounds = await page.locator("#graph").boundingBox();
  assert.equal(expandedBounds.x, 0);
  assert.equal(expandedBounds.y, 0);
  assert.equal(expandedBounds.width, 1560);
  assert.equal(expandedBounds.height, 1000);
  assert.ok(await canvas.evaluate(element => element.clientHeight) > 830);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#graph").evaluate(element => element.parentElement.tagName), "MAIN");
  await running.evaluate(element => { window.runningButton = element; });
  await page.evaluate(() => { window.visualGraph.nodes.find(node => node.kind === "agent").status = "completed"; window.flow.set(window.visualGraph, { key: "visual", run: { agents: {}, reviews: {}, outputs: {}, checkpoints: {} } }); });
  await page.waitForFunction(() => document.querySelector('[data-flow-node="visual-agent"]').dataset.state === "completed");
  assert.equal(await running.evaluate(element => element === window.runningButton), true);
  assert.equal(await running.locator(".flow-node-shape").evaluate(element => getComputedStyle(element).animationName), "none");
  const lightFill = await running.locator(".flow-node-shape path").evaluate(element => getComputedStyle(element).fill);
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  assert.notEqual(await running.locator(".flow-node-shape path").evaluate(element => getComputedStyle(element).fill), lightFill);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(() => { window.visualGraph.nodes.find(node => node.kind === "agent").status = "running"; window.flow.set(window.visualGraph, { key: "visual", run: { agents: {}, reviews: {}, outputs: {}, checkpoints: {} } }); });
  await page.waitForFunction(() => document.querySelector('[data-flow-node="visual-agent"]').dataset.state === "running");
  assert.equal(await running.locator(".flow-node-shape").evaluate(element => getComputedStyle(element).animationName), "none");
  assert.notEqual(await page.locator('.flow-edge[data-active=true]').evaluate(element => getComputedStyle(element).animationName), "flow-edge-dash");
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, []);
});
