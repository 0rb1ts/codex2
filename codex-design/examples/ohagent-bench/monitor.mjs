import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";

const runId = process.argv[2];
if (!/^run-[a-f0-9-]{36}$/.test(runId || "")) throw new Error("Pass a saved benchmark run ID");
const registry = JSON.parse(readFileSync(join(homedir(), ".codex2/design/server.json")));
const base = registry.url;
const token = (await (await fetch(`${base}/api/bootstrap`)).json()).token;
const seen = new Map();
const tools = new Set(["commandExecution", "mcpToolCall", "dynamicToolCall", "webSearch"]);

async function post(path, data = {}) {
  const response = await fetch(`${base}/api${path}`, { method: "POST", headers: { origin: base, "x-design-token": token, "content-type": "application/json" }, body: JSON.stringify(data) });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || `HTTP ${response.status}`);
  return payload;
}

while (true) {
  const response = await fetch(`${base}/api/runs/${runId}`);
  if (!response.ok) throw new Error(`Cannot read run: HTTP ${response.status}`);
  const run = await response.json();
  for (const worker of Object.values(run.agents || {}).filter(item => item.status === "running")) {
    if (!/-locate$|-trace$/.test(worker.key)) continue;
    const limit = worker.key.endsWith("-trace") ? 30 : 40;
    const path = join(homedir(), ".codex2/design/agents", `${worker.threadId}.jsonl`);
    let count = 0;
    try {
      for (const line of readFileSync(path, "utf8").split("\n")) {
        if (!line) continue;
        const event = JSON.parse(line);
        if (event.method === "item/completed" && tools.has(event.params?.item?.type)) count++;
      }
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    const previous = seen.get(worker.threadId);
    if (!previous && count >= limit) {
      const result = await post(`/agents/${worker.threadId}/message`, { text: `Automated benchmark tool-budget notice: ${limit} completed tool calls reached. Do not use more tools. Return the requested final JSON now, based only on evidence already inspected.` });
      seen.set(worker.threadId, { count, stopped: false });
      console.log(JSON.stringify({ event: "tool-budget-notice", key: worker.key, count, steered: result.steered }));
      if (!result.steered) await post(`/agents/${worker.threadId}/stop`);
    } else if (previous && !previous.stopped && count >= previous.count + 5) {
      previous.stopped = true;
      await post(`/agents/${worker.threadId}/stop`);
      console.log(JSON.stringify({ event: "tool-budget-interrupt", key: worker.key, count }));
    }
  }
  if (!["running", "waiting_review", "pausing", "paused", "stopping"].includes(run.status)) {
    console.log(JSON.stringify({ event: "run-finished", id: run.id, status: run.status, error: run.error, scores: run.outputs.scores, usage: run.usage?.totals }));
    break;
  }
  await delay(2000);
}
