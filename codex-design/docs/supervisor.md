# Supervisor and run management — workbench 0.5

The design team writes the workflow; its code schedules ordinary execution. Each
run can have a separate saved Supervisor conversation. The Supervisor belongs to
the running application (`/apps/ID`), not the design editor. Opening the Supervisor panel
makes no model call. Sending a question starts or resumes that run's Supervisor.
Its model and effort follow the conversation settings; blank selections inherit
the native backend settings. It starts with read-only filesystem permissions.

## Management tools

The host registers canonical native dynamic tools on the Supervisor thread. They
are scoped by the thread binding; the model never needs a UUID or run ID.

`design_inspect({section?,node?})`: summary by default, or graph/steps/workers/outputs/events.
The graph section returns a bounded overview; optional node selects one short
graph key with its connections and worker key. It never reads another run's graph.
Responses are bounded previews. Read a relevant section rather than polling the
entire run. Workers are addressed by short workflow keys; repeated keys resolve
to their most recent attempt.

`design_control({action, worker?, text?})`:

| Action | Effect |
| --- | --- |
| pause | Hold future step/agent dispatch; let work already running finish |
| continue | Release dispatch in a live paused run, preserving checkpoints |
| stop | Cancel the workflow and request interruption of its managed workers |
| message | Steer an active worker; ask an idle worker a saved followup |
| stop_worker | Request interruption of one worker |

A steer receipt means Core accepted the input, not that the worker followed it.
An idle followup answer is returned as a bounded preview. It does not rewrite the
workflow's saved checkpoint. Continued work should publish new results through a
new workflow run if downstream execution needs to consume them.

The Supervisor cannot approve human reviews, retry uncertain interrupted effects,
change execution source, raise permissions or manage another run. Recovery is an
explicit user action. Changing native filesystem permissions still requires the
backend's normal authorization; management tools do not bypass it.

## Optional automatic supervision

Watch exceptions and completion is off by default. When enabled, agent failures,
workflow failure/interruption/completion and human review requests queue notices.
Nearby events are coalesced. The run stores delivered event identities, pending
notices and its activation count; identical delivered notices are not sent again.
Only the latest 30 pending notices are retained; full events remain in the log.

The default is three automatic activations per run, configurable from 1 to 20.
Two automatic Supervisor activations can run concurrently across the host. There
is no model polling loop. Manual user questions do not consume the activation
count. Turning watching off drops pending notices; an already running Supervisor
turn can finish. Its conversation and all model usage remain inspectable.

An interrupted activation is not automatically repeated after host restart.
Inspect the saved conversation and ask again if needed. Limits count dispatched
activations, including failures, so a failing provider cannot cause endless retry.

## Dispatch pause

Pause is cooperative at SDK step/agent boundaries. Arbitrary local JavaScript,
commands or an already active agent cannot be frozen by the host. Use Stop for
interruption. Continue keeps the same process and pinned source; Resume after an
interruption starts the pinned source again and reuses completed checkpoints.
Human review decisions are separate and remain required while dispatch is paused.

## Usage

Run usage contains provider-reported deltas for managed worker and Supervisor
turns, including cached input. Continuing a thread does not count its entire
previous history again. Missing usage is unknown, not zero. The UI labels totals
partial when a completed tracked turn has no usable usage baseline.

These are tracked-thread statistics, not invoice totals, a hard token budget or
an accounting guarantee for unmanaged child processes/subagents. Workflows that
need full host attribution should use ctx.agent for managed workers.

Questions and notices carry a bounded run snapshot as task data. The conversation
shows the question normally and places the host snapshot behind Run context.
Native event logs preserve the complete stored messages for inspection.
