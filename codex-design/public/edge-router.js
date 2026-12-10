const epsilon = .01;
const distance = (from, to) => Math.abs(from.x - to.x) + Math.abs(from.y - to.y);
const same = (from, to) => distance(from, to) < epsilon;
const number = value => Math.round(value * 10) / 10;

export function measureBlocks(root) {
  return [...root.querySelectorAll("[data-block]")].map(element => ({ id: element.dataset.block, x: parseFloat(element.style.left), y: parseFloat(element.style.top), width: element.offsetWidth || 226, height: element.offsetHeight || 124 }));
}

function compact(points) {
  const result = [];
  for (const point of points) {
    if (result.length && same(result.at(-1), point)) continue;
    while (result.length > 1) {
      const before = result.at(-2);
      const last = result.at(-1);
      if ((before.x === last.x && last.x === point.x || before.y === last.y && last.y === point.y) && distance(before, point) >= distance(before, last)) result.pop();
      else break;
    }
    result.push(point);
  }
  return result;
}

export function roundedPath(points) {
  if (!points.length) return "";
  let path = `M${number(points[0].x)},${number(points[0].y)}`;
  for (let index = 1; index < points.length - 1; index++) {
    const before = points[index - 1];
    const corner = points[index];
    const after = points[index + 1];
    const radius = Math.min(8, distance(before, corner) / 2, distance(corner, after) / 2);
    const enter = { x: corner.x + Math.sign(before.x - corner.x) * radius, y: corner.y + Math.sign(before.y - corner.y) * radius };
    const leave = { x: corner.x + Math.sign(after.x - corner.x) * radius, y: corner.y + Math.sign(after.y - corner.y) * radius };
    path += `L${number(enter.x)},${number(enter.y)}Q${number(corner.x)},${number(corner.y)} ${number(leave.x)},${number(leave.y)}`;
  }
  const end = points.at(-1);
  return `${path}L${number(end.x)},${number(end.y)}`;
}

class Obstacles {
  constructor(blocks, padding) {
    this.padding = padding;
    this.cells = new Map();
    this.rectangles = blocks.map(block => ({ id: block.id, left: block.x - padding, right: block.x + block.width + padding, top: block.y - padding, bottom: block.y + block.height + padding }));
    for (const rectangle of this.rectangles) {
      for (const key of this.keys(rectangle)) {
        if (!this.cells.has(key)) this.cells.set(key, []);
        this.cells.get(key).push(rectangle);
      }
    }
  }

  *keys(bounds) {
    for (let column = Math.floor(bounds.left / 256); column <= Math.floor(bounds.right / 256); column++) {
      for (let row = Math.floor(bounds.top / 256); row <= Math.floor(bounds.bottom / 256); row++) yield `${column}:${row}`;
    }
  }

  query(bounds) {
    const result = new Set();
    for (const key of this.keys(bounds)) {
      for (const rectangle of this.cells.get(key) || []) {
        if (rectangle.right >= bounds.left && rectangle.left <= bounds.right && rectangle.bottom >= bounds.top && rectangle.top <= bounds.bottom) result.add(rectangle);
      }
    }
    return [...result];
  }

  clear(from, to, ignore) {
    const bounds = { left: Math.min(from.x, to.x), right: Math.max(from.x, to.x), top: Math.min(from.y, to.y), bottom: Math.max(from.y, to.y) };
    return !this.query(bounds).some(rectangle => rectangle.id !== ignore && (Math.abs(from.y - to.y) < epsilon
      ? from.y > rectangle.top + epsilon && from.y < rectangle.bottom - epsilon && bounds.right > rectangle.left + epsilon && bounds.left < rectangle.right - epsilon
      : from.x > rectangle.left + epsilon && from.x < rectangle.right - epsilon && bounds.bottom > rectangle.top + epsilon && bounds.top < rectangle.bottom - epsilon));
  }

  clearPath(points) { return points.slice(1).every((point, index) => this.clear(points[index], point)); }
}

class Queue {
  items = [];
  push(item) {
    this.items.push(item);
    let index = this.items.length - 1;
    while (index) {
      const parent = Math.floor((index - 1) / 2);
      if (this.items[parent].priority <= item.priority) break;
      this.items[index] = this.items[parent];
      index = parent;
    }
    this.items[index] = item;
  }

  pop() {
    const first = this.items[0];
    const last = this.items.pop();
    if (!this.items.length) return first;
    let index = 0;
    while (index * 2 + 1 < this.items.length) {
      let child = index * 2 + 1;
      if (child + 1 < this.items.length && this.items[child + 1].priority < this.items[child].priority) child++;
      if (this.items[child].priority >= last.priority) break;
      this.items[index] = this.items[child];
      index = child;
    }
    this.items[index] = last;
    return first;
  }
}

function search(start, end, obstacles, rectangles, lane) {
  const xs = [...new Set([start.x, end.x, ...rectangles.flatMap(rectangle => [Math.max(4, rectangle.left - lane), rectangle.right + lane])])].sort((left, right) => left - right);
  const ys = [...new Set([start.y, end.y, ...rectangles.flatMap(rectangle => [Math.max(4, rectangle.top - lane), rectangle.bottom + lane])])].sort((left, right) => left - right);
  const pending = new Queue();
  const visited = new Map();
  const initial = { column: xs.indexOf(start.x), row: ys.indexOf(start.y), direction: 0, cost: 0, priority: distance(start, end), point: start };
  const key = item => `${item.column}:${item.row}:${item.direction}`;
  visited.set(key(initial), 0);
  pending.push(initial);
  let iterations = 0;
  while (pending.items.length && iterations++ < 12000) {
    const current = pending.pop();
    if (current.cost !== visited.get(key(current))) continue;
    if (same(current.point, end)) {
      const points = [];
      for (let item = current; item; item = item.previous) points.push(item.point);
      return compact(points.reverse());
    }
    for (const [column, row, direction] of [[current.column - 1, current.row, 0], [current.column + 1, current.row, 0], [current.column, current.row - 1, 1], [current.column, current.row + 1, 1]]) {
      if (column < 0 || column >= xs.length || row < 0 || row >= ys.length) continue;
      const point = { x: xs[column], y: ys[row] };
      if (!obstacles.clear(current.point, point)) continue;
      const cost = current.cost + distance(current.point, point) + (current.direction === direction ? 0 : 22);
      const next = { column, row, direction, cost, point, previous: current, priority: cost + distance(point, end) };
      if (cost >= (visited.get(key(next)) ?? Infinity)) continue;
      visited.set(key(next), cost);
      pending.push(next);
    }
  }
  return null;
}

function findRoute(start, end, obstacles, lane) {
  const bounds = { left: Math.min(start.x, end.x) - 120, right: Math.max(start.x, end.x) + 120, top: Math.min(start.y, end.y) - 120, bottom: Math.max(start.y, end.y) + 120 };
  const rectangles = obstacles.query(bounds);
  const xs = [...new Set([start.x, end.x, (start.x + end.x) / 2, ...rectangles.flatMap(rectangle => [Math.max(4, rectangle.left - lane), rectangle.right + lane])])];
  const ys = [...new Set([start.y, end.y, (start.y + end.y) / 2, ...rectangles.flatMap(rectangle => [Math.max(4, rectangle.top - lane), rectangle.bottom + lane])])];
  const candidates = [];
  for (const coordinate of xs.sort((left, right) => Math.abs(start.x - left) + Math.abs(end.x - left) - Math.abs(start.x - right) - Math.abs(end.x - right)).slice(0, 32)) candidates.push(compact([start, { x: coordinate, y: start.y }, { x: coordinate, y: end.y }, end]));
  for (const coordinate of ys.sort((left, right) => Math.abs(start.y - left) + Math.abs(end.y - left) - Math.abs(start.y - right) - Math.abs(end.y - right)).slice(0, 32)) candidates.push(compact([start, { x: start.x, y: coordinate }, { x: end.x, y: coordinate }, end]));
  const score = points => points.slice(1).reduce((total, point, index) => total + distance(points[index], point), 0) + points.length * 22;
  candidates.sort((left, right) => score(left) - score(right));
  for (const points of candidates) if (obstacles.clearPath(points)) return points;
  return search(start, end, obstacles, rectangles, lane) || search(start, end, obstacles, obstacles.rectangles, lane);
}

function terminal(block, output, obstacles, lane) {
  const port = { x: block.x + (output ? block.width : 0), y: block.y + (block.portY ?? 58.5) };
  const direction = output ? 1 : -1;
  const stub = { x: port.x + direction * (obstacles.padding + 8 + lane), y: port.y };
  for (const rectangle of obstacles.query({ left: Math.min(port.x, stub.x), right: Math.max(port.x, stub.x), top: port.y, bottom: port.y })) {
    if (rectangle.id === block.id || port.y <= rectangle.top || port.y >= rectangle.bottom) continue;
    stub.x = output ? Math.min(stub.x, rectangle.left) : Math.max(stub.x, rectangle.right);
  }
  if (direction * (stub.x - port.x) < obstacles.padding - epsilon || !obstacles.clear(port, stub, block.id)) return null;
  return { port, stub };
}

function neighborhood(obstacles, points) {
  const bounds = { left: Math.min(...points.map(point => point.x)) - 48, right: Math.max(...points.map(point => point.x)) + 48, top: Math.min(...points.map(point => point.y)) - 48, bottom: Math.max(...points.map(point => point.y)) + 48 };
  return JSON.stringify(obstacles.query(bounds));
}

function labelPosition(points, text, obstacles, placed) {
  const width = Math.min(320, [...text].reduce((total, character) => total + (character.charCodeAt(0) > 255 ? 10 : 5.5), 12));
  const segments = points.slice(1).map((point, index) => ({ from: points[index], to: point })).sort((left, right) => {
    const score = segment => (segment.from.y === segment.to.y ? 1000 : 0) + distance(segment.from, segment.to);
    return score(right) - score(left);
  });
  for (const segment of segments) {
    const anchor = { x: (segment.from.x + segment.to.x) / 2, y: (segment.from.y + segment.to.y) / 2 };
    for (const offset of [-9, 22, -25, 38, -41, 54, -57, 70, -73, 86, -89]) {
      const baseline = anchor.y + offset;
      const bounds = { left: anchor.x - width / 2, right: anchor.x + width / 2, top: baseline - 11, bottom: baseline + 3 };
      if (bounds.left < 2 || bounds.top < 2 || obstacles.query(bounds).length || placed.some(other => bounds.left < other.right && bounds.right > other.left && bounds.top < other.bottom && bounds.bottom > other.top)) continue;
      const end = { x: anchor.x, y: baseline + (offset < 0 ? 4 : -13) };
      if (!obstacles.clear(anchor, end)) continue;
      placed.push(bounds);
      return { x: anchor.x, y: baseline, leader: Math.abs(offset) > 22 ? `M${number(anchor.x)},${number(anchor.y)}L${number(end.x)},${number(end.y)}` : "" };
    }
  }
  return null;
}

export class EdgeRouter {
  cache = new Map();

  route(blocks, edges, direction = "horizontal") {
    if (direction === "vertical") {
      const signature = JSON.stringify([blocks, edges]);
      if (signature === this.verticalSignature) return this.verticalRoutes;
      this.verticalRouter ||= new EdgeRouter();
      const transposed = blocks.map(block => ({ ...block, x: block.y, y: block.x, width: block.height, height: block.width, portY: block.width / 2 }));
      const routed = this.verticalRouter.route(transposed, edges);
      const obstacles = new Obstacles(blocks, 5);
      const placed = [];
      this.verticalRoutes = routed.map(route => {
        if (!route) return null;
        const points = route.points.map(point => ({ x: point.y, y: point.x }));
        return { ...route, points, path: roundedPath(points), label: route.labelText ? labelPosition(points, route.labelText, obstacles, placed) : null };
      });
      this.verticalSignature = signature;
      return this.verticalRoutes;
    }
    const signature = JSON.stringify([blocks, edges]);
    if (signature === this.signature) return this.routes;
    const byId = new Map(blocks.map(block => [block.id, block]));
    const scenes = [new Obstacles(blocks, 16), new Obstacles(blocks, 4)];
    const labels = new Obstacles(blocks, 5);
    const outgoing = new Map();
    const incoming = new Map();
    const placed = [];
    const cache = new Map();
    this.routes = edges.map(edge => {
      const from = byId.get(edge.from);
      const to = byId.get(edge.to);
      if (!from || !to) return null;
      const outputRank = outgoing.get(from.id) || 0;
      const inputRank = incoming.get(to.id) || 0;
      outgoing.set(from.id, outputRank + 1);
      incoming.set(to.id, inputRank + 1);
      const lane = (outputRank + inputRank) % 5 * 7;
      const key = `${from.id}:${to.id}:${outputRank}:${inputRank}`;
      const previous = this.cache.get(key);
      let points;
      let padding;
      for (const obstacles of scenes) {
        const output = terminal(from, true, obstacles, lane);
        const input = terminal(to, false, obstacles, lane);
        if (!output || !input) continue;
        if (previous?.padding === obstacles.padding && same(previous.points[0], output.port) && same(previous.points.at(-1), input.port) && previous.neighborhood === neighborhood(obstacles, previous.points) && obstacles.clearPath(previous.points.slice(1, -1))) {
          points = previous.points;
        } else {
          const middle = findRoute(output.stub, input.stub, obstacles, lane);
          if (middle) points = [output.port, ...middle, input.port];
        }
        if (points) { padding = obstacles.padding; break; }
      }
      if (!points) {
        const output = { x: from.x + from.width, y: from.y + (from.portY ?? 58.5) };
        const input = { x: to.x, y: to.y + (to.portY ?? 58.5) };
        return { blocked: true, path: roundedPath([output, { x: output.x + 10, y: output.y }]), points: [output, input] };
      }
      cache.set(key, { points, padding, neighborhood: neighborhood(scenes.find(scene => scene.padding === padding), points) });
      let labelText = String(edge.label || "");
      let width = 0;
      for (const [index, character] of [...labelText].entries()) {
        width += character.charCodeAt(0) > 255 ? 10 : 5.5;
        if (width > 290) { labelText = [...labelText].slice(0, index).join("") + "…"; break; }
      }
      const label = labelText ? labelPosition(points, labelText, labels, placed) : null;
      return { path: roundedPath(points), points, label, labelText, blocked: false };
    });
    this.cache = cache;
    this.signature = signature;
    return this.routes;
  }
}
