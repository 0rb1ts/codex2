# Templates and instances — v0.5

A **template** is the reusable workflow directory: requirements, source, UI
configuration, flow declaration and team binding. An **instance** is one
execution pinned to a source snapshot, execution directory, input, checkpoints,
graph, outputs and files.

## Pinning

Starting an instance copies the template's portable files into
`runs/RUN/source` and records the revision. Later template edits only affect
future instances. Resuming and rerunning an instance use its pinned source, not
the current template. A rerun creates a new instance with `rerunOf` and the old
input/project.

The instance list lives in the standalone app, not in the design workspace. The
design sidebar lists templates only. Design can start a **Test run** to open the
real app in a new tab, and Preview shows a compact recent-test-run strip; it
does not become a run manager. The app rail keeps the current **Template** above
its instances. Opening `/apps/ID` without `?run=` selects the template, whose
Workflow tab shows the latest declared graph without execution data. Selecting
an instance shows its pinned graph; clicking Template returns to the current
declaration and uses `?view=workflow` so refresh keeps the graph open. Template edits do not change an
existing instance's graph or source.

The architect can call `design_run` with an execution directory to start a
pinned regression-test instance and receive its status, step counts, pending
reviews, outputs and usage. The builder cannot start runs.

## Controls

| Action | Effect |
| --- | --- |
| Pause | Holds future step/agent dispatch and new persistent event delivery in the live process |
| Continue | Releases paused dispatch and delivers queued persistent events |
| Stop | Interrupts agents and terminates the workflow process |
| Resume | Reopens an interrupted/cancelled/failed pinned instance |
| Rerun as new instance | Creates a fresh instance from the pinned source |
| Delete instance | Removes a non-live instance directory |
| Delete selected | Removes multiple settled instances after one confirmation |
| Replay node | Invalidates that node's checkpoint and downstream checkpoints, then resumes; completed earlier work is reused |
| Send input | Sends a saved follow-up to the node's worker conversation |

Replay is checkpoint-based. A graph node with no checkpointed step cannot be
replayed independently; replay its parent step or rerun the instance. A replay
clears saved reviews reachable from the replayed node so human gates are asked
again. Custom input is available through `ctx.input(key, fallback)` and is
passed to workers created by the replayed step.

Persistent instances stay live after initialization and show `Waiting for
event` while idle. Event input forms and `POST /api/runs/RUN/events` add typed
events to their queue. Events keep queuing while paused and are delivered in
order after Continue. State, completed checkpoints and the event queue are saved
in the instance, so Resume continues an already initialized persistent
workflow. See [workflow.md](workflow.md) for the event API.

The queue is durable across pause, Stop and host restarts. The first 1000
events stay in `state.json`; later events spill to `queue/event-*.json` under
the instance directory, up to 20,000 events / 128 MiB. Events may also be
queued while an interrupted, cancelled or failed instance is not live, then
delivered after Resume. `GET /api/runs/RUN/queue` inspects the durable queue;
`DELETE /api/runs/RUN/queue` clears pending events without deleting current
work or checkpoints. Rerun is intentionally fresh and does not inherit the old
queue.

Controls are a last-write-wins register rather than an unbounded FIFO: the
latest values are saved with the instance and are applied immediately when it
is live, or at startup when it resumes. Recent patches remain available through
`GET /api/runs/RUN/controls` and `ctx.controlHistory()`. A workflow that needs
one action per change should use events instead of controls.

## Instance files

The Files panel has two roots:

- **Project** — the execution directory selected for the instance.
- **Instance** — the pinned run directory, including `source/`, `state.json`,
  `events.jsonl` and generated files.

Paths are resolved inside the selected root; symlinks that escape the root are
rejected. Text files up to 2 MiB can be viewed and edited in the browser with
optimistic revisions. Binary and oversized files are listed but not edited.
`Open in IDE` launches the configured editor (`CODEX_DESIGN_EDITOR`, default
`code`) at the directory or selected file.

## Dynamic graph and files

The instance graph combines the pinned `flow.json` declaration with observed
steps, workers, reviews, outputs and `ctx.graph` updates. Selecting a node shows
its saved result, worker conversation and actions. Generated files can be
opened from the Files panel; a node's `Send input` or `Replay node` action is
available only when the node has a worker or checkpoint.
