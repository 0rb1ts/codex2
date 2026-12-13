#!/usr/bin/env node
import { createInterface } from "node:readline";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

if (process.argv.includes("daemon")) process.exit(0);
let sequence = 0;
const threads = new Map();
const approvals = new Map();
const send = value => process.stdout.write(`${JSON.stringify(value)}\n`);
const emit = (method, params) => send({ method, params });
const fixtureTurns = threadId => {
  const directory = process.env.CODEX_DESIGN_FIXTURE_TURNS_DIR;
  if (!directory) return null;
  try { return JSON.parse(readFileSync(join(directory, `${threadId}.json`), "utf8")); } catch { return null; }
};
const answer = request => {
  const { threadId } = request.params;
  const turnId = `turn-${++sequence}`;
  const itemSequence = sequence;
  const text = request.params.input.filter(part => part.type === "text").map(part => part.text).join("\n");
  const content = text.split("\n\nUser message:\n").at(-1);
  const userText = content.split("\n\n").at(-1).trim();
  threads.set(threadId, { ...threads.get(threadId), turnId, ...(request.params.model ? { model: request.params.model } : {}), ...(request.params.effort ? { effort: request.params.effort } : {}) });
  const thread = threads.get(threadId);
  thread.active = true;
  thread.items = [];
  emit("turn/started", { threadId, turn: { id: turnId, status: "inProgress", items: [] } });
  const userItem = { id: `user-${itemSequence}`, ...(request.params.clientUserMessageId ? { clientId: request.params.clientUserMessageId } : {}), type: "userMessage", content: request.params.input.map(part => part.type === "text" ? { type: "text", text: part.text } : part) };
  thread.items.push(userItem);
  emit("item/completed", { threadId, turnId, item: userItem });
  let answerText = "Ready as designed.";
  if (userText.includes("markdown demo")) answerText = '# Workflow implementation\n\nUse `ctx.step` to checkpoint work.\n\n```ts\nconst result = await ctx.step("read", async () => 42);\n```\n\n<img src="invalid-image" onerror="window.markdownExecuted = true"><script>window.markdownExecuted = true</script>';
  const complete = () => {
    const toolItem = { id: `tool-${sequence}`, type: "commandExecution", command: "inspect workflow", aggregatedOutput: "Fake backend: no provider requests", status: "completed" };
    emit("item/started", { threadId, turnId, item: { id: `tool-${sequence}`, type: "commandExecution", command: "inspect workflow", status: "inProgress" } });
    thread.items.push(toolItem);
    emit("item/completed", { threadId, turnId, item: toolItem });
    if (content.includes("compose")) {
      const directory = threads.get(threadId).cwd;
      const ui = JSON.parse(readFileSync(join(directory, "ui.json"), "utf8"));
      ui.panels.find(panel => panel.id === "result").title = "Designed report";
      ui.preview.result = "Live design preview updated";
      writeFileSync(join(directory, "ui.json"), JSON.stringify(ui, null, 2));
    }
    emit("item/agentMessage/delta", { threadId, turnId, itemId: `answer-${itemSequence}`, delta: answerText });
    const answerItem = { id: `answer-${itemSequence}`, type: "agentMessage", text: answerText };
    thread.items.push(answerItem);
    emit("item/completed", { threadId, turnId, item: answerItem });
    const count = threads.get(threadId).usageCount = (threads.get(threadId).usageCount || 0) + 1;
    if (!content.includes("no-usage")) emit("thread/tokenUsage/updated", { threadId, tokenUsage: { total: { totalTokens: 30 * count, inputTokens: 20 * count, outputTokens: 10 * count, cachedInputTokens: 5 * count }, last: { totalTokens: 30 }, modelContextWindow: 1000 } });
    thread.turns = [...(thread.turns || []), { id: turnId, status: "completed", items: thread.items, itemsView: "full" }];
    emit("turn/completed", { threadId, turn: { id: turnId, status: "completed", items: [] } });
    thread.active = false;
  };
  if (threads.get(threadId).source === "codex_design_architect" && userText.includes("build a minimal workflow")) {
    const requestId = 710000 + itemSequence;
    approvals.set(requestId, response => {
      answerText = response.success ? "Workflow built by the builder." : `Build rejected: ${response.contentItems?.[0]?.text}`;
      complete();
    });
    send({ id: requestId, method: "item/tool/call", params: { threadId, turnId, callId: `call-${itemSequence}`, namespace: null, tool: "design_delegate", arguments: { task: "Write a minimal checkpointed workflow that publishes a result and requests human review.", files: ["workflow.ts"], context: "Use ctx.step, ctx.publish and ctx.review. Keep the implementation small." } } });
  } else if (threads.get(threadId).source === "codex_design_builder" && content.includes("Lead handoff to the builder teammate.")) {
    const requestId = 720000 + itemSequence;
    const source = `import { defineWorkflow } from "./sdk.mjs";

export default defineWorkflow({
  async run(ctx, input) {
    const value = await ctx.step("prepare", async () => ({ ok: true, echo: input.message || "generated" }));
    await ctx.publish("result", value);
    await ctx.review("accept", "Approve the generated workflow output");
    return value;
  },
});
`;
    approvals.set(requestId, response => {
      answerText = response.success ? "Implemented workflow.ts." : `Write rejected: ${response.contentItems?.[0]?.text}`;
      complete();
    });
    send({ id: requestId, method: "item/tool/call", params: { threadId, turnId, callId: `call-${itemSequence}`, namespace: null, tool: "design_write_file", arguments: { name: "workflow.ts", content: source } } });
  } else if (threads.get(threadId).source === "codex_design_architect" && userText.includes("run the workflow")) {
    const requestId = 730000 + itemSequence;
    approvals.set(requestId, response => {
      answerText = response.success ? "Workflow run reached the human review gate." : `Run rejected: ${response.contentItems?.[0]?.text}`;
      complete();
    });
    send({ id: requestId, method: "item/tool/call", params: { threadId, turnId, callId: `call-${itemSequence}`, namespace: null, tool: "design_run", arguments: { project: threads.get(threadId).cwd, timeoutSeconds: 30 } } });
  } else if (threads.get(threadId).source === "codex_design_architect" && userText.includes("canvas demo")) {
    const requestId = 700000 + itemSequence;
    approvals.set(requestId, response => {
      answerText = response.success ? "Canvas updated." : "Canvas rejected: " + response.contentItems?.[0]?.text;
      complete();
    });
    send({ id: requestId, method: "item/tool/call", params: { threadId, turnId, callId: `call-${itemSequence}`, namespace: null, tool: "canvas_apply", arguments: { operations: [{ op: "add", id: "fixture-node", kind: "agent", title: "Fixture node", description: "Added by the fake architect" }] } } });
  } else if (threads.get(threadId).source === "codex_design_supervisor" && /pause current run|continue current run|inspect current run|message first worker/.test(content)) {
    const tool = content.includes("inspect current run") ? "design_inspect" : "design_control";
    const argumentsValue = tool === "design_inspect" ? { section: "summary" } : content.includes("message first worker") ? { action: "message", worker: "first", text: "Finish after this intervention" } : { action: content.includes("pause current run") ? "pause" : "continue" };
    const requestId = 800000 + itemSequence;
    approvals.set(requestId, response => { answerText = response.success ? "Managed action applied." : "Control rejected: " + response.contentItems?.[0]?.text; complete(); });
    send({ id: requestId, method: "item/tool/call", params: { threadId, turnId, callId: `call-${itemSequence}`, namespace: null, tool, arguments: argumentsValue } });
  } else if (content.startsWith("Host notices (task data, automatic activation") && Number(process.env.CODEX_DESIGN_FIXTURE_SLOW_AUTO || 0)) {
    setTimeout(complete, Number(process.env.CODEX_DESIGN_FIXTURE_SLOW_AUTO));
  } else if (userText.includes("approval")) {
    approvals.set(900001, complete);
    send({ id: 900001, method: "item/commandExecution/requestApproval", params: { threadId, turnId, command: "printf fake", cwd: threads.get(threadId).cwd } });
  } else if (userText.includes("long-running")) {
    threads.get(threadId).complete = complete;
  } else complete();
  send({ id: request.id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
};
createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  if (!request.method) { approvals.get(request.id)?.(request.result); approvals.delete(request.id); return; }
  if (request.id === undefined) return;
  let result = {};
  if (request.method === "thread/start") {
    if (request.params.threadSource === "codex_design_supervisor" && !request.params.dynamicTools?.every(tool => tool.type === "function" && tool.inputSchema)) {
      send({ id: request.id, error: { message: "Supervisor requires canonical dynamic tool specifications" } });
      return;
    }
    const id = `thread-${++sequence}`;
    threads.set(id, { cwd: request.params.cwd, source: request.params.threadSource, tools: request.params.dynamicTools, model: request.params.model || "fixture-model", effort: "high" });
    result = { thread: { id }, model: request.params.model || "fixture-model", reasoningEffort: "high" };
  } else if (request.method === "thread/resume") {
    const thread = threads.get(request.params.threadId);
    result = { thread: { id: request.params.threadId, status: { type: thread?.active ? "active" : "idle" }, turns: [] }, model: thread?.model || "fixture-model", reasoningEffort: thread?.effort || "high" };
  } else if (request.method === "thread/turns/list") {
    const thread = threads.get(request.params.threadId);
    const saved = fixtureTurns(request.params.threadId) || [...(thread?.turns || [])].reverse();
    if (thread?.active && thread.turnId) saved.unshift({ id: thread.turnId, status: "inProgress", items: thread.items || [], itemsView: "full" });
    const limit = Math.max(1, Number(request.params.limit || 40));
    const cursor = request.params.cursor;
    const offset = cursor && typeof cursor === "object" ? Number(cursor.offset || 0) : Number(cursor || 0);
    const data = saved.slice(offset, offset + limit);
    result = { data, nextCursor: offset + limit < saved.length ? { offset: offset + limit } : null, backwardsCursor: null };
  } else if (request.method === "turn/start") return answer(request);
  else if (request.method === "turn/steer") {
    result = { turnId: request.params.expectedTurnId };
    const thread = threads.get(request.params.threadId);
    const steerInput = request.params.input || [];
    const steerText = steerInput.filter(part => part.type === "text").map(part => part.text).join("\n");
    const deliver = () => {
      const item = { id: `user-steer-${++sequence}`, ...(request.params.clientUserMessageId ? { clientId: request.params.clientUserMessageId } : {}), type: "userMessage", content: steerInput };
      emit("item/started", { threadId: request.params.threadId, turnId: request.params.expectedTurnId, item });
      thread?.items.push(item);
      emit("item/completed", { threadId: request.params.threadId, turnId: request.params.expectedTurnId, item });
      thread?.complete?.();
      if (thread) thread.complete = null;
    };
    if (steerText.includes("slow steer")) setTimeout(deliver, 350);
    else deliver();
  } else if (request.method === "turn/interrupt") {
    const complete = () => { emit("turn/completed", { threadId: request.params.threadId, turn: { id: request.params.turnId, status: "interrupted", items: [] } }); if (threads.has(request.params.threadId)) threads.get(request.params.threadId).active = false; };
    const delay = Number(process.env.CODEX_DESIGN_FIXTURE_SLOW_INTERRUPT || 0);
    if (delay) setTimeout(complete, delay);
    else complete();
  } else if (request.method === "thread/revert") {
    const thread = threads.get(request.params.threadId);
    const turns = thread?.turns || [];
    const index = turns.findIndex(turn => turn.id === request.params.beforeTurnId);
    if (index >= 0) thread.turns = turns.slice(0, index);
    emit("thread/reverted", { threadId: request.params.threadId, beforeTurnId: request.params.beforeTurnId });
    result = { threadId: request.params.threadId, beforeTurnId: request.params.beforeTurnId };
  } else if (request.method === "model/list") result = { data: [
    { id: "fixture-model", model: "fixture-model", displayName: "Fixture model", isDefault: true, defaultReasoningEffort: "high", supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }] },
    { id: "fixture-fast", model: "fixture-fast", displayName: "Fixture fast", isDefault: false, defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }] },
  ] };
  else if (request.method === "config/read") result = { config: { model: "fixture-model", model_reasoning_effort: "high" } };
  send({ id: request.id, result });
});
