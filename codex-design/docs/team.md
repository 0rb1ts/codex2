# Design conversations — v0.6

The design workspace is a shared canvas plus one or more design conversations.
New designs start in **solo mode**: one **Designer** owns the whole loop from
requirements to implementation, preview and tests. Team mode is optional for
large designs; it adds a **Lead / Architect** and internal **Builder**,
**Benchmark** and **Regression** specialists. Neither mode is a workflow runtime
supervisor. A Supervisor belongs to a running application, not to the design
editor.

## Roles

| Role | Owns | Can edit | Cannot do |
| --- | --- | --- | --- |
| User | Intent, canvas, acceptance | Canvas, source drafts, app instance controls | Claim model output is verified |
| Designer (solo) | The complete design loop | Canvas tools, `flow.json`, source files, UI, `design_check`, `design_run`, `design_regression_run` | Edit host files or the workbench |
| Lead / Architect | Priorities, canvas, delegation, final acceptance | `requirements.json` through canvas tools, `flow.json`, source files, `design_run`, team decisions | Edit host files or silently do another role's work |
| Builder | Scoped implementation handoff | `workflow.ts`, `workflow.mjs`, `ui.json`, `flow.json`, helper source | Edit the shared canvas, `benchmarks/`, `tuning/`, `design.json`, `binding.json`, `sdk.mjs`, `interfaces/` |
| Benchmark | Benchmark authoring | `benchmarks/**` | Edit source, UI, canvas, team state, or run workflows |
| Regression | Regression execution and tuning evidence | `benchmarks/results/**`, `tuning/**` | Edit source, UI, benchmark definitions, canvas, team state, or approve human gates |

All roles are saved native conversations in `binding.json` (`designer`,
`architect`, `builder`, `benchmark`, `regression`). `binding.mode` is `solo` or
`team`; an older binding with a specialist thread and no mode is treated as
team, otherwise it is solo. Switching mode keeps both conversations, so you can
return to the canvas with either one. The workbench never copies official Codex
history.

In solo mode the Designer receives the request and can use native subagents for
independent, file-disjoint work; it should not create a fixed role team. In team
mode the user does not need to coordinate specialists one by one. The Lead receives
the user request, reads the shared team state, decides whether a small direct
edit is enough, and delegates only the parts that need a specialist. Specialist
conversations remain inspectable for debugging, but the normal input is the Lead.

## Shared team state

`team-state.json` is host-owned and is not exported or editable by agents. It is
the alignment layer between roles:

- current goal and recent goals;
- task records with role, status, target files, result, usage and changed files;
- artifact references such as benchmark cases, regression reports and source changes;
- Lead decisions and notes.

Every Lead turn receives a bounded team-state summary. Every delegation receives
the same summary plus its own active task ID. Specialists should call
`design_team_state` when they need the full board. The Lead can call
`design_team_note` to record a decision or artifact reference.

This avoids the common failure where the Lead says one thing, the Builder changes
another, and the Regression agent evaluates a third. The host writes task
lifecycle updates; specialists cannot rewrite the board.

## Shared canvas

The first architect turn includes a bounded full canvas snapshot as task data.
Later turns include only a compact semantic delta when the user changed the
canvas; an unchanged canvas produces no payload. The delta omits unchanged
nodes/edges and ignores node positions, so dragging alone does not inject
anything. If more than 40 semantic items changed, the host sends one fresh full
snapshot that explicitly supersedes earlier snapshots. The architect can call:

The canvas is a design contract shared with the user, not the execution plan.
`parallel` and `merge` blocks describe intended concurrency, backpressure,
batching and timeout behavior. The builder implements those requirements in
workflow code and may choose a different topology; record meaningful deviations
with the user instead of treating canvas nodes as a scheduler.

```json
{"tool":"canvas_read","arguments":{}}
{"tool":"canvas_apply","arguments":{"operations":[
  {"op":"add","id":"intake","kind":"input","title":"Collect input","description":"Read the brief"},
  {"op":"add","id":"plan","kind":"agent","title":"Plan"},
  {"op":"connect","from":"intake","to":"plan","kind":"data","label":"brief"}
]}}
```

Operations are `add`, `update`, `delete`, `move`, `connect` and `disconnect`.
A batch is atomic and validated by the same store as a manual canvas save. The
tool cannot write `requirements.json` directly. The builder is rejected if it
calls a canvas tool.

`flow_apply` edits the implementation diagram (`flow.json`) with `add`,
`update`, `delete`, `connect`, `disconnect` or `replace`. It describes intended
structure; it does not schedule work. A node can declare live parameters through
`fields.controls`; for example, a parallel node can expose its worker count:

```json
{"tool":"flow_apply","arguments":{"operations":[
  {"op":"update","id":"summaries","fields":{"controls":[
    {"key":"summaryParallelism","label":"Parallel workers","type":"range","min":1,"max":16,"step":1,"value":4}
  ]}}
]}}
```

The builder should read those keys with `ctx.control()` and avoid adding a
control the workflow never consumes. Use key prefixes for node-specific values.

## Delegation

For a substantial change the architect calls:

```json
{"tool":"design_delegate","arguments":{
  "role":"builder",
  "task":"Implement the result panel and publish candidates",
  "files":["workflow.ts","ui.json","flow.json"],
  "context":"Keep the fixed shell and use a table for candidates"
}}
```

The host sends the selected specialist a scoped brief with the canvas context,
the shared team-state summary, target files and constraints. The specialist
works in the same workflow directory and returns changed files plus evidence.
Small changes may use `design_write_file` directly.

For benchmark authoring:

```json
{"tool":"design_delegate","arguments":{
  "role":"benchmark",
  "task":"Create cases for empty input, duplicate items and the normal path",
  "files":["benchmarks/cases.json"]
}}
```

The benchmark agent writes `benchmarks/cases.json` and optional fixtures. The
canonical shape is:

```json
{"version":1,"cases":[{"id":"empty","name":"Empty input","input":{"items":[]},"expect":{"status":"completed","contains":["totalCharacters"]}}]}
```

`design_regression_run` evaluates `expect.status`, each string in
`expect.contains`, and optional `expect.equals` against saved outputs. A case
without an expectation passes only when it completes; a review gate is reported
as blocked rather than silently approved.

For regression:

```json
{"tool":"design_delegate","arguments":{
  "role":"regression",
  "task":"Run the current benchmark cases and recommend the smallest safe change",
  "files":["tuning/recommendations.json"]
}}
```

The regression agent can call `design_regression_run` with a real execution
directory. The host runs at most 20 cases, writes a report under
`benchmarks/results/`, and records the report as an artifact. The agent writes
recommendations under `tuning/`; it does not edit source. The Lead decides
whether to ask the Builder to apply the change.

`design_list_files`, `design_read_file`, `design_write_file`, `design_check`,
`design_team_state` and `design_status` are available to the team, subject to
role ownership. `design_check` runs `node --check` only; it does not execute the
workflow. The Lead and Regression agent can use `design_run`; Regression also has
`design_regression_run`. `design_run` starts a pinned test instance in a real
execution directory and waits for completion, failure or human review.
`design_regression_run` runs a bounded suite and writes a report. The Builder
cannot start runs.

The builder can compose the fixed `document`, `table`, `cards`, `metrics`,
`logs` and `form` components. `cards` is intended for candidate/verification
entries: the team designs the information structure, while the host owns the
card layout and colors.

## Boundaries

The team cannot edit `design.json`, `requirements.json` (except through the
architect canvas tools), `binding.json`, `team-state.json`, `sdk.mjs`,
`sdk.d.ts`, `interfaces/`, credentials or the workbench. The Lead and Regression
agent may execute a workflow only through the documented run tools; the Builder
and Benchmark agent must not execute workflows or start model requests. No role
installs dependencies or runs arbitrary network commands, and no role may claim
that a preview executed code. The fixed application shell owns layout, colors,
typography, navigation, approvals and errors; the Builder only composes the
published components and data sources.

In solo mode the workbench shows the Designer as the normal conversation. In
team mode it shows the Lead, with specialists as inspectable team activity. A
delegation updates the specialist transcript, the team-state board and the
canvas/source through normal SSE invalidations. Switching modes or roles
preserves each draft independently.

## Composer

The team conversation uses the same composer conventions as Codex web:

- Enter sends; Shift+Enter or Ctrl/Cmd+Enter inserts a newline.
- The paperclip button, dropping files on the panel, or pasting an image
  attaches up to four files. Images (PNG/JPEG/GIF/WebP, 1.5 MB each) are sent as
  native Codex image inputs. Supported text files (256 KB each) are appended to
  the message inside explicit `--- Attached file: NAME ---` fences.
- The composer starts as one line and grows up to 240 px. Its tools live in the
  inline toolbar, and a Back to bottom control appears when activity arrives
  while you are reading earlier messages.
- The transcript follows Codex web's presentation: user messages are right
  aligned bubbles, assistant text is Markdown, reasoning is a quiet note, and
  tool calls plus commentary are grouped under a collapsible `Worked for …` row.
  Expanding a tool shows its command/arguments and output as readable blocks
  rather than raw event JSON.
- **Load earlier messages** follows Codex web's turn pagination: it requests the
  next 40-turn page and prepends those turns while keeping the current reading
  position. It never replaces the already visible conversation, and it is hidden
  when the server reports no older turn cursor. It does not replay older events
  from turns that are already visible.
- A message may contain only images. Attachments stay in the per-role draft
  until sent or removed; `/clear` removes both text and attachments.
- Typing `/` opens the command menu. Arrow keys move, Tab completes and Enter
  runs. `/status` reports the active workflow, role, thread, model, effort,
  canvas, source, instances, directory and the selected conversation's reported
  token usage. Usage is restored from the local workbench record after reload;
  unknown fields display as unavailable. `/model [id]` and `/effort [level]`
  set the next request directly; without an argument they open the picker.
  `/compact` asks the backend to compact the current role thread. `/rewind`
  removes the last completed prompt and every later turn from that role
  conversation, then returns the prompt to the composer; workflow files, canvas
  edits, run records and team state are unchanged. `/canvas`, `/files`,
  `/preview`, `/run`, `/open`, `/export`, `/stop`, `/pwd`, `/help` and `/clear`
  mirror their visible workbench actions.
- A message beginning with `//` escapes the slash and is sent literally as `/`.
- The header maximize button gives the conversation the full workspace; it
  hides the canvas and editor without changing drafts or transcripts. Closing
  the team panel also restores the normal workspace layout.

These controls do not bypass role boundaries: commands only invoke the same
host actions available in the UI, and the builder still cannot start runs.
