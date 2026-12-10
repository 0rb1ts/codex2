# Blueprint design workspace

The legacy Blueprint Web page is retired. It is no longer served by codex-web.
New work uses the independent [Codex Design workbench](../codex-design/README.md).
Existing source, native backend APIs and saved data are retained for inspection;
the following text documents the historical interface, not the current Chat UI.

Blueprint mode is a project **session workspace**: one session owns its editable
blueprint, a Blueprint agent conversation and a Supervisor conversation. Users
and both agents edit the same persistent graph. A project directory can contain
many independent sessions, just like Chat. A reusable template library is not
the primary navigation model.

The Blueprint agent helps create tasks and refine the plan. The Supervisor is a
real persistent agent with its own history and the same graph tools; it can
inspect the plan, coordinate authorized work through `workflow_runtime`, and
discuss evidence with the user. It is activated by user messages and bounded,
deduplicated exception/completion events from the host. Publishing records a
graph version and does not start execution; **Start run** starts the saved plan.

The host dispatches persisted workers in dependency order, reuses completed
nodes, serializes conflicting workspaces, and bounds retries, rework cycles and
worker token consumption. A run uses its own plan snapshot. Semantic design edits
pause further dispatch; **Apply saved plan** invalidates affected attempts and
requires Resume. Node positions and historical agent metadata do not trigger
this pause. A replacement cannot accept an older attempt's late report.

The workspace has two explicit stages: **Design blueprint** for constructing
tasks and dependencies with the Blueprint agent, and **Manage execution** for
running and supervising that saved plan. Execution shows overall progress and
filters for all tasks, working tasks and tasks needing attention. Each row explains
its current state or prerequisite blocker. The overview initially mounts at most
60 rows, with an explicit Show more action; the graph still shows the full plan.
The Blueprint agent and Supervisor have separate, labeled toolbar entries and
descriptions of their responsibilities.

In **Inspector → Execution**, managed nodes show host state, attempts, reports,
worker conversations and intervention receipts. **Send intervention** queues
instructions for that exact running attempt; **Accepted** means Core accepted
the steer, not that the agent has followed it. **Stop node** interrupts execution;
**Retry node and dependants** preserves unrelated results. The Supervisor can do
the same management actions through its tool. The panel's **Ask Supervisor**
sends a question with the selected run/node identity to its persistent conversation.

A gate shows **Human review required**, acceptance criteria and dependency
evidence. Choose **Approve** or **Reject**, with a reason for rejection. Decisions
are tied to the reviewed inputs, and become invalid when those inputs change.
Agent metadata cannot approve a gate.

Node execution separates the task contract and workspace, current result,
validation and artifacts, prerequisite results, interventions, work attempts and
Supervisor coordination. Raw IDs remain inside technical disclosures. Live
updates preserve expanded sections, review notes, focused inputs and scroll.

`/btw [question]` opens a temporary, read-only conversation from the source's
context snapshot. It uses an ephemeral native thread and streams in a separate
panel without adding messages to the source, a persistent session, Web branch
metadata, preferences or task memory. Closing interrupts only that temporary
request, releases the subscription and clears its display and listeners. It
does not receive subsequent source updates automatically. `/side` remains an
explicit persistent question branch. The old Ask aside toolbar action is removed.

Managed workers, including completed ones, now open a full Chat composer through
**Open node conversation** in Execution. On the Blueprint page it opens inside
the main execution workspace, with a task navigator and Back to execution,
instead of a modal over the graph. It uses the worker's original persistent
conversation, workspace, streamed responses, Working sections, tool disclosures
and attachments. The parent design/Supervisor draft stays separate.

- During an active turn, sending adds input to that same turn, with a durable
  delivery receipt. It does not start a parallel turn in the same worker.
- When idle, **Discuss result** starts a saved read-only discussion in the same history. The accepted
  task result and human gate decisions remain valid. The host temporarily applies
  read-only filesystem permissions without command approvals and restores the
  previous permissions afterward. A question cannot call `workflow_report` or
  control the workflow. This does not reclassify external MCP tools as read-only.
- **Continue work** starts an explicit new attempt using the same thread and
  working directory. It invalidates affected downstream results and human reviews,
  waits for affected workers to stop, and retains unrelated completed results.
  It can reopen a completed run unless a newer run is already active. The node
  produces a new report before downstream work can proceed.
- **Stop** addresses the current managed attempt, including a queued question.
  Retrying a request after a lost response reuses its client message ID. A queued
  message is not displayed as delivered until Core accepts it.

The Supervisor can use `workflow_runtime` with `action: message`, `node_id`,
`text`, and optional `mode: question|continue|auto`. `auto` steers an active turn
and otherwise asks a question. Answers arrive as bounded host messages; the
Supervisor can also use `action: message_read` and `node_id` to read the latest
receipt and answer, without searching rollouts or repeatedly polling. Answers
are projected to at most 8 KB; the full conversation remains in the worker's
history. Messages from the Supervisor are labeled **Supervisor** in worker chat.

Old attempts remain available for read-only questions. Continuing work from a
superseded worker is rejected; use the node's current worker. External ephemeral
CLI logs remain historical records and cannot become editable conversations.

After backend interruption, uncertain attempts require explicit recovery.
Resuming does not silently repeat them. Inspect effects and choose the explicit
acknowledgement/retry action or cancel. See
[runtime implementation and current boundaries](blueprint-runtime-implementation.md).

## Web

Use the **Chat / Blueprint** mode switch, the **Blueprints** toolbar button, or
`/blueprint` / `/workflow`. Blueprint mode lives on its own `/blueprints` page,
not in a dialog over ordinary conversations. **Normal mode** returns to Chat.
The workspace reuses Chat's actual project/session sidebar, directory picker,
search, hidden projects, archive controls and project bulk deletion. Use **New
session** and choose a working directory, or the directory's **+** button. A new
session starts empty and does not require naming a separate blueprint document.
**Toggle sessions** closes or reopens the sidebar.
The right panel separates **Agents** from **Inspector**. Agents contains the
**Blueprint agent / Supervisor** switch, the active conversation and its
**MODEL**/**EFFORT** controls. Inspector contains the node's **Definition** and
**Execution** tabs, plus Blueprint, Workspaces and Connections. Conversation roles
are not peers of these inspection tabs. Model controls belong to the active
agent conversation and are hidden in Inspector. Switching panels preserves the
conversation, draft, selected node and inspector tab; switching roles or sessions
keeps their histories and model settings separate. Supervisors do not appear as
duplicate top-level sessions. Both model controls remain usable on narrow screens.
Project hiding and folding are independent in Chat and Blueprint mode. Existing
Chat visibility preferences stay with Chat. Restoring a hidden project uses only
the current mode's session source and verifies bindings before adding rows.
The project and selected session are in the URL, so reloading restores the same
workspace without creating another conversation. Chat mode remembers its own
last conversation and excludes blueprint-bound threads from ordinary lists,
search results and project bulk deletion. This classification comes from durable
backend bindings, not session titles or browser-only labels.

Session listings skip stale bindings whose conversations have been deleted or
are no longer readable as a thread. They do not discard the other sessions in
the page. Role recovery tries the remaining bound conversations before creating
a replacement; database and connection failures remain visible errors.

Create a blueprint session and use **Add task** to add
tasks, human gates or groups. Edit objectives and acceptance in the inspector,
then connect prerequisites in its **Connections** tab. Groups organize nodes; they
are not executable tasks.

The empty canvas's primary action is **Plan with Blueprint agent**. Describe the
goal in that conversation, for example: "Inspect this project, split the work into
tasks and add the dependencies to the blueprint. Do not execute it yet." The agent
uses `blueprint_read` and `blueprint_apply` to save structured nodes and connections;
the resulting project notification updates the canvas while the turn is running.
A prose answer alone does not create nodes. Manual editing remains available for
the user to refine the same plan.

The node's **Agent configuration** section records its role, model and reasoning
effort. Empty model/effort fields inherit the Supervisor's applied settings for
future attempts. Saving a node does not start it; Start run authorizes dispatch.
Additional settings supplied by the
designer are retained when editing these fields.
The **Agent model** field accepts a custom ID and has a **Model list** picker
using the backend's model catalog. Its effort choices follow the selected model's
advertised capabilities. Existing custom models and saved effort values remain
editable when the catalog changes or is unavailable. These node definitions are
separate from the active conversation's MODEL/EFFORT controls.

Select a node and open **Execution** in Inspector to view its recorded activity.
**Definition** contains only the editable task and agent configuration. Execution
is a separate read-only panel, rather than a section mixed into the definition. It
shows the saved agent-reported status, executor, worker IDs, artifacts, validation
results, errors and other recorded metadata. The canvas includes the reported
status. Nodes without records show **No reported status**; this is not proof that
they have never run. Declared workspace paths remain distinct from any actual
directory recorded by the Supervisor. Configuration drafts are not execution
evidence: the panel always reads the saved node, and shared updates preserve its
expanded metadata disclosure.

The Supervisor can record evidence in `node.agent`, preserving existing settings,
for example `status`, `executor`, `agent_id`, `artifact`, `command`, `result`,
`verification`, `note` and timestamps when known. These are agent reports, not
host-verified run/attempt records or an automatic scheduler. Existing metadata
is visible without migration; **Saved agent metadata** exposes the complete
record and a copy button.

When a record has an explicit `agent_id`, `thread_id` or `worker_thread_id`, use
**View worker conversation** to inspect that session in a read-only viewer.
Plural `agent_ids`/`thread_ids` and the same fields nested in `agent.execution`
are supported. The viewer uses metadata and paged history reads, never resumes
the worker or acquires its writer. Expand Working and individual tools for saved
activity, and use **Refresh conversation** for new records. Closing releases the
viewer without changing either Blueprint/Supervisor conversation. Missing worker
histories first try a matching external CLI log, then show a retryable error if
neither source is available. The node's saved evidence remains intact.
Only the selected worker is loaded on demand; the graph does not poll or download
all worker histories, and human gates are not automatically approved by viewing.

External `codex exec --ephemeral` workers do not persist daemon conversations.
When their stdout was saved as a JSONL file in the system temporary directory,
the viewer can read that execution log by matching its exact `thread.started`
worker ID. This does not import a session or recreate model history. Only an
explicit worker-view request performs the bounded scan; the API accepts no file
path, ignores symlinks, reads at most 8 MiB and renders events in batches. Logs
remain temporary and can disappear after cleanup. The Supervisor's native
delegation rules now prohibit silently replacing built-in collaboration with
external CLI/ephemeral workers; explicitly requested external execution remains
available and should preserve its logs.

**Save** submits the local edits as a single transaction. Different fields changed
by another editor can merge. Changes to the same field produce a conflict and
leave the local draft available for review. A refresh does not erase an edited
form. **Rebase draft** explicitly places the local proposal over the latest saved
definition; review the resulting fields before saving.
The toolbar's **More blueprint actions** menu contains Discard, Undo and Publish.
It also provides **Export blueprint** and **Import into new session**. Exports
contain graph definitions only, including pending local edits. Import chooses a
destination working directory and creates a new independent session with fresh
agent conversations. It does not move histories, active agents, credentials or
permissions. Review declared workspace paths after importing into another project.

Drag nodes to save positions without relaying out the graph. **Fit** changes the
viewport. Changes made elsewhere update saved facts while preserving the local
draft, viewport and selection. The open workspace subscribes to project-scoped
design summaries, with a slower recovery refresh. Closing it unsubscribes. Slow
consumers receive a resync marker and reload current summaries; they do not
receive every agent's text stream or an unbounded queue of graph bodies.

Declare logical workspaces in **Workspaces**: project read only, isolated Git
worktree, independent directory, explicitly shared workspace or an existing path.
These are declarations at this stage. Saving or publishing never creates the
directories or copies the project.

Selecting a blueprint session opens its design conversation directly in the
page's **Conversation** inspector tab, alongside the canvas. **Agents**
returns to that tab or retries a failed load. Describe the intended workflow
there and inspect the graph's changes without returning to ordinary Chat.
Close the inspector to give the canvas more room, then use **Toggle details**
to reopen the same tab with edits and conversation drafts intact. Small screens
show navigation and details as overlays, keeping the canvas in the viewport.
Only the selected agent conversation is mounted; there is no per-session
iframe or collection of hidden chats. Both agents receive `blueprint_read` and `blueprint_apply`
tools only in a bound conversation. Ordinary conversations retain their existing
tools and instructions. A conversation cannot silently switch to a different
blueprint. User edits and agent edits use the same store and conflict checks.
Before sending a message to either agent, the Web UI saves pending graph edits.
If saving fails, the message remains in the composer and is not sent against a
stale graph. Archiving or deleting a session includes both agent conversations;
active roles must be stopped first.

The designer reads a bounded overview and details on demand. The host remembers
what it actually read; the model never supplies a revision number. Unread or
omitted fields cannot be blindly replaced. Initial context, compaction and
relevant external edits restore bounded design facts. Successful agent edits do
not repeatedly inject the complete graph. Rewinding a conversation does not undo
saved design operations.

## TUI

`/blueprint` or `/workflow` opens the current project's blueprint list. Use the
menus to create a design, inspect details and dependencies, edit its title/goal
or node fields, add/remove nodes and dependencies, undo, publish or bind the
current idle conversation as a designer. `/blueprint open <id>` opens a design
directly. Inputs do not require revision numbers.

If an edit fails, `/blueprint recover` reopens the retained proposal against its
original read baseline. Refresh and inspect conflicting facts before revising;
recovery never silently treats an old proposal as based on a newer read. TUI
updates currently require **Refresh**. Logical workspace declarations can be
inspected here and edited in the Web workspace or through the design agent.

## Persistence and protocol

Data lives in `CODEX_HOME/workflows/workflow.sqlite`; the Codex2 launchers use
`~/.codex2`. Blueprints, revision snapshots, published definitions, design thread
bindings and cursor-based events share SQLite transactions. Existing task graphs
and user preferences remain separate.

The shared app-server exposes `workflow` with a `request` object. Actions include
`list`, `create`, `read`, `apply`, `publish`, `undo`, `events`, `bind`, `binding`
and `designers`. Frontends retain their observed `base_revision`; model tools
supply it from host state. A failed batch commits no operations.

`bind` and `designers` accept `role: "designer" | "supervisor"`, defaulting to
designer for existing clients. A thread's blueprint and role cannot change after
binding. Both roles are restored before model context is prepared. Schema 3 adds
the role without changing old designer bindings or graph history. `sessions
{after?,limit?}` lists one primary designer thread per workspace across projects,
including conversations without a first turn. It excludes supervisor threads and
duplicate old designer bindings, and returns at most 100 index rows per page.

`bindings {thread_ids:[...]}` resolves the modes of up to 1000 explicitly listed
thread IDs with one read-only query. Frontends use this on each session-list page,
not by fetching every stored graph or requesting every thread individually.

`subscribe {project}` and `unsubscribe` manage one summary subscription per
connection. `workflow/updated` contains only project, blueprint ID and revision,
or a `resyncRequired` marker. Project filtering happens before transmission.
Notifications are process-local; the recovery refresh also reconciles writes
from another backend process using the same home.

Node operations are `add_node`, `update_node`, `delete_node`, `add_edge`,
`delete_edge`, `put_workspace`, `delete_workspace` and `update_blueprint`.
Dependencies must form a DAG; parent references must identify groups. The store
does not silently cascade deletion: references must be updated in the same batch.
The Web editor includes those explicit reference edits when deleting a node or
workspace. IDs can be short and are generated when omitted on creation.

This implementation establishes design collaboration and bounded change reads.
It does not demonstrate the multi-agent execution performance targets in the
design document; those require an executor and measurements under actual load.

## Verification

The design store and extension have 51 passing tests; protocol fixture consistency
has four. The dedicated Web suite has 20 passing tests, covering concurrent edits,
stream subscription lifecycle, draft preservation, initial viewport placement,
agent configuration and a 500-node mock editing baseline. TUI and its test sources
pass type checking; the full TUI test binary was not run because its compilation
approached the local WSL memory limit.

`scripts/test_blueprint_smoke.py` uses a temporary home and a local mock model to
exercise the real app-server, design tool calls, summary notification, atomic
conflicts, publishing/undo and cold conversation resume. Run it against a fresh
CLI with `CODEX_BLUEPRINT_SMOKE_BIN=/path/to/codex python scripts/test_blueprint_smoke.py`.
