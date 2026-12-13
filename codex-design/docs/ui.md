# Fixed application UI — v1

The host owns layout, colors, typography, navigation, chat, controls and errors.
Customize panel composition and data; do not generate a new frontend, inline
JavaScript, HTML or CSS. The same renderer powers live design preview and the
standalone app opened by `codex-design run ID`.

```json
{
  "panels": [
    {"id":"request","type":"form","title":"Summarize articles","fields":[
      {"name":"topic","type":"text","label":"Topic"},
      {"name":"limit","type":"number","label":"Maximum articles","value":10}
    ]},
    {"id":"articles","type":"table","title":"Articles","source":"articles","columns":["title","status","summary"]},
    {"id":"report","type":"document","title":"Summary","source":"report"},
    {"id":"usage","type":"metrics","title":"Statistics","source":"stats"},
    {"id":"activity","type":"logs","title":"Activity"}
  ],
  "preview":{"articles":[{"title":"Example article","status":"Ready","summary":"Preview only"}]}
}
```

All panels require a short unique id, type and title. Content keys (panel IDs,
sources and actions) allow 1–128 letters, numbers, `_`, `-`, `/`, `:` or `.`,
starting with a letter or number. CamelCase such as `reviewNotes` is valid.
`constructor` and `prototype` are reserved. Only workflow directory IDs require
lowercase `^[a-z][a-z0-9_-]{0,63}$`. source is a top-level key
updated by ctx.publish. Preview uses ui.preview; live app uses saved run data.

| Type | Contract |
| --- | --- |
| document | Strings render as sanitized Markdown with copyable code blocks; objects render as readable JSON |
| table | JSON array; columns is an optional array of object keys |
| cards | JSON array of candidate/verification entries; optional titleKey, statusKey, detailKey and columns |
| metrics | Object of label/value entries |
| logs | Bounded recent run activity; detailed records are available separately |
| form | fields with name, label, type (text/textarea/number/checkbox), value?; optional action or event mode |

`cards` is useful for analysis workflows that produce candidates or verification
records. The source is an array; each entry is rendered as a compact card with a
title, status pill, detail text and optional extra fields. The fixed shell owns
the card layout and colors, so the team can design the information structure
without generating arbitrary HTML.

A form's optional action selects a workflow.actions handler. Otherwise it invokes
run. Submit is disabled in preview; importing/previewing must not produce side
effects. Submitting a live form first opens the execution-directory picker.
Set `"mode": "event"` on a form to send its fields to the selected active
persistent instance instead. `event` names the trigger (default: panel id) and
`node` optionally names its graph input interface. Multiple event forms can
target different interfaces; they do not open the directory picker or create a
new instance. The button is disabled until a persistent instance is active.
Set `"mode": "control"` to apply fields as live runtime controls to the selected
active instance. Use number fields for parallelism and budget limits; the same
values are available to workflow code through `ctx.control()`.
Declared graph nodes can also carry a `controls` array; the node inspector then
renders its own live form, including range sliders and select menus, so the user
can tune the value at the exact stage shown in the graph.
The user may type an absolute path, browse from /, navigate up, click a folder,
or use arrow keys and Enter. A partial component filters sibling names (for
example /t); only a trailing slash enters it (/t/). Matching prefixes are bold.
The list has a fixed viewport; cached listings filter locally and stale requests
cannot replace newer input. Cancel preserves the form and starts no run. Invalid
directories show an inline error without clearing the selection. Every run pins
its selected directory separately from the workflow's input or source.
The standalone app has its own instance rail, input, run history, events and
agent inspection without mounting the design editor. The design workspace has
only Canvas, Source and Preview; Preview can start a **Test run** that opens the
standalone app and shows a compact recent-test-run strip.

The design team panel is resizable and can be maximized from its header. Its
composer sends on Enter, inserts newlines on Shift+Enter or Ctrl/Cmd+Enter, and
accepts image or text attachments through the paperclip, drag-and-drop or
clipboard paste. Attachments are previewed above the input and cleared after
sending. A slash menu provides the same host actions as the visible controls
(status, model/effort, compact, canvas/source/preview navigation and test-run
actions). Tool calls, intermediate text and agent output keep the existing
transcript styling; the composer does not render arbitrary HTML.

## Custom application mode

When the fixed component set is too restrictive, a workflow can ship its own
frontend. Create the HTML entry first, then switch `ui.json`:

```json
{
  "mode": "custom",
  "custom": { "entry": "ui/index.html" },
  "panels": []
}
```

Local stylesheet links and classic script `src` references are inlined from the
workflow source bundle. Put `ui/index.html`, `ui/styles.css` and `ui/app.js`
beside the other workflow files. The entry must exist before `ui.json` switches
to custom mode; an invalid switch is rejected atomically. Module imports and
remote scripts are not bundled, so keep the custom app self-contained.

The custom document runs in a sandboxed iframe on a separate random loopback URL.
It has no workbench token or parent DOM access, while its own origin can use
storage, native forms, popups, downloads, workers, network requests and remote
assets. Inside the normal workbench, the iframe sandbox blocks top-level
navigation so the app stays inside its application window. Full screen opens the
app in a separate tab without the iframe sandbox. It may render arbitrary
HTML/CSS/JS, dropdowns, subpages, charts and its own layout.

The host sends state after load and whenever the run changes:

```js
addEventListener("message", event => {
  if (event.data?.type !== "codex-design:state") return;
  const { outputs, run, preview, project, fullscreen } = event.data;
  render(outputs, run, { preview, project, fullscreen });
});
parent.postMessage({ type: "codex-design:ready" }, "*");
```

The iframe can send user actions back through the same bridge:

```js
parent.postMessage({ type: "codex-design:event", event: "news", node: "input/news", data: { headline } }, "*");
parent.postMessage({ type: "codex-design:action", action: "refresh", input: { force: true } }, "*");
```

`codex-design:event` queues typed input for the selected active persistent
instance. `codex-design:action` starts a new pinned instance from the current
template using the current execution directory and invokes `workflow.actions`.
`codex-design:control` sends `{ values: { ... } }` to the active instance and
updates `ctx.control()` values without restarting it.
Preview mode rejects both mutations. The host keeps the instance rail, pause/stop
controls, activity inspection and file browser around the custom application.

Open `/apps/ID/full` to mount the application without the library, design header,
instance rail, tabs, toolbar or agent panel. Add `?run=RUN` to pin a saved
instance; without it the app shows the template preview. The normal application
toolbar exposes the same URL as **Full screen**. In this route the custom UI
receives `fullscreen: true` in `codex-design:state`, while host review cards and
run errors remain available when present.

## Workflow graph

App preview and standalone apps provide Overview, Workflow, Results and Activity
sections; the standalone app also has a Files section and a left instance rail.
Overview places metrics above the main document (the first document,
or first table when there is no document) and a run-configuration column.
On desktop, Overview fills the available workspace: metrics span the top row,
and the main result and run configuration share the remaining height in a 2:1
column layout. Their rectangular cards align at the bottom; long content scrolls
inside the cards rather than extending the dashboard beyond the screen. Narrow
panes stack these groups and initially collapse
run settings when a published main result exists. Settings remain editable, and
the Run button always stays outside the collapsible area. New apps without results
and wider panes initially show the settings; live updates preserve field values and
the user's disclosure state. The configuration column scales with the workspace;
long field lists scroll within the settings disclosure, keeping Run accessible.
Results contains all published documents and tables, with metrics first, the main
result before supporting material, and an evenly sized rectangular card grid
with internal scrolling on desktop. The dashboard uses the full available pane
width; document text retains a bounded reading width inside each card. Long or
structured metric values use smaller text and extra room rather than oversized
headline numbers. These rules depend on panel types and available pane width,
not workflow IDs or content keys. Document strings still use sanitized Markdown;
tables and code scroll within their content area on narrow screens. Activity
shows execution records. The Workflow section provides the built-in **Workflow graph**.
It renders flow.json before execution and the pinned run's live
graph during execution. It supports node details, saved results, worker chats,
human decisions, group collapse, search across the complete graph, zoom/pan and
optional Follow activity. Runtime updates preserve the user's viewport and
selection. Only nearby nodes are mounted; workers' transcript history is not
loaded by displaying the graph. See graph.md. The graph can be hidden for compact
everyday use; it does not replace form, table or document panels.

In an instance, selecting a node also exposes **Replay node**, **Send input** and
**Files**. Replay invalidates that checkpoint and downstream checkpoints, reuses
earlier completed work, and starts a new process from the pinned source. Send
input is a saved follow-up to the node's worker, not a temporary question.

## Source IDE

The Source view is a directory tree with open-file tabs and syntax highlighting
for JavaScript/TypeScript, Python, Rust, Go, Java/Kotlin/Swift, JSON, YAML,
TOML, INI/Dotenv, Shell, HTML/XML, CSS, SQL, GraphQL, Dockerfile, Makefile and
Markdown. Common workflow config files are part of the portable source bundle,
not hidden beside it. The editor keeps local drafts, rejects stale saves and can
open the workflow directory in an external IDE. `Ctrl/Cmd+S` saves the active
file. Text fields keep their native shortcuts.

## Instance files

The standalone app owns the instance rail. It lists only instances of the
current template and exposes New, Pause/Continue, Stop, Rerun and Delete. Select
turns the rail into multi-select mode; only settled instances can be selected,
and the selected set can be removed in one confirmed batch. The
main area keeps Overview, Workflow, Files, Results and Activity for the selected
instance. Files can browse the execution project or the pinned run directory;
text files up to 2 MiB open in a highlighted editor with revision checks. Run
state files are read-only in the browser. See instances.md.

## Requirement blocks

requirements.json contains `{nodes: [], edges: []}`. Each node has id, title,
description and optional acceptance, position `{x,y}`, kind (visual node type),
implementation (array of code/step references), verified (boolean). The block
inspector's **Visual node type** selector supports `task`, `agent`, `decision`,
`parallel`, `loop`, `review`, `input`, `output`, `artifact` and `note`. Missing or
unrecognized kinds display as `task` without rewriting the saved graph. Saving
the inspector stores the selected kind. Kind changes appearance only: they do
not define execution behavior or invalidate implementation/acceptance records.

Each kind has a subtle semantic tint, a distinct existing SVG icon and different
corner radii. The default task has a pale blue tint. Shapes preserve the 226px
block width, saved coordinates, readable text and both connection ports; they
do not clip the interactive block. Colors adapt to the light and dark themes.
New blocks are unimplemented and get a prominent dashed border.
implementation marks an association with a solid border, not proof of
successful execution. verified is an explicit acceptance record reported by the
editor, labeled **ACCEPTED BY USER** with a pale green status indicator; it is not
equivalent to host-tested correctness or an executed node. Acceptance alone
does not turn an unimplemented block's dashed border solid. **NEEDS UPDATE**
takes precedence over the acceptance indicator when requirements have changed.

Edges `{from,to,label?}` represent user-described functional relationships.
They do not impose execution dependencies. workflow code determines ordering,
conditions and concurrency. Source snapshots retain the requirement version
actually used in a run. The design editor preserves unsaved drafts on conflicts.

## Sketching ideas

Choose a type beside Add block, double-click empty canvas to place it, or press N
while the canvas has focus. Notes capture reasoning and open questions; decisions,
agents, input/output blocks and loops describe the intended roles. Add next makes
a connected successor without reopening the relationship picker. A decision's
Yes / No branches action creates two labelled branches. A parallel block's
Add 3 agent workers action sketches three branch-connected agent nodes. These
presets describe intent; they never start agents or execute code. Runtime
parallelism still comes from `ctx.parallel(...)` plus `ctx.agent(...)` in the
workflow source.

Nodes optionally store `inputs`, `outputs` and `constraints` as text (up to 4000
characters each). They appear under Inputs, outputs & constraints in the
inspector and as small badges on the canvas. Changes to this intent mark linked
implementations as needing review, just like purpose or acceptance changes.

`parallel` and `merge` are design-intent blocks, not runtime operators. A
parallel block stores `workers` and `queueCapacity`; a merge block stores
`batchSize`, `flushAfterMs` and `workers`. These fields tell the design team
what flow control the implementation should provide: bounded concurrency,
backpressure, batching and a timeout flush. The workflow source remains free to
implement them with `ctx.parallel`, queues, semaphores or another mechanism.
The canvas never executes these blocks.

The canvas does not provide phase frames or range containers. Older designs that
still contain `kind: "phase"` nodes or a `groups` array are cleaned up when the
design is opened: phase nodes and their connections are removed, and the stale
`groups` data is dropped. Ordinary blocks are preserved.

Relationships optionally store `kind`: `sequence`, `data`, `branch`, `dependency`
or `feedback`. The connection editor exposes the kind and label; labels describe
conditions or passed data, and dashed lines distinguish dependencies and retries.
Code remains responsible for actually implementing these relationships.
