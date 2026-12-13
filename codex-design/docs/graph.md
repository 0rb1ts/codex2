# Workflow and live execution graphs

The host provides a fixed graph viewer in App preview, the standalone application
and saved runs. Create `flow.json` alongside workflow.ts to show the implementation
before it runs. This is different from the user's functional requirements graph.
Keep it synchronized with the code; the host does not infer future branches from
arbitrary TypeScript. Diagram connections describe flow and never execute code.

```json
{
  "nodes": [
    {"id":"discover","kind":"task","title":"Discover articles"},
    {"id":"summaries","kind":"parallel","title":"Summarize independently"},
    {"id":"review/accept","kind":"review","title":"Human acceptance"},
    {"id":"output/report","kind":"artifact","title":"Published report"}
  ],
  "edges": [
    {"from":"discover","to":"summaries"},
    {"from":"summaries","to":"review/accept"},
    {"from":"review/accept","to":"output/report","kind":"data"}
  ]
}
```

Nodes have short stable id, title, kind, optional description, parent and position
`{x,y}`. Kinds: task, agent, decision, parallel, merge, loop, review, schedule,
artifact, group, input, output, note. Declaration nodes start planned; a diagram cannot prove work
completed. Connection kinds: sequence (default), dependency, branch, feedback,
data, contains. Labels are optional. Parent nodes must exist; containment cycles
are rejected. Workflow loops belong in feedback edges, not cyclic parent groups.

The viewer defaults to a top-to-bottom dependency layout. Parallel children occupy
one row and their outgoing group results visually join before the next stage.
Authored positions remain selectable. Main flow hides container cards, notes and
auxiliary dependency-only helpers, merges duplicate wires and suppresses redundant
unlabelled paths. These are display projections: saved graph data and execution
records are unchanged. All activity and node details retain the underlying
relationships. The corner map shows the full layout and supports click navigation
or arrow keys; the main canvas mounts only nodes near the viewport.
Explicit dynamic task, agent, decision and review nodes inside groups remain
visible in Main flow even before they start. Parent group labels appear on their
cards so repeated stages in different cases can be distinguished without opening
every inspector. Notes, input attachments and intermediate artifacts remain
available through All activity and search.

Node type uses a pale color and a distinct outline: agents are violet, decisions
are amber with angled sides, loops are teal with a double outline, reviews use a
folded corner, schedules use a clock mark, and inputs/outputs use capsule shapes. Type colors remain stable
across execution states. A running node's surface pulses gently; its text stays
steady, the pulse stops on completion/interruption, and reduced-motion settings
disable it. Data/sequence/branch connections are solid, dependencies dashed and
feedback/retry paths use a longer dash. Legend explains all types and line styles.
Options contains less frequent filters. Expand canvas opens the same graph across
the viewport; Escape restores its placement, selection, zoom and conversation.

## Automatic recording

Steps, workers, human reviews and published results create/update live nodes.
`ctx.step("discover", fn)` uses the declared `discover` node if it exists,
otherwise `step/discover`. `ctx.step(key, fn, {node:"chosen-id"})` or
`ctx.agent({key,prompt,node:"chosen-id"})` maps execution to a chosen graph node.
Workers otherwise use `agent/KEY:ATTEMPT`; review IDs are `review/KEY`, published
artifact IDs `output/KEY`. Agent attempts remain separate saved records.

Code within a step is associated with that step through its async scope.
`ctx.parallel(items, fn, {key:"summaries", title:"Summarize", concurrency:2})`
adds a named parallel group and keeps branch scopes separate. An unnamed parallel
operation still isolates branches, but does not invent a named group.
`ctx.repeat` creates `loop/KEY` and individual checkpointed iteration nodes.
Sequentially awaited operations connect in observed order; this is execution
evidence, not a reconstruction of all dependencies in arbitrary Promise code.

Checkpoints and stable keys prevent graph duplication on resume. Reused steps
show that their saved result was reused. A fresh run owns a separate live graph.
The source, initial graph and UI are pinned for each run; editing the declaration
does not hot-swap running code or a saved run's graph.

## Runtime controls on nodes

A declared node may expose live parameters to the graph inspector. The user
opens the node while an instance is running and changes the value in place; the
change is persisted with the run, delivered to the workflow process and read
through `ctx.control(key)`. This is how a parallel node can expose its
concurrency, or a loop can expose a batch size, without restarting the instance.

```json
{
  "id": "summaries",
  "kind": "parallel",
  "title": "Summarize independently",
  "controls": [
    {
      "key": "summaryParallelism",
      "label": "Parallel workers",
      "type": "range",
      "min": 1,
      "max": 16,
      "step": 1,
      "value": 4
    }
  ]
}
```

Control keys share the flat run-control namespace, so use a node prefix when the
same setting appears on multiple nodes (`reader.parallelism`,
`writer.parallelism`). Types are text, number, range, checkbox and select.
Select options are strings or `{value,label}` objects. The blueprint team can
add these declarations through `flow_apply` using `fields.controls`, and the
workflow implementation reads them with `ctx.control("summaryParallelism", 4)`.
The control form is disabled for previews and for instances that already stopped.

## Dynamic tasks and results

Two methods allow richer runtime changes without IDs or version arguments from
the host. Reusing a key updates that node; a new key adds a node.

```ts
await ctx.graph.node("plan", {title:"Article batch", kind:"group"});
let previous = "plan";
for (const article of articles) {
  const node = await ctx.graph.node(`article-${article.id}`, {
    title: article.title, parent:"plan", after:previous,
    description:"Summarize this article and record evidence."
  });
  const result = await ctx.step(`summary-${article.id}`, async () => {
    return {title:article.title, summary:"..."};
  }, {input:article.id, node});
  await ctx.publish(`summary-${article.id}`, result, {from:node});
  previous = node;
}
await ctx.graph.node("plan", {status:"completed"});
```

`ctx.graph.node(key, options)` supports title, kind, description, status, parent,
after (one predecessor or array), data (small JSON), position. All are optional
when updating an existing node. A new node defaults to task/planned and its key
as title. New nodes inherit the current step/group parent; updating a node never
silently reparents it. Use parent:null for a top-level dynamic node.

Statuses: planned, running, completed, failed, skipped, cancelled, interrupted,
waiting_review, rejected, obsolete. Use skipped/obsolete to explain decisions;
do not erase completed evidence or mark unfinished work completed.

`ctx.graph.connect(from, to, {label?,kind?})` links existing nodes; repeating the
same endpoints and kind updates the label without duplicating the connection.
`after` creates sequence connections conveniently. Create predecessors and
parents before children. Conditional branch decisions remain code; optionally
publish the decision in a decision node's data and mark unused branches skipped.

Published results are references to saved run outputs, not copies in every node.
`ctx.publish(key,data,{from?})` adds a data connection from the specified node,
current step or most recent completed operation in that scope. A selected node
opens saved step results, worker conversation, review or output on demand.

Scheduled tasks create or update a `schedule` node. When the host fires one, the
normal event lifecycle marks that node running and then completed, so the graph
shows the wake-up point without a separate polling UI. Keep schedule data small
and publish large results as artifacts.

Limits: 5000 nodes, 15000 edges, 2 MiB graph metadata, 16000 characters per detail.
Keep large results in published outputs or files. Automatic recording reaching a
limit does not fail business work; it shows a warning and retains normal saved
execution records. Explicit invalid graph operations fail visibly. The UI loads
worker history only when its conversation is opened; graph updates never invoke
a model or poll agents.
