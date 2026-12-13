# Codex Design

Workbench version 0.6. The portable workflow/SDK format remains v1 compatible.

An independent workflow workbench. New designs start with one Designer sharing
the requirement canvas with you; the same agent owns source, UI, preview and
tests. Team mode is optional for large designs: a Lead can delegate implementation
to a builder and use benchmark/regression teammates. The design workspace is
deliberately only Canvas, Source and Preview; it is
not an instance manager. The standalone application is the runtime workspace,
with an instance rail, lifecycle controls, files, results and activity. Templates
stay reusable, while every instance pins its own source, graph, checkpoints and
files.

Requires Node 24 or later. The workbench has no npm runtime dependencies and does
not rebuild Codex. Model operations use the separately installed `codex2` and its
shared app-server. Opening the UI does not make a model request.

```sh
node codex-design/bin/codex-design.mjs
node codex-design/bin/codex-design.mjs new research
node codex-design/bin/codex-design.mjs list
node codex-design/bin/codex-design.mjs run research
```

The default URL is http://127.0.0.1:4180. `--port 0` selects a free port; `--open`
opens the printed URL. A running host is reused by subsequent commands. `run ID`
opens `/apps/ID` with only the application, inputs and execution inspection. It
does not force the design editor open and does not execute until Run is clicked.
Creation and import need no project directory. When submitting Run, choose an
execution directory using the path browser; each run can target a different
project. Resume retains that run's original directory.

To install the independent command from this directory:

```sh
npm install -g .
codex-design --help
```

This installs `codex-design`, not `codex`. Default local data is
`~/.codex2/design`; backend configuration and sessions use `~/.codex2`.
`CODEX_DESIGN_HOME` or `--home` selects workbench storage. `CODEX2_HOME` selects an
independent backend home; `CODEX_DESIGN_CODEX_BIN` overrides the `codex2` executable.
Official Codex credentials and history are not copied or modified by this package.

## Design team and shared canvas

One workflow contains portable `design.json`, `requirements.json`, `workflow.ts`
and `ui.json`, plus optional `flow.json` for its implementation diagram. The local
`binding.json` records the selected `solo`/`team` mode and the designer,
Lead/architect, builder, benchmark and regression threads. `team-state.json` is
host-owned and keeps the shared goal, task board, artifacts and decisions out of
the portable export.
Requirements are functional presets, not executable task definitions. Dashed
blocks mean unimplemented; implementation links and user acceptance are distinct.
Users can add/edit/delete blocks, connect them, drag them and inspect details.

The designer or Lead receives the canvas once, then only a compact semantic delta
when the canvas actually changes; unchanged turns carry no canvas payload. Both
can use `canvas_read` / `canvas_apply` for atomic requirement edits. Solo mode
uses native subagents only for independent, file-disjoint work. Team mode adds
the shared task board: the builder owns source/UI, the benchmark agent owns
`benchmarks/`, and the regression agent owns `benchmarks/results/` and `tuning/`.
The mode toggle lives in the conversation header; switching keeps both
conversations. See [team.md](docs/team.md). The design editor no longer hosts a
Supervisor; a Supervisor belongs to a running application instance.

The team composer supports the same everyday chat behavior as Codex web: Enter
sends, Shift+Enter and Ctrl/Cmd+Enter insert a newline, and the paperclip button,
drag-and-drop or clipboard paste attaches up to four images or text files. Text
files are inlined into the message; images are sent as native Codex image inputs
and rendered as thumbnails in the transcript. Type `/` for the command menu
(`/help`, `/status`, `/model`, `/effort`, `/compact`, `/pwd` and workspace
navigation). The panel can be maximized from its header and restored the same
way; closing the panel also leaves maximized mode. The composer is a single-line
box that grows with its content, keeps its tools in the inline toolbar, and shows
a Back to bottom control when new activity arrives while you are reading earlier
messages. `/status` includes the selected conversation's saved or live token
counts, context window and last-request context percentage when reported by the
backend; missing fields remain unavailable. The transcript uses the same
working/tool presentation as Codex web:
tool calls and commentary are grouped under a collapsible `Worked for …` row,
commands and outputs are rendered as readable blocks, and raw event JSON is not
shown for known tool types. **Load earlier messages** uses Codex web's 40-turn
pagination and prepends older turns without replacing the visible conversation.
It only appears when the server reports an older turn cursor; it never falls
back to replaying events that belong to turns already on screen.

The requirement canvas supports Shift/Ctrl/Cmd-click selection and group dragging.
After clicking the canvas, use Ctrl/Cmd+C/X/V to copy/cut/paste blocks, Ctrl/Cmd+D
to duplicate, Ctrl/Cmd+A to select all, and Delete/Backspace to remove a selection.
Copies preserve relationships within the selection and become unimplemented
presets; they do not inherit implementation links or human acceptance. Cutting
and pasting back into the same workflow preserves available IDs, implementation
links and connections to blocks still present. System clipboard access also
allows pasting into another workflow or tab; if denied, the current page keeps a
local clipboard. Ordinary text is never interpreted as canvas blocks.

Right-click a block for actions or **Connect to…**, then click its destination.
The connector on either side of a block also starts/finishes a connection, with a
live preview and Esc cancellation. Right-click an edge to edit its description or
delete it. Right-click empty canvas to add/paste at the cursor, arrange or fit.
These relationships describe requirements; they do not directly schedule agents.

Connections use rounded orthogonal routes with clearance around the actual block
bounds, including tall blocks, reverse links and feedback loops. Moving nearby
blocks recalculates affected routes, while unchanged routes are cached. Drag
updates are combined per animation frame. The live connection preview uses the
same routing rules. Labels are placed in nearby free space; long labels show an
ellipsis with the full text available on hover. Hovering a connection highlights
its route. Physically overlapping terminals show a blocked-connection hint until
the blocks are moved apart.

Ctrl/Cmd+Z undoes up to 30 local graph edits; Ctrl/Cmd+Shift+Z or Ctrl+Y redoes.
History is kept in memory for the open workflow and clears on reload, workflow
switch or external graph changes, so Undo cannot silently replace agent edits.
Unsaved form drafts block destructive canvas operations. Text inputs keep their
native shortcuts. The keyboard button or `?` on the canvas opens the shortcut list.

The builder edits real source and UI configuration. Valid saves update previews
live; local editor drafts survive changes and stale saves are rejected. The fixed
shell owns typography, layout, colors, errors, approval controls and agent chat.
The same document/table/cards/metrics/logs/form components render previews and apps.
When those components are insufficient, `ui.json` can switch to `mode: "custom"`
and point at `ui/index.html`. The custom app runs in a sandboxed loopback iframe
without workbench credentials, receives outputs and run status over a postMessage
bridge, and can send persistent events or workflow actions back to the host.

The Source view is an IDE-like tree with syntax highlighting for JS/TS, Python,
Rust, Go, JSON, YAML, TOML, INI/Dotenv, Shell, HTML/XML, CSS, SQL, GraphQL,
Dockerfile, Makefile and Markdown, plus open-file tabs, dirty drafts,
save/reload and **Open in IDE**.

Workflow code uses `step`, `parallel`, `repeat`, `agent`, `publish`, `log` and
`review`. Each run pins its source and UI, persists checkpoints/results, and can
be inspected, stopped or explicitly resumed after checking interrupted effects.
Persistent workflows set `persistent: true` and expose `handle(ctx, event)`; the
instance remains active while idle, accepts events through multiple named input
interfaces, keeps a durable `ctx.state`, and can queue internal triggers with
`ctx.emit`. Pause holds new event dispatch and queued events survive
continue/resume. See [workflow.md](docs/workflow.md).
Live `ctx.control()` values can be changed from a `mode: "control"` form or a
custom UI bridge without restarting the instance; use them for parallelism,
budgets and other runtime parameters.
Native worker conversations support viewing, steering and saved followups.
Reasoning and tool events are expandable; approval decisions require user action.

The redesigned workspace has consistent icons, light/dark themes, a collapsible
library, a resizable assistant, automatic block arrangement and graph fitting.
Run management shows progress, timing, reported tokens, worker conversations,
human reviews and a separate Supervisor. Review drafts, expanded details and
assistant drafts survive live updates and role changes.
Assistant responses render sanitized Markdown and include code-copy controls.

The [Supervisor](docs/supervisor.md) belongs to a running application, not the
design editor. It can inspect its assigned run, contact workers,
pause/continue dispatch and request cancellation through native dynamic tools.
Automatic event updates are optional and bounded (three per run by default).
Human acceptance and uncertain-effect recovery stay explicit user decisions.

## Templates and instances

The design workspace lists only templates. It has no global instance sidebar:
design is for shaping a workflow, not for managing a run history. The
standalone app at `/apps/ID` owns the instance rail and lifecycle controls.
`/apps/ID/full` mounts only the application surface for full-screen or embedded
use; the app toolbar links to it and preserves the selected `?run=` instance.
Templates can be deleted individually or in bulk from the library. Deletion is
refused while one of their instances or a design-team turn is active, and the
confirmation explicitly includes the saved instances that will be removed with
the template.
Templates can be renamed from the workspace header or the library row. Renaming
changes only the display name; the template ID, source, instances and team
conversations remain attached.
Its rail shows the current Template separately above the instances; opening the
app without `?run=` selects that template. The Workflow tab displays its latest
declaration, while selecting an instance displays the graph pinned to that run.
Starting an instance pins the current source snapshot and execution directory.
Template edits never rewrite a live or saved instance. Rerun creates a fresh
instance from the pinned source. Non-live instances can be deleted. See
[instances.md](docs/instances.md).

The app instance rail can create, select, pause, continue, stop, resume, rerun
and delete instances. Selecting a graph node can replay its checkpoint and
downstream work or send a saved input to its worker. The Files section browses
the execution directory and the pinned run directory, opens generated files in
the browser with syntax highlighting, saves text edits with revision checks,
and can open the target in an IDE.

Design can still run a **Test run** when the user wants to see the real
application. The test run opens the standalone app in a new tab and appears in
a compact recent-test-run strip in Preview. The architect also has a
`design_run` tool for regression testing after implementation changes.

## Implementation and live execution graphs

App preview and the standalone application now include a **Workflow graph**.
The design team maintains `flow.json` with the code, separately from user-authored
requirements. Tasks, workers, decisions, parallel groups, loops, reviews, artifacts,
input/output and notes have distinct presentations. Branch, feedback, containment
and data connections express their relationships without inventing a scheduler.

Each run pins that declaration. Real steps, agents, reviews and published outputs
populate the run's graph automatically, showing progress, failure, interruption
and reused checkpoints. `ctx.graph.node(key, options)` and
`ctx.graph.connect(from, to, options)` let code add meaningful new tasks, link
successors, record branch decisions and update small details as work is discovered.
The [graph manual](docs/graph.md) documents stable keys, parallel scopes, loop
iterations, result references and exact limits. Graph updates make no model calls.

Click nodes to inspect saved results, open the actual worker conversation or
complete a human review. Viewports and selections survive live updates; following
activity is optional. Groups can collapse, search covers all graph nodes, and only
nearby nodes and connections mount in the browser. Large results are displayed on
demand with full copy/download. Refresh restores the selected run from its URL.

Older workflows without flow.json show observed execution records; ask the
design team to add a declaration for the intended future structure. Existing saved
runs remain viewable. This does not reconstruct all branches of arbitrary source
or change running code when the diagram is edited.

Workflow code runs as trusted local code with the user's OS privileges. Codex
threads separately use read-only, workspace-write, or danger-full-access;
read-only/workspace-write keep on-request approvals while Full Access disables
them for that worker.
Import and preview never execute workflow code or install dependencies.

## Portability and interface disclosure

```sh
codex-design export research research.design.json
codex-design import research.design.json --id research-copy
codex-design check research-copy
codex-design docs
codex-design docs agents
```

Exports carry source and UI, excluding local bindings, credentials, conversation
history and run state. Import creates a new installation; existing IDs are never
overwritten. Embedded secrets hardcoded into source are still source: inspect the
bundle before sharing it.

The [interface index](docs/index.md) links to exact SDK types and topic manuals.
Each workflow receives its own copy for on-demand agent reading. HTTP routes are
documented separately. Unsupported capabilities are explicitly listed.

## Current boundary

This is the current working version of the new architecture. It does not migrate
old Blueprint runtime databases, reconstruct arbitrary code into an editable
execution graph, hot-swap running code, support arbitrary Supervisor policies,
allocate worktrees, enforce whole-workflow token budgets or implement persistent
cross-run business deduplication. Node replay is checkpoint-based, not a general
code hot-swap. The design conversation cannot edit host-owned files; browser edits are
limited to text files inside the selected instance root. Arbitrary custom
frontend code is intentionally outside the v1 UI contract. These need explicit
host APIs, not invented prompts.

See [architecture and next stages](../docs/codex-design-architecture.md).

## Validation

```sh
node --test codex-design/test/*.test.mjs
cd codex-rs/web-ui/frontend
node node_modules/@playwright/test/cli.js test tests/design.spec.js
```

Browser tests use a deterministic fake app-server process; they do not call a
paid provider. They exercise real HTTP, IPC, workflow execution, browser events,
native protocol adaptation and desktop/mobile views. The suite includes one
end-to-end team flow: architect delegates to the builder, the builder writes a
workflow, the architect runs it, the run stops at human review, the supervisor
inspects it, and the test verifies the same state through `/api/runs/:id` and
`/api/runs/:id/events`.

A separate real-model smoke on 2026-12-10 used `deepseek-v4.1-flash` at low
effort to build a parallel deterministic workflow, run it to `waiting_review`,
inspect it through the Supervisor, approve it, and verify `completed`, outputs
and `run.completed` in the standalone app. It consumed 223,236 tokens for the
architect and Supervisor. A second smoke exercised the new team path: the Lead
delegated benchmark authoring and regression execution, both cases passed, and
`team-state.json` retained the task board, artifacts and decision (383,266
tokens). A real-host failure/retry check also preserved the original error and
created a separate failed instance. Temporary smoke data was removed after
verification.

The production adapter connects to the shared Codex2 Unix socket with WebSocket
framing. Transport tests use a real local WebSocket server, including fragmented
messages, keepalives and reconnects. Bare DIY Codex2 builds reuse the installed
Codex2 startup helper when the packaged daemon is unavailable. No private
per-workflow backend or global official-Codex installation is introduced.

`public/markdown.js` is a prebuilt browser bundle, so runtime installation still
needs no npm dependencies. After editing its renderer source, run
`node codex-design/build-browser.mjs`; it uses the package's development dependencies
or the existing Web frontend tools in this checkout.

The Node WebSocket transport is prebuilt as `vendor/websocket.cjs` from pinned
`ws` (license in `vendor/WS-LICENSE.txt`). Rebuild it with
`node codex-design/build-transport.mjs` after installing development dependencies.
No runtime npm dependencies or optional native ws addons are required.
