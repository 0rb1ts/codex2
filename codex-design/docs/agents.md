# Codex agent adapter — v1

`ctx.agent({key, prompt, instructions?, threadId?, model?, effort?, sandbox?, cwd?, maxToolCalls?})`
returns `{threadId, turnId, text, usage}`. key is a short run-local label.

The host connects over WebSocket `/rpc` on the shared Codex2 Unix socket.
It starts the packaged daemon when needed; bare DIY Codex2 builds can reuse their
installed Codex2 shared-backend starter. It never starts a private agent backend
per workflow. Closing the workbench closes its connection, not the shared backend.
It starts the daemon lazily when native metadata or model operations are needed, using the independent
Codex2 home. Opening the workbench, importing and previewing need no model call.
Provider, authentication and default model follow Codex2 configuration. Optional
model/effort overrides are forwarded using native app-server fields.

The panel's model control is a searchable dropdown with custom model entry.
It loads native model metadata and effective configuration, displaying the actual
current model ID and reasoning effort. Loaded conversation settings take priority
over current configuration; otherwise configuration and the catalog's declared
default are used. Merely displaying inherited values does not turn them into
global configuration changes. Selecting another model updates supported effort
choices; custom models remain usable if metadata is unavailable. Catalog/config
queries do not start an inference turn.

WebSocket transport handles the native handshake and framing. The explicit stdio
transport is retained for deterministic protocol fixtures; raw JSON lines are not
sent to a native WebSocket socket. The small WebSocket implementation is bundled
with the workbench, without adding runtime npm installation.

New worker threads use the execution directory selected for their run as cwd and
workspace-write by default. `sandbox` can be `read-only`, `workspace-write`, or
`danger-full-access` per call. Full Access also disables approval prompts for
that worker thread; the other modes keep on-request approvals.
`cwd` optionally selects an existing subdirectory of the run's execution directory,
using a relative or absolute path. Canonical paths are checked so symlinks cannot
move a worker outside the project. Each conversation retains its original directory;
start a new worker to use another directory. The saved worker record and graph
inspector expose the actual directory. Model configuration follows that directory.
`maxToolCalls` is an optional per-turn host budget (1–200) for completed command,
MCP, dynamic-tool and web-search calls. At the limit the host steers the worker to
return its required final format without more tools; after five additional calls
it interrupts the turn. The saved worker record and graph inspector show the count
and limit. An interrupted worker may leave no answer, so callers must handle that
case honestly rather than scoring it as a wrong prediction.
Custom orchestration runs with local OS privileges separately; the thread sandbox
is not a sandbox for orchestration code.

Give a saved threadId to continue its conversation. The host rejects concurrent
turns in the same thread. Different fresh threads can run concurrently. All
notifications, including tool events and reasoning offered by the backend, are
recorded and can be expanded in the workbench. Private model reasoning that the
provider does not supply cannot be recovered by this adapter.

The built-in design team uses saved conversations scoped to one workflow. The
Lead/architect is the user-facing coordinator and receives the shared canvas and
team-state summaries. Builder, Benchmark and Regression receive scoped handoffs
and own different files. Only the Lead and Regression agent can run workflows
through the documented tools; the Builder and Benchmark agent cannot. New user
messages during a running turn steer the same turn. See [team.md](team.md).

## Runtime management

The fixed agent panel exposes streamed messages, expandable raw tool events,
an input box and Stop. Users can steer an active worker or ask a completed worker
a followup. These are saved conversation messages, not temporary /btw questions.
Steering changes the worker's task but not its pinned workflow source. A followup
does not rewrite an already committed checkpoint; use a new run to consume new
results. Approval requests are separate, selectable/copyable disclosures with
explicit approve/decline controls. Unsupported server requests fail visibly.

The Supervisor uses native dynamic tools to inspect and manage its assigned run.
It is exposed by the running application, not the design editor. See
supervisor.md for scopes, event activation and usage accounting.

Capabilities beyond the current adapter (temporary /btw, arbitrary Supervisor policies, worktree
allocation, managed MCP configuration and artifact-aware budget policies) need
host adapters. Do not invent SDK methods for them. Use the API index and exact
types to distinguish available operations from planned additions.
