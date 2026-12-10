# Workflow API — v1

```ts
import { defineWorkflow } from "./sdk.mjs";

export default defineWorkflow({
  async run(ctx, input) {
    const documents = input.documents || [];
    const results = await ctx.parallel(documents, async (document) => {
      return ctx.step(`summary-${document.id}`, async () => {
        const answer = await ctx.agent({
          key: `reader-${document.id}`,
          prompt: `Summarize this document: ${document.text}`,
          sandbox: "read-only",
        });
        return { id: document.id, summary: answer.text };
      }, { input: document });
    }, { concurrency: 2 });
    await ctx.publish("summaries", results);
    return results;
  },
});
```

## Context

`ctx.runId`, `ctx.project`, `ctx.signal`: stable run identity, the execution directory selected for this run, and
cooperative cancellation. Check the signal inside long custom operations.
Do not hardcode the design workspace directory or a machine-specific project path.
Each new run can target a different directory; resuming keeps the original one.

`ctx.step(key, fn, {input?})`: record start before invoking fn and persist its
JSON result before returning. Resuming the same pinned run reuses completed
results for the same key and input. Reusing a key with different input is an
error. Simultaneous duplicate keys are an error. Use stable domain keys, not
timestamps. A fresh run starts fresh checkpoints.

`ctx.input(key, fallback?)` returns a replay input supplied for that step by the
instance UI, or the fallback. A replay invalidates the selected checkpoint and
its downstream checkpoints, reuses earlier completed work, and starts a new
process from the pinned source. Use `ctx.input` when a step should accept a
user-supplied revision without editing the source.

`ctx.parallel(items, fn, {concurrency = 2})`: bounded concurrency, preserves input
order and waits for already started functions before reporting failure. It does
not create agents unless fn calls ctx.agent. Maximum concurrency is 32.

`ctx.repeat(key, {maxIterations}, fn)`: bounded loop; fn receives a zero-based
iteration and returns `{done, value}`. Each iteration is checkpointed with a
stable key. A true done returns value; reaching the bound fails visibly. Set a
meaningful bound, and use explicit feedback/results to determine the next input.

`ctx.publish(key, JSON)`: update a UI data source and persist it. Does not by itself
checkpoint surrounding effects. `ctx.log(text)`: append an activity event.
Publish keys, agent keys, review keys and action names allow 1–128 letters,
numbers, `_`, `-`, `/`, `:` or `.`, starting with a letter or number.
Both `source-S1` and `reviewNotes` are valid. `constructor` and `prototype` are
reserved. Workflow directory IDs alone use the stricter lowercase ID format.

Steps automatically populate the live workflow graph. Optional `node` maps a step
or worker to a declared node; named parallel groups use options.key. See graph.md
for flow.json, dynamic tasks, result links and the two ctx.graph methods.

`ctx.review(key, question)`: wait for an explicit human decision, returning
`{approved, note}`. Check the answer; rejection does not automatically redo work.
Decisions are saved for this run, not silently inherited by a new run.

## Custom actions

Optional `actions: {name: async (ctx, input) => JSON}` exposes a named application
action. A form panel with `action: "name"` invokes it. Each invocation is a new
run with the same event, output and cancellation machinery. It does not secretly
mutate a previous run's checkpoints. By default a form invokes run.

## Execution and recovery

Each run captures its source, requirements and UI. Subsequent edits affect new
runs, never an executing run. Restarted hosts mark unfinished runs interrupted.
Resuming requires the same snapshot; interrupted effects require an explicit
retry acknowledgement. Check files/external effects before choosing Retry.
Cancellation requests interruption of active Codex turns and terminates the
workflow process if cooperative stop fails. Cancellation cannot undo file writes.

Do not spawn unmanaged background processes in workflow code. Local workflow code
is trusted code, not an OS sandbox. Agent permissions do not sandbox the program
that orchestrates them. Bundle imports never execute or auto-install packages.
