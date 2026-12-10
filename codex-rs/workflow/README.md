# Blueprint editing store

`codex-workflow` owns blueprint definitions, immutable history and publications,
editing events, design-thread bindings and persisted execution state. The
app-server owns worker dispatch and workspace provisioning. Pass the selected home explicitly;
the store never discovers or accesses a different Codex home.

```rust,ignore
let store = codex_workflow::Store::open(home).await?;
let response = store.handle(request).await?;
```

`Store` is cloneable. Both methods return `Result<_, codex_workflow::Error>`.
`Error` implements `Display`, `std::error::Error`, and `Serialize`, with public
`code: String`, `message: String`, `details: serde_json::Value`. The host owns
transport error wrapping. No blocking adapter or `spawn_blocking` is needed.

`Store::subscribe()` returns `tokio::sync::broadcast::Receiver<ChangeSummary>`.
The public, serializable summary contains only `id: String`, `project: String`,
and `revision: i64`. The process shares one 32-message channel across stores
opened at the same canonical home, including path aliases. Different homes
have independent channels. A weak registry releases inactive channels and never
holds a mutex across an await.

Create, apply, undo and publish send a summary after their transaction commits.
Failed operations, no-op errors and design-thread bindings emit nothing. Sending
is synchronous and never waits for subscribers; no subscribers or a slow
subscriber cannot prevent a database write. Subscribe before reading a snapshot
to bridge startup races. Notifications are hints: the host handles broadcast
lag by reloading the snapshot or pulling durable events, and uses revisions to
deduplicate or order concurrent notifications. The channel is process-local;
other processes and missed notifications still require durable event catch-up.
Summary notifications contain no nodes, goals, workspace paths or agent config.

Persistence uses the existing `codex-state` SQLite configuration and `sqlx` in
`<home>/workflows/workflow.sqlite`. Only this persistence directory is created;
logical workspace paths are never created or inspected. Mutations acquire
`BEGIN IMMEDIATE` before loading the current version. Definition, summary,
snapshot, publication and event writes commit together. Bindings use the same
transaction discipline, without advancing blueprint revisions or event cursors.

Execution additionally stores runs, attempts, worker bindings, intervention
receipts and human decisions in this database. Runtime changes send the existing
summary hint without changing the design revision; subscribers must refresh
the selected run independently. See [execution implementation](../../../docs/blueprint-runtime-implementation.md).

## JSON contract

Requests are objects tagged with snake_case `action`. Unknown fields are errors.

| Request | Success |
| --- | --- |
| `list {project}` | `{blueprints: [summary]}` |
| `create {project,title,goal?}` | `{blueprint}` |
| `read {id}` | `{blueprint}` |
| `apply {id,base_revision,operations}` | `{blueprint}` |
| `publish {id,base_revision}` | `{blueprint}` |
| `undo {id,base_revision}` | `{blueprint}` |
| `events {id,after,limit?}` | `{events,next_cursor,has_more}` |
| `bind {thread_id,id}` | `{id}` |
| `binding {thread_id}` | `{id}` or `null` |
| `bindings {thread_ids: [thread_id,...]}` | `{bindings: [{thread_id,blueprint_id,project,title},...]}` |
| `designers {id}` | `{threads: [thread_id,...]}` |
| `sessions {after?,limit?}` | `{sessions: [{thread_id,blueprint_id,project,title}],next_cursor}` |

`bind` and `designers` additionally accept `role: designer|supervisor`, defaulting
to designer. The role is immutable with the blueprint binding. `binding` and
`bindings` include `role: supervisor` for that role; default designer response
shapes remain compatible with existing clients. Schema 3 migrates existing
bindings to designer and preserves all graph snapshots and editing history.
`sessions` pages one primary designer per workspace across projects, excluding
supervisors and duplicate historical designer bindings. It defaults to 100 rows,
allows 1..100, and uses a descending thread-ID cursor (new UUID threads first).
The frontend obtains current name, archive status and working directory from
`thread/read`; the store does not guess thread liveness from a binding.

`project` is an opaque nonempty project identity, not an automatically
canonicalized path. Lists are project-scoped, ordered by descending update time
and then ID. Each summary contains exactly `id,title,project,revision,
published_revision,updated_at`, without any definition body.

`bindings` looks up only the supplied thread IDs across all projects in the
selected home, using stored design-thread bindings joined to current blueprint
summaries. It returns exactly `thread_id,blueprint_id,project,title`, ordered by
ascending thread ID, with each bound ID returned once. Unknown or unbound IDs
are omitted; names and titles never imply a binding. An empty array returns
`{bindings: []}`. The request accepts at most 1000 entries, counting duplicates;
larger batches return `invalid_request` without truncation. Each thread ID uses
the same validation as `binding` and `bind`. This is a read-only query and emits
no notifications. Hosts can query each session-list page incrementally instead
of fetching every session or issuing one `binding` request per session. Its
request and response use the existing JSON `Value` RPC envelope unchanged.

The blueprint object is flat, without a `definition` wrapper:

```json
{
  "id": "b_0123456789abcdef",
  "title": "Research",
  "project": "/project",
  "revision": 2,
  "published_revision": null,
  "updated_at": 1790000000000,
  "event_cursor": 2,
  "goal": "Compare options",
  "nodes": [{
    "id": "n1", "kind": "task", "title": "Investigate",
    "goal": "Read sources", "acceptance": "Cite evidence",
    "workspace": "sources", "parent": null,
    "position": {"x": 10.0, "y": 20.0}, "agent": {}
  }],
  "workspaces": [{
    "id": "sources", "title": "Sources", "kind": "read_only", "path": null
  }],
  "edges": []
}
```

All revisions and cursors are positive signed 64-bit integers. `after` also
allows zero. Timestamps are Unix milliseconds. Creation starts at revision 1;
each successful apply, publish or undo adds one revision and one event. A
successful write returns the exact snapshot committed by that transaction,
including its cursor. It does not perform a subsequent read that could observe
someone else's newer revision. `published_revision` starts as `null`.

Node kinds: `task`, `gate`, `group`. A new node requires `kind,title`; `id` may
be supplied for same-batch edges or generated by the host. Other node defaults:
`goal` and `acceptance` are empty strings; `workspace,parent` are null;
`position` is assigned on the canvas when omitted; an explicit position is kept.
Existing nodes are not rearranged. `agent` is an empty JSON object. Empty node titles and
goals are permitted for unfinished drafts. Node configuration has no execution
meaning in this crate.

Workspace kinds: `read_only`, `worktree`, `directory`, `shared`, `existing`.
`kind,title` are required; `id` may be generated; `path` defaults to null.
`existing` requires a nonempty path. Paths are declarations, not authorization
or proof that a directory exists. Edge objects contain exactly `from,to`.
Node/workspace arrays are identity collections; their order is not semantic.

Operations are objects tagged with snake_case `op`:

```text
add_node {node}
update_node {id,fields}
delete_node {id}
add_edge {from,to}
delete_edge {from,to}
put_workspace {workspace}
delete_workspace {id}
update_blueprint {fields}
```

`update_node.fields` allows `kind,title,goal,acceptance,workspace,parent,position,
agent`; `update_blueprint.fields` allows `title,goal`. Updates require nonempty
field maps and replace each specified field. IDs and project are immutable.
`put_workspace` replaces the workspace definition at that ID; callers should
send the complete observed workspace, including its optional path.

Operations execute in order against the supplied historical base snapshot, and
references are validated after the whole batch. This permits adding nodes and
connecting them, or removing references and their targets, in one transaction.
Dependencies and group containment must independently be acyclic. Parents must
be existing groups; node workspace references and all edge endpoints must exist.
Deleting a node, group or workspace never silently cascades: affected edges,
child parents and workspace references must be explicitly removed or changed in
the same batch. Duplicate additions and deletion of unknown objects are errors.

## Merge, publish and undo

The store loads `base_revision` from durable history, applies the proposed batch
to that snapshot, then merges the result with the current draft by field.
Independent fields and objects merge; nested object fields such as position
coordinates and agent options also merge independently. Changed values at the
same field conflict. Deleting an object conflicts with concurrent changes to
that object; concurrent incoming references cannot become dangling. A merged
graph that becomes cyclic or structurally invalid also conflicts. Every failure
leaves definition, revision, history and event stream unchanged.

```json
{
  "code": "conflict",
  "message": "The observed fields have changed",
  "details": {
    "current_revision": 4,
    "conflicts": [{
      "path": "/nodes/n1/goal",
      "base": "Old goal",
      "current": "Remote goal",
      "proposed": "Local goal"
    }]
  }
}
```

Paths are JSON pointers into identity-indexed collections, with node/workspace
IDs as keys. Structural merge failures use `/structure` and include a reason.
Other codes include `invalid_request`, `invalid_structure`, `invalid_revision`,
`not_found`, `no_change`, `nothing_to_undo`, `binding_conflict`, `limit_exceeded`,
`unsupported_schema`, and `storage`.

Publish requires `base_revision` to equal the current revision. It advances the
revision, sets `published_revision` to that new revision, and inserts an immutable
full publication snapshot. Subsequent edits or undo never alter old publications
or change the published pointer. This stage validates structure, not runtime
readiness; incomplete task goals are allowed because execution is out of scope.

Undo selects the latest un-reverted edit observed at `base_revision` from a
durable undo stack. Publications and previous undo revisions are skipped. It
performs a three-way reverse merge from that edit to its predecessor against
the current draft, preserving later independent edits and rejecting overlapping
edits. Repeating an already consumed observed baseline returns `no_change`;
passing the newly returned revision undoes the preceding remaining edit. Thus
consecutive undo calls move backwards through edit history instead of toggling
between a revision and its own inverse. It writes a new revision and keeps all
history. An exhausted stack returns `nothing_to_undo`. Undo does not rewind
conversation history, publication pointers, or external effects.

The host must capture an editor/tool's actual observed revision. Do not replace
that baseline with a latest-version probe immediately before writing. A design
thread can bind to only one blueprint; identical binds are idempotent, while
binding to another blueprint requires an explicit new thread. Multiple design
threads may bind to the same blueprint; `designers` orders them by binding time
and then thread ID.

## Event pagination and limits

Events use a per-blueprint continuous cursor equal to the committed revision:

```json
{
  "events": [{
    "cursor": 2, "id": "b_0123456789abcdef", "revision": 2,
    "kind": "applied", "created_at": 1790000000000,
    "changes": {"operations": []}
  }],
  "next_cursor": 2,
  "has_more": false
}
```

Kinds are `created`, `applied`, `published`, `undone`. Apply and undo events
contain the actual committed delta, including host-generated IDs and automatic
merges; undo also includes `changes.undone_revision`. If an event would exceed
32 KiB, its changes are replaced by `{reload_required:true,operation_count,
undone_revision}` without definition bodies; the client reads a fresh snapshot
instead of applying that delta. Creation has empty changes; publish has an
empty operations list. Read a snapshot, then fetch events after
its `event_cursor` to bridge a subscription gap. Pages query `cursor > after`,
in cursor order, and fetch one extra row to determine `has_more`. Empty pages
preserve the input cursor. Pages additionally cap event bodies at 256 KiB and
set `has_more` when that byte budget ends the page. The cursor always identifies
the last returned event; nothing is skipped. Events and snapshots are retained
without pruning.

Limits: request 2 MiB; definition 4 MiB; 1..1000 operations per edit; 10,000
nodes; 50,000 edges; 1000 workspaces; 1000 blueprints per project and 1000 design
threads per blueprint. Event page default and maximum are 100. IDs contain 1..64
ASCII letters, digits, hyphens or underscores. Host-generated IDs have a kind
prefix and 16 random hexadecimal characters from UUIDv7. Titles are at most
512 UTF-8 bytes; goals and acceptance 64,000 bytes each; agent objects 32,000
bytes; project/workspace paths 4096 bytes; thread IDs 256 bytes. NULs in text
fields are rejected. Coordinates must be finite and at most 1,000,000 in
absolute value. Blueprint/workspace titles and project/thread/path values must
be nonblank. Empty operation arrays return `invalid_request`; effectively
unchanged edits return `no_change`.

Structure-conflict details contain collection counts and a reason, without
embedding three copies of the graph. DAG and group validation use iterative
topological traversal with indexed lookups; change generation also uses indexes
instead of comparing every pair of nodes or edges. Snapshot serialization still
scales with the full definition. Once initialized, opening an existing schema
does not acquire a write transaction or rerun DDL. The host can share cloned
stores to avoid opening a pool for each RPC.

Snapshots require space proportional to definition size times edit count. There
is deliberately no retention policy or runtime log storage in this stage.

Validation: `cargo test -p codex-workflow --locked -j 1` from `codex-rs`, after
the host integrates the crate into the workspace and updates the lockfile.
