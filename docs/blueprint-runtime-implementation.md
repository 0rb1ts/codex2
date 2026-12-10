# Blueprint execution implementation

The old Web interface is retired in favor of the independent Codex Design
workbench. This document describes the retained legacy runtime; new workbench
execution uses its own versioned SDK and data. See [Codex Design](../codex-design/README.md).

The design graph remains editable. An execution uses a persisted snapshot, with
host-owned node states, attempts, human decisions and an append-only event log.
Agent metadata remains a report and cannot approve a human gate.

The designer and Supervisor scale new plans to the work. A bounded change
normally combines implementation and focused tests in one task; cheap related
items can share a task. Additional research, review and audit agents require
an actual dependency, risk, expertise boundary or user request. User-required
reviews, gates and acceptance criteria remain authoritative. This is planning
guidance rather than a keyword classifier or an automatic rewrite of saved
plans. Complex independent deliverables can still execute in parallel.

Workers receive compact prerequisite and prior-attempt previews: up to 600
characters of summary, 1000 of validation, and at most eight complete artifact
paths within a 4000-byte path budget. The overall prerequisite budget remains
16 KB. Explicit abridgment markers and omitted-path counts distinguish a
preview from absent evidence. Full reports, errors and artifacts remain saved
and readable through the existing scoped runtime detail requests. Contracts,
acceptance criteria, node ownership and result validity are unchanged.
Workers stop after required work and focused checks pass; extra checks require
changes, failure or a concrete coverage gap. Short report lengths are guidance,
not permission to hide failures or a new rejection rule. Longer evidence can
be saved to a file and linked when the task needs it.

The initial policy is two concurrent workers, two attempts per unchanged input,
three rework cycles and a 200,000-token run budget. These are configurable bounds,
not a requirement to consume them. A completed node is reused within the run.
Read-only questions remain recorded and their tokens count toward the run budget,
but they do not consume execution attempts, trigger repeated-execution-error
detection, or displace actual work evidence in prior-attempt previews.
Rework invalidates only the requested ancestors and their dependants. Existing
attempt IDs fence late results; human decisions are tied to reviewed inputs.

The backend owns dispatch and completion detection. Workers use persisted Core
threads and fresh, task-scoped context, receive dependency summaries rather than
the entire graph, and report structured outcomes through an extension tool.
The Supervisor reads bounded run summaries and intervenes on exceptions or user
requests. It does not repeatedly poll model conversations to run the scheduler.

Runtime changes do not rewrite task definitions. Applying changed definitions
requires an explicit reconciliation. A crash with uncertain in-flight effects
requires recovery, rather than silently repeating the task. Workspace conflicts
are serialized unless workspaces or declared outputs are independent.

The Web execution panel exposes controls, gate decisions and per-attempt evidence.
Managed workers support live viewing, steering and interrupting; a Supervisor
request is a separate action. `/btw` uses an ephemeral native fork with read-only
permissions and an in-memory display; it does not persist a question session or
update the source's history. `/side` remains a persistent side conversation.
Both have an inherited-history boundary and preserve the main task. External
ephemeral CLI logs remain historical evidence only.

Implemented:

- Persistent runs, attempts, human decisions, bounded retries and rework.
- Backend worker dispatch, exclusive per-home runtime ownership and conservative restart reconciliation.
- Scoped worker reports and Supervisor run-management tools.
- Web run controls, human review, worker viewing and intervention receipts.
- Web `/btw` / `/side` and explicit worker side questions.
- Concurrency, stale-result, approval, persistence and browser regressions, plus a fake-provider test through the real app-server.

The selected home owns all runtime files. The app-server starts its runtime when
the workflow endpoint is first used. Another backend cannot acquire its runtime
lock. The scheduler itself makes no model requests to decide readiness. It
checks stored runs once per second; only exception/completion notices activate
an idle loaded Supervisor, and identical notices are not repeatedly injected.
Worker settings inherit the Supervisor's applied model, effort and permissions,
with optional node model/effort overrides. Built-in child spawning is disabled
for managed node workers.

Existing/shared/read-only workspace paths can be absolute or relative to the
blueprint's project directory. The host resolves them before canonicalizing
the actual working directory and applying permissions. Conflict checks resolve
the same declared paths and compare path components, so sibling directories
such as `shards/1` and `shards/11` do not block each other, while parent/child
writes remain coordinated. Declared outputs resolve relative to each task's
own workspace before overlap checks. This does not grant additional filesystem
permissions or change retained artifact paths.

The browser ignores unopened managed-worker transcript notifications before
allocating conversation state, while retaining human approval requests. The
app-server's existing automatic subscriptions still carry those notifications
over the connection; per-view backend stream filtering remains future work.
The four-worker host bound limits this traffic. This implementation has not
been validated against the design's 20-agent stream-load target.

An active run keeps its Supervisor loaded even when its browser conversation is
closed; ordinary idle unloading remains available after pausing or ending the
run. Resume/retry reopens the original Supervisor rather than silently attaching
an unrelated replacement. Human rejection notes are carried into targeted rework
and remain in the durable event history after a decision is invalidated.

Default bounds are two concurrent workers per run (four across this host), two
attempts for an unchanged input, three rework cycles and 200,000 worker tokens.
Policy values can be supplied by the Supervisor at start. Live usage is sampled;
budget exhaustion stops dispatch and requests active workers to stop. In-flight
requests can exceed a soft token limit before their usage arrives. Supervisor
conversation tokens are not included in the worker budget.

The user-facing runtime request `run_policy {id, policy}` patches selected
limits on an existing run without restarting it. Supported fields are
`max_parallel`, `max_attempts`, `max_cycles` and `token_budget`; unspecified
limits retain their values. Updates validate the normal policy bounds, require
the token budget to exceed consumed usage and the cycle limit to cover the
current cycle, and reject ended/cancelling runs.
They preserve nodes, attempts, evidence and decisions and record the policy in
the durable event log. Raising a limit does not automatically resume a paused
run or accept an interrupted result. Explicitly retry interrupted nodes and
resume when ready. This action is not exposed as a model management tool.

The maintenance example `cargo run -p codex-workflow --example update_run_policy
-- HOME RUN_ID '{"token_budget":1000000}'` uses the same transactional domain
entry point. Keep JSON object ordering consistent with the host when linking
standalone maintenance tools: execution fingerprints depend on serialized
contracts. If an older host reports `plan_changed` after a maintenance tool
serialized equivalent object keys differently, explicitly reconcile the saved
plan and verify that no node states changed before resuming. This example can
update a paused run without restarting its app-server;
it is not a second execution scheduler. The app-server must be rebuilt before
its public RPC recognizes a newly added action.

Workers receive bounded prerequisite outcomes and the last two attempts for
their own task, including verifier/rework feedback. They can read specific
prerequisite reports on demand. Reports are capped at 16 KB; execution contracts
at 24 KB and 100 direct prerequisites. Use aggregation nodes for larger fan-in.
This avoids injecting every worker's transcript into every other worker.

Directory workspaces are prepared under `<home>/workflow/workspaces/<run>/`.
Worktree declarations use the existing managed-worktree implementation and a
separate checkout per attempt, rooted at the project's committed HEAD. Local
uncommitted source edits are not copied. Prepared directories and worktrees are
retained for inspection; there is no automatic integration or deletion. Workers
must publish actual artifact paths and explicitly include integration tasks
when results from separate checkouts need merging. Full Access remains Full
Access; workspace allocation is not an additional security sandbox.

Current boundaries: no cron or continuously running model monitor, no arbitrary
cyclic dependency edges, no automatic code integration, and no guarantee that a
model's claimed validation actually ran. Use gates and independent verification
nodes. Rework creates bounded new attempts over the DAG. Shared side effects
still need verification after interruption; graph state cannot undo filesystem
changes. Runtime logs are bounded per run and should be archived by starting a
new run for very long histories.

Node conversations use persisted followup attempts. Read-only questions keep
`nodes[*].attempt_id`, reports and gate decisions unchanged. Work continuations
replace the current node attempt, invalidate its dependency descendants and
reuse the original thread/workspace after stop confirmation. Queued questions
do not replace the live worker binding before it finishes reporting. Question
tools cannot publish task outcomes. Saved request payloads and temporary
permission snapshots are omitted from public run/binding projections.

Cold followups use the normal app-server resume path, including provider and
permission requirements. Stopped runtimes are drained before being replaced.
Binding a design or Supervisor conversation makes its history durable even if
the user has not sent its first message. Worker startup checkpoints the selected
permission profile and retains its identity when changing workspace roots.
Native resume may reject materialized, unnamed grants from older legacy sandbox
settings and use the current configured permissions instead; choose the desired
sandbox in worker chat before continuing such a worker. Runtime restoration
does not bypass the configured permission constraints.
Question permissions are restored even when the next request follows an
interrupted question. Usage is measured from each continuation's saved token
baseline, rather than counting the whole reused conversation again. Supervisor
questions have bounded, durable reply projections and deduplicated delivery;
they do not require an extra polling model loop.
