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

## Persistent workflows

Set `persistent: true` and provide `handle(ctx, event)` when one instance should
stay active and process inputs over time instead of ending after one run:

```ts
import { defineWorkflow } from "./sdk.mjs";

export default defineWorkflow({
  persistent: true,

  async run(ctx) {
    await ctx.publish("status", { active: true, waitingFor: "news" });
  },

  async handle(ctx, event) {
    const seen = Number(ctx.state.get("seen", 0)) + 1;
    await ctx.state.set("seen", seen);
    const result = await ctx.step(`collect:${event.id}`, async () => ({
      interface: event.node,
      input: event.data,
    }));
    await ctx.publish("latest", { ...result, seen });
  },
});
```

`run` initializes the instance once. `handle` receives events indefinitely.
The instance remains `running` while it waits, with `phase: "waiting"`. Pause
stops new event dispatch; arriving events remain queued. Continue delivers the
queued event without creating a new instance. Stop terminates the process.
Resuming a persistent instance skips an already completed `run` initialization
and continues from persisted checkpoints, state and queued events.
An event interrupted while its handler was running is put back at the front of
the queue on resume. Handlers should be idempotent or deduplicate with
`ctx.state` and the event id.

A workflow without `handle` can also stay alive by awaiting `ctx.nextEvent()` in
`run`, but it must loop itself. Returning from `run` ends that instance.

Event delivery is backed by a durable queue. Pending events survive Pause, Stop,
host restart and Resume. Up to 1000 events stay inline in saved state; overflow
spills to `queue/event-*.json` in the instance directory up to 20,000 events /
128 MiB. Events can also be queued while an interrupted, cancelled or failed
instance is not live, then delivered after Resume. `ctx.queue.size()`,
`ctx.queue.inspect(limit)` and `ctx.queue.clear()` expose the same queue to
workflow code; `GET/DELETE /api/runs/RUN/queue` expose it over HTTP. Clearing
the queue never removes the current event, checkpoints or saved results. Rerun
creates a fresh instance and does not inherit the old queue.

## Runtime controls

Controls are live run parameters that can change without replacing the instance
or its checkpoints. They are persisted with the run and delivered to the worker
process:

```ts
const limit = ctx.control("parallelism", 4);
const result = await ctx.parallel(items, work, {
  concurrency: () => ctx.control("parallelism", 4),
});

ctx.onControl(controls => {
  ctx.log(`parallelism is now ${controls.parallelism}`);
});
```

`ctx.control(key, fallback)` reads the latest value, `ctx.controls()` returns a
snapshot, and `ctx.onControl(handler)` subscribes to updates. A form panel with
`"mode": "control"` applies fields to the selected live instance, and the HTTP
API accepts `POST /api/runs/RUN/controls` with `{"values":{"parallelism":8}}`.
The blueprint team can place these control forms in the standard UI or render
sliders, dropdowns and per-node controls in a custom UI. A graph node can also
declare `controls` in `flow.json`; opening that node during a run shows the same
live form in the graph inspector. See graph.md for the declaration format.

`ctx.parallel` evaluates a function-valued `concurrency` when the call starts.
For a change to take effect during a long parallel stage, drive the next batch
from `ctx.control()` in an explicit loop or use the persistent event loop. Do not
assume an already-running `ctx.parallel` call changes its worker count.

Controls are durable and last-write-wins. While an instance is paused they are
saved immediately; while it is interrupted, cancelled or failed they are staged
and applied when it resumes. `ctx.controlHistory(limit)` returns recent patches
when a workflow needs an audit trail. Use events, not controls, when every
change must be processed as a separate item.

### Event inputs

Events are addressed by an event name and an optional input node. Use one form
panel per external interface:

```json
{
  "panels": [
    {
      "id": "news-intake",
      "type": "form",
      "title": "Submit news",
      "mode": "event",
      "event": "news",
      "node": "input/news",
      "submitLabel": "Queue news",
      "fields": [
        { "name": "headline", "type": "text", "label": "Headline" },
        { "name": "body", "type": "textarea", "label": "Body" }
      ]
    }
  ]
}
```

A `mode: "event"` form sends its fields to the selected active instance instead
of starting a new run. Multiple event forms can target different `event`/`node`
pairs. An external caller can do the same:

```sh
curl -X POST "$HOST/api/runs/$RUN_ID/events" \
  -H 'content-type: application/json' \
  -H "x-design-token: $TOKEN" \
  -d '{"event":"news","node":"input/news","data":{"headline":"..."}}'
```

`ctx.emit(name, data, {node})` queues an internal trigger, useful for polling
scripts and detection stages. `ctx.nextEvent()` returns
`{id, name, node, data, receivedAt, internal}`; `ctx.event` exposes the event
currently being handled. Event data is limited to 2 MiB and up to 1000 events
may wait in one instance queue.

`ctx.state` is a persisted JSON key/value store shared by initialization and all
event handlers. Use it for deduplication keys, cursors, watchlists and other
small durable state. Save large collections in project files and keep references
in state. State survives pause/continue and host restart/resume.

Checkpoint keys must be unique across events because checkpoints are pinned for
the life of the instance. Include the event ID, for example
`ctx.step(\`collect:${event.id}\`, ...)`. Use `ctx.state` for cross-event logic
instead of reusing a step key with different input.

## Scheduled tasks

Persistent workflows can register durable timers. The host stores the schedule
with the run, wakes it when due, and queues an internal event for `handle`:

```ts
await ctx.schedule.upsert({
  id: "daily-news",
  title: "Daily news poll",
  every: "1d",
  event: "news.poll",
  node: "schedule/news-poll",
  data: { source: "https://example.test/feed" },
});

const tasks = await ctx.schedule.list();
await ctx.schedule.remove("daily-news");
```

Use exactly one of `every`/`everyMs` for a recurring task, `delayMs` for a
one-shot delay, or `at` for an ISO timestamp. Recurring intervals must be at
least one second. A run supports up to 100 scheduled tasks. A schedule creates
or updates a `schedule` graph node and each firing produces an event whose
`node` is that graph node. The event data includes `taskId`, `scheduledFor`,
`firedAt`, and the task's `data` fields. Use `ctx.state` plus `event.id` for
idempotency.

Schedules fire while the persistent instance is running. Paused instances do
not accumulate one event per missed interval; when resumed, the next due task
fires once and advances to its next occurrence. A stopped/interrupted run keeps
its schedule definitions and catches up after Resume. The workflow can also
register tasks from user input, events, or an agent-written initialization step.

Persistent code is trusted local code. If it starts timers or child processes,
clear them on `ctx.signal` abort. Pause is a dispatch pause, not an OS-level
freeze. A host restart marks unfinished instances interrupted; inspect uncertain
effects before resuming.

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
