# Blueprint design extension

`codex-workflow-extension` adds design tools and context to threads explicitly
bound to a blueprint. Bindings have immutable designer or supervisor roles and
separate persistent conversations. Both use the same observed-read graph tools;
their developer instructions distinguish planning from coordinating authorized
execution through `workflow_runtime`. The app-server dispatches persistent,
task-scoped workers and sends deduplicated exception/completion notices to the
Supervisor. Collaboration tool schemas are unchanged.

Bound designer and supervisor threads can read execution summaries. Only the
Supervisor can start, pause, resume, cancel, stop, retry, reconcile, or steer.
Workers receive `workflow_report` and read-only runtime access to their own task
and declared prerequisite outcomes. They receive neither design editing tools
nor collaboration spawning tools. Reports become outcomes only after the host
observes turn completion. Human gate approval is never exposed to a model tool.

## Host integration

Install with `install(&mut registry, |config| WorkflowConfig { home, ephemeral })`.
Thread startup shares one cached `codex_workflow::Store` per home and installed
extension registry, restores
`{"action":"binding","thread_id":"..."}`, and attaches a public
`WorkflowHandle` even when the binding is null. Ephemeral and internal sessions
are skipped. Unbound threads expose no blueprint tools or context; there are no
background tasks, polling loops, or model requests.

The bind RPC obtains `WorkflowHandle` from thread extension data and calls
`handle.bind(id: String).await -> Result<(), String>`. This persists
`{"action":"bind","thread_id":"...","id":"..."}` before updating live state.
Binding another blueprint is rejected. Repeating the same binding is idempotent.
A newly bound or restored handle has no read baseline.
`bind_role(id, codex_workflow::AgentRole)` is the role-aware entry point;
`bind(id)` remains the designer shorthand for TUI and older clients. Restoration
loads the persisted role, and context comparison markers include it.

## Store contract

Confirmed with the Store implementation in `codex-rs/workflow`:

- `Store::open(&Path).await -> Result<Store, Error>`; `Store` is cloneable.
- `store.handle(Value).await -> Result<Value, Error>` uses `action` as request tag.
- `binding {thread_id}` returns `{id}` or null; `bind {thread_id,id}` returns `{id}`.
- `read {id}` returns `{blueprint}` with flat `id`, `title`, `goal`, `nodes`,
  `workspaces`, `edges`, `revision`, `event_cursor`, and other host metadata.
- `apply {id,base_revision,operations}` returns the complete new `{blueprint}`
  from the same transaction. Revision is a positive signed 64-bit integer.
- `Error` exposes `code`, `message`, and `details`; conflicts contain
  `current_revision` and `conflicts: [{path,base,current,proposed}]`.
- Eight operation tags: `add_node`, `update_node`, `delete_node`, `add_edge`,
  `delete_edge`, `put_workspace`, `delete_workspace`, `update_blueprint`.

## Model contract and observation

`blueprint_read({})` returns a macro overview. `node_id` reads node detail,
`workspace_id` reads a workspace declaration, and `offset` pages overview
collections, at most 20 items per collection. `next_offset` is a shared cursor;
collections can repeat entries when their page sizes differ.

`blueprint_apply({operations:[...]})` accepts neither blueprint ID nor revision.
The handle uses the revision from an explicit successful read and never reads
the latest revision during apply. A successful write updates the baseline from
the transactional response; any failure keeps the previous observation.

The host retains the full snapshot, while the model receives bounded JSON.
Write authority is additionally restricted to exactly observed field values:
node patches require the relevant visible fields, deletion requires the whole
node, workspace replacement/deletion requires its full declaration, and edge
deletion requires observing the edge. Omitted fields are explicitly identified
and remain protected. After a merged write, changed fields omitted from the
output lose their prior observation authority. Oversized individual fields
require shortening in the user editor before the agent can replace them.

Tool responses honor the call response budget, capped at 16 KB; budgets below
2 KB are rejected before any write. The output retains typed JSON for Code Mode
and overrides fallback history truncation so acknowledged observations survive
serialization. Context summaries are bounded to 6 KB, plus a short introduction.

Initial context, compaction, and detected conversation rewind restore current
design facts and require an explicit read before editing. Context probes never
advance the write baseline. External design semantics changes produce a short
notice and invalidate write readiness. A SHA-256 fingerprint covers title, goal,
nodes without their layout position, workspaces, and edges. Position-only edits
and publishing metadata do not trigger a notice or invalidate write readiness.
The actual read revision and observed positions remain unchanged, so Store
still merges independent edits and detects conflicting position writes against
the original baseline. Own writes do not cause repeated graph
injection. Conversation rewind never calls Store undo.

Design instructions use a separate developer World State section with window
prefix placement. This section checks the live binding every step, so binding
after `thread/start`, including after an earlier unbound turn, activates the
instructions without waiting for a context rebuild. Unchanged rules are not
repeated; initial and compacted windows restore them. Context comparison markers
also include a per-step epoch to detect rewinds across reads at the same design
revision.

## Validation

Run through the host's shared target build:

```sh
cargo test -j1 -p codex-workflow-extension
```

Tests cover lifecycle binding, unbound/ephemeral availability, prompt/schema
contracts, actual-read baselines, atomic failures and shared edit conflicts,
field visibility, merged write responses, bounded output, semantic external notices,
position-only edits and publishing without advancing read baselines,
compaction, and conversation rewind.
