import assert from "node:assert/strict";
import { test } from "node:test";
import { FlowView, flowConnections, layoutFlow, mainFlowIds } from "../public/flow-view.js";

const task = (id, options = {}) => ({ id, title: id, kind: "task", ...options });
const chain = count => ({ nodes: Array.from({ length: count }, (_, index) => task(`task-${index}`)), edges: Array.from({ length: count - 1 }, (_, index) => ({ from: `task-${index}`, to: `task-${index + 1}` })) });

function verifySeparation(graph, positions) {
  assert.equal(positions.size, graph.nodes.length);
  for (const [index, node] of graph.nodes.entries()) {
    const position = positions.get(node.id);
    assert.ok(Number.isFinite(position.x) && Number.isFinite(position.y));
    for (const other of graph.nodes.slice(index + 1)) {
      const target = positions.get(other.id);
      assert.ok(position.x + 216 <= target.x || target.x + 216 <= position.x || position.y + (node.kind === "group" ? 76 : 116) <= target.y || target.y + (other.kind === "group" ? 76 : 116) <= position.y, `${node.id} overlaps ${other.id}`);
    }
  }
}

test("main flow separates declared business steps from notes, intermediate results and observed activity", () => {
  const graph = { nodes: [
    task("stage", { kind: "group" }), task("work", { parent: "stage", origin: "declared" }),
    task("source", { kind: "input", origin: "dynamic", parent: "stage" }),
    task("note", { kind: "note" }), task("artifact", { kind: "artifact", parent: "stage" }),
    task("observed", { origin: "observed" }), task("output/result", { kind: "artifact", origin: "observed" }),
    task("running-step", { origin: "observed", status: "running" }),
    task("review", { kind: "review", origin: "observed", status: "waiting_review" }),
    task("final", { kind: "output" }), task("parallel", { kind: "parallel" }),
    task("branch", { origin: "dynamic", parent: "parallel" }),
    task("planned-agent", { kind: "agent", origin: "dynamic", parent: "stage", status: "planned" }),
    task("planned-check", { origin: "dynamic", parent: "stage", status: "planned" }),
  ], edges: [{ from: "planned-check", to: "final", kind: "dependency" }] };
  assert.deepEqual([...mainFlowIds(graph)], ["work", "running-step", "review", "final", "parallel", "branch", "planned-agent", "planned-check"]);
  assert.deepEqual([...mainFlowIds({ nodes: [task("step", { origin: "observed" }), task("result", { kind: "artifact", origin: "observed" })], edges: [] })], ["step"]);
  assert.deepEqual([...mainFlowIds({ nodes: [task("result", { kind: "artifact", origin: "observed" })], edges: [] })], ["result"]);
});

test("authored coordinates survive unless cards collide, and automatic nodes stay within bounded columns", () => {
  const graph = chain(90);
  graph.nodes[0].position = { x: 4000, y: 80 };
  graph.nodes[1].position = { x: 4250, y: 80 };
  graph.nodes[2].position = { x: 4250, y: 170 };
  const snapshot = structuredClone(graph);
  const positions = layoutFlow(graph);
  assert.deepEqual(positions.get("task-0"), graph.nodes[0].position);
  assert.deepEqual(positions.get("task-1"), graph.nodes[1].position);
  assert.ok(positions.get("task-2").y >= 216);
  assert.ok(graph.nodes.slice(3).every(node => positions.get(node.id).x <= 888));
  verifySeparation(graph, positions);
  assert.deepEqual(graph, snapshot);
});

test("compact layouts wrap long chains, handle cycles and keep positions stable as activity arrives", () => {
  const graph = chain(700);
  const positions = layoutFlow(graph, new Map(), { compact: true });
  assert.ok(Math.max(...[...positions.values()].map(position => position.x)) < 1000);
  verifySeparation(graph, positions);
  graph.nodes.push(task("new"));
  graph.edges.push({ from: "task-699", to: "new" });
  const updated = layoutFlow(graph, positions, { compact: true });
  for (const [id, position] of positions) assert.deepEqual(updated.get(id), position);
  graph.edges.push({ from: "new", to: "task-0" }, { from: "task-20", to: "task-10", kind: "feedback" });
  verifySeparation(graph, layoutFlow(graph));
});

test("search selection bypasses activity, status, scope and collapsed filters without changing them", () => {
  const graph = { nodes: [task("group", { kind: "group" }), task("nested", { kind: "group", parent: "group" }), task("result", { kind: "artifact", parent: "nested", origin: "observed", status: "completed" })], edges: [] };
  const view = { graph, byId: new Map(graph.nodes.map(node => [node.id, node])), mainIds: mainFlowIds(graph), mode: "main", status: "attention", scope: "elsewhere", collapsed: new Set(["group", "nested"]) };
  assert.equal(FlowView.prototype.hiddenNode.call(view, graph.nodes[2]), true);
  view.revealed = "result";
  assert.equal(FlowView.prototype.hiddenNode.call(view, graph.nodes[2]), false);
  assert.equal(view.mode, "main");
  assert.equal(view.status, "attention");
  view.revealed = null; view.mode = "all"; view.status = "all"; view.scope = "group"; view.collapsed.clear();
  assert.equal(FlowView.prototype.hiddenNode.call(view, graph.nodes[2]), false);
});

test("layered layouts keep execution dependencies downward and parallel branches aligned", () => {
  const graph = { nodes: [task("start"), task("fork", { kind: "parallel" }), task("left", { parent: "fork" }), task("right", { parent: "fork" }), task("join")], edges: [
    { from: "start", to: "fork" }, { from: "fork", to: "left", kind: "dependency" }, { from: "fork", to: "right", kind: "dependency" }, { from: "fork", to: "join" },
  ] };
  const snapshot = structuredClone(graph);
  const edges = flowConnections(graph, true);
  assert.ok(edges.some(edge => edge.from === "left" && edge.to === "join"));
  assert.ok(edges.some(edge => edge.from === "right" && edge.to === "join"));
  const positions = layoutFlow({ ...graph, edges }, new Map(), { compact: true });
  assert.equal(positions.get("left").y, positions.get("right").y);
  assert.notEqual(positions.get("left").x, positions.get("right").x);
  for (const edge of edges) assert.ok(positions.get(edge.to).y > positions.get(edge.from).y, `${edge.from} -> ${edge.to}`);
  verifySeparation(graph, positions);
  assert.deepEqual(graph, snapshot);
});

test("main flow removes duplicate and redundant wires while full activity retains direct evidence", () => {
  const graph = { nodes: [task("start"), task("middle"), task("end")], edges: [
    { from: "start", to: "middle", kind: "sequence" }, { from: "start", to: "middle", kind: "data" },
    { from: "middle", to: "end" }, { from: "start", to: "end", kind: "data" }, { from: "end", to: "start", kind: "feedback", label: "Retry" },
  ] };
  const main = flowConnections(graph, true);
  assert.equal(main.filter(edge => edge.from === "start").length, 1);
  assert.ok(main.some(edge => edge.kind === "feedback" && edge.label === "Retry"));
  assert.ok(flowConnections(graph).some(edge => edge.from === "start" && edge.to === "end"));
});

test("adding a dependency updates the layers instead of retaining a backward arrangement", () => {
  const graph = { nodes: [task("start"), task("left"), task("right"), task("end")], edges: [{ from: "start", to: "left" }, { from: "start", to: "right" }, { from: "left", to: "end" }, { from: "right", to: "end" }] };
  const initial = layoutFlow(graph, new Map(), { compact: true });
  assert.equal(initial.get("left").y, initial.get("right").y);
  graph.edges.push({ from: "left", to: "right" });
  const updated = layoutFlow(graph, initial, { compact: true });
  assert.ok(updated.get("right").y > updated.get("left").y);
  assert.ok(updated.get("end").y > updated.get("right").y);
  verifySeparation(graph, updated);
});
