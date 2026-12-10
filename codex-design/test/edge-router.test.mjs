import assert from "node:assert/strict";
import { test } from "node:test";
import { EdgeRouter } from "../public/edge-router.js";

const block = (id, x, y, width = 226, height = 124) => ({ id, x, y, width, height });

function verifyRoute(route, blocks) {
  assert.ok(route && !route.blocked, "a clear route should exist");
  assert.ok(route.path.startsWith("M"));
  for (const [index, point] of route.points.entries()) {
    if (!index) continue;
    const previous = route.points[index - 1];
    assert.ok(previous.x === point.x || previous.y === point.y, "route segments should be orthogonal");
    for (const rectangle of blocks) {
      const left = Math.min(previous.x, point.x);
      const right = Math.max(previous.x, point.x);
      const top = Math.min(previous.y, point.y);
      const bottom = Math.max(previous.y, point.y);
      const intersects = previous.y === point.y
        ? point.y > rectangle.y && point.y < rectangle.y + rectangle.height && right > rectangle.x && left < rectangle.x + rectangle.width
        : point.x > rectangle.x && point.x < rectangle.x + rectangle.width && bottom > rectangle.y && top < rectangle.y + rectangle.height;
      assert.equal(intersects, false, `segment ${index} crosses block ${rectangle.id}`);
    }
  }
}

test("edges detour around intervening blocks with rounded corners", () => {
  const blocks = [block("start", 60, 180), block("middle", 370, 150, 226, 190), block("end", 720, 180)];
  const [route] = new EdgeRouter().route(blocks, [{ from: "start", to: "end", label: "A routed relationship" }]);
  verifyRoute(route, blocks);
  assert.match(route.path, /Q/);
  assert.ok(route.points.some(point => point.y < 150 || point.y > 340));
  assert.ok(route.label);
});

test("vertical flow wires enter the top and leave the bottom without crossing intervening nodes", () => {
  const blocks = [block("start", 250, 30), block("obstacle", 220, 230, 280, 150), block("end", 250, 500)];
  const router = new EdgeRouter();
  const [route] = router.route(blocks, [{ from: "start", to: "end", label: "Approved" }], "vertical");
  verifyRoute(route, blocks);
  assert.equal(route.points[0].y, blocks[0].y + blocks[0].height);
  assert.equal(route.points.at(-1).y, blocks[2].y);
  assert.ok(route.label);
  assert.equal(router.route(blocks, [{ from: "start", to: "end", label: "Approved" }], "vertical")[0], route);
});

test("reverse, vertical, reciprocal and self connections stay outside their blocks", () => {
  const blocks = [block("left", 60, 70), block("right", 420, 70), block("lower", 60, 340)];
  const edges = [{ from: "right", to: "left" }, { from: "left", to: "right" }, { from: "left", to: "lower" }, { from: "left", to: "left" }];
  const routes = new EdgeRouter().route(blocks, edges);
  routes.forEach(route => verifyRoute(route, blocks));
  assert.notEqual(routes[0].path, routes[1].path);
});

test("narrow channels reduce clearance without drawing through nodes", () => {
  const blocks = [block("left", 60, 70), block("right", 296, 70)];
  const [route] = new EdgeRouter().route(blocks, [{ from: "left", to: "right" }]);
  verifyRoute(route, blocks);
});

test("moving an unrelated block onto an existing path triggers a fresh detour", () => {
  const router = new EdgeRouter();
  const blocks = [block("left", 60, 180), block("right", 720, 180), block("obstacle", 370, 450)];
  const edges = [{ from: "left", to: "right" }];
  const [before] = router.route(blocks, edges);
  blocks[2].y = 170;
  const [after] = router.route(blocks, edges);
  verifyRoute(after, blocks);
  assert.notEqual(after.path, before.path);
  assert.equal(router.route(blocks, edges)[0], after);
  blocks[2].y = 450;
  const [restored] = router.route(blocks, edges);
  assert.equal(restored.path, before.path);
});

test("multiple staggered obstacles can be navigated without a straight-through fallback", () => {
  const blocks = [block("left", 40, 240), block("right", 1050, 240), block("upper", 320, 30, 150, 370), block("lower", 600, 180, 150, 370)];
  const [route] = new EdgeRouter().route(blocks, [{ from: "left", to: "right" }]);
  verifyRoute(route, blocks);
});

test("labels are placed outside nodes and long labels retain a bounded display", () => {
  const blocks = [block("left", 60, 70), block("right", 350, 70)];
  const routes = new EdgeRouter().route(blocks, [{ from: "left", to: "right", label: "Reviewed articles" }, { from: "right", to: "left", label: "完整标签".repeat(60) }]);
  routes.forEach(route => verifyRoute(route, blocks));
  assert.ok(routes[0].label);
  assert.ok(routes[0].label.y < 70 || routes[0].label.y > 194);
  assert.ok(routes[1].labelText.length < 40);
  assert.ok(routes[1].labelText.endsWith("…"));
});

test("routing can turn through a corridor when every simple elbow is obstructed", () => {
  const blocks = [block("left", 60, 240), block("right", 1050, 240), block("ceiling", 290, 0, 240, 260), block("floor", 290, 335, 240, 400), block("wall", 600, 230, 180, 300)];
  const [route] = new EdgeRouter().route(blocks, [{ from: "left", to: "right" }]);
  verifyRoute(route, blocks);
  assert.ok(route.points.length > 6);
});

test("physically overlapping terminals are reported instead of hiding a line under a node", () => {
  const blocks = [block("left", 60, 70), block("right", 180, 70)];
  const [route] = new EdgeRouter().route(blocks, [{ from: "left", to: "right" }]);
  assert.equal(route.blocked, true);
});
