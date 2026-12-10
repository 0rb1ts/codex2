import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { maxBytes } from "./store.mjs";

export function appendEvent(path, event) {
  const line = `${JSON.stringify({ time: new Date().toISOString(), ...event })}\n`;
  if (Buffer.byteLength(line) > maxBytes) throw new Error("Event exceeds 8 MiB; publish a file reference instead");
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, line, { mode: 0o600 });
}

export function readEvents(path, after = 0) {
  if (!Number.isSafeInteger(after) || after < 0) throw new Error("Invalid event cursor");
  if (!existsSync(path)) return { events: [], next: 0, more: false };
  const size = statSync(path).size;
  if (after > size) throw new Error("Event cursor is beyond the saved history");
  const descriptor = openSync(path, "r");
  try {
    let buffer = Buffer.alloc(Math.min(256 * 1024, size - after));
    const count = readSync(descriptor, buffer, 0, buffer.length, after);
    let end = buffer.lastIndexOf(10, count - 1) + 1;
    if (!end && count && after + count < size) {
      const expanded = Buffer.alloc(Math.min(maxBytes + 1, size - after));
      buffer.copy(expanded);
      buffer = expanded;
      const extra = readSync(descriptor, buffer, count, buffer.length - count, after + count);
      end = buffer.indexOf(10, 0) + 1;
      if (!end && extra) throw new Error("Invalid or oversized event record");
    }
    if (!end) return { events: [], next: after, more: false };
    const lines = buffer.subarray(0, end).toString("utf8").trimEnd().split("\n");
    return { events: lines.map(line => JSON.parse(line)), next: after + end, more: after + end < size };
  } finally {
    closeSync(descriptor);
  }
}

export function readPreviousEvents(path, before) {
  if (!existsSync(path)) return { events: [], start: 0, next: 0, more: false, earlier: false };
  const size = statSync(path).size;
  const end = before === undefined ? size : before;
  if (!Number.isSafeInteger(end) || end < 0 || end > size) throw new Error("Invalid event cursor");
  if (!end) return { events: [], start: 0, next: 0, more: false, earlier: false };
  const windowStart = Math.max(0, end - maxBytes - 256 * 1024);
  const descriptor = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(end - windowStart);
    const count = readSync(descriptor, buffer, 0, buffer.length, windowStart);
    const desired = Math.max(0, end - 256 * 1024 - windowStart);
    const boundary = desired > 0 ? buffer.lastIndexOf(10, desired - 1) + 1 : 0;
    if (!boundary && windowStart) throw new Error("Cannot find a complete history record");
    const text = buffer.subarray(boundary, count).toString("utf8").trimEnd();
    return { events: text ? text.split("\n").map(line => JSON.parse(line)) : [], start: windowStart + boundary, next: end, more: false, earlier: windowStart + boundary > 0 };
  } finally {
    closeSync(descriptor);
  }
}
