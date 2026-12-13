# Workbench HTTP API — v1

Loopback only. Mutations require the workbench's exact Origin and a session token
from GET /api/bootstrap, sent as X-Design-Token. The token is local to this host
process. Do not expose this unauthenticated local workbench on a public interface.
JSON errors have `{error: message}`; conflicts use HTTP 409 and retain the draft.

| Method | Path | Input / result |
| --- | --- | --- |
| GET | /api/bootstrap | workflows, capabilities, token, selected app |
| POST | /api/workflows | {id,name?} → new reusable workflow; no directory required |
| GET | /api/directories?path=ABSOLUTE&prefix=TEXT | directory names, including directory symlinks; requires X-Design-Token |
| GET | /api/workflows/ID | definition, source files, local binding, revision |
| PUT | /api/workflows/ID/file | {name,content,revision} → updated workflow |
| GET | /api/workflows/ID/export | portable JSON bundle |
| POST | /api/import | {bundle,id?} → fresh workflow; no directory required |
| GET | /api/docs/TOPIC | progressive documentation text |
| GET | /api/workflows/ID/team | mode, designer/team thread IDs, active state and counts |
| POST | /api/workflows/ID/team/mode | {mode:"solo"\|"team"} → switch authoring mode |
| POST | /api/workflows/ID/message | {text,role:"designer"\|"architect"\|"builder"\|"benchmark"\|"regression",model?,effort?} → design turn |
| POST | /api/workflows/ID/open-editor | open the workflow directory in the configured IDE |
| POST | /api/workflows/ID/runs | {project,input?,action?} → new pinned run in the selected absolute directory |
| GET | /api/workflows/ID/runs | run summaries |
| GET | /api/instances | recent instances across templates |
| GET | /api/runs/RUN | persisted state, live flow graph, outputs, checkpoints and agent bindings |
| DELETE | /api/runs/RUN | delete a non-live instance |
| POST | /api/runs/delete | {ids} → validate and delete a bounded batch of settled instances |
| POST | /api/runs/RUN/rerun | create a new instance from the pinned source |
| POST | /api/runs/RUN/replay | {node,input?} → invalidate a node checkpoint and downstream work, then resume |
| POST | /api/runs/RUN/node-message | {node,text} → saved follow-up to the node worker |
| GET | /api/runs/RUN/files?root=project\|instance&dir=PATH | list a directory |
| GET | /api/runs/RUN/files?root=project\|instance&path=FILE | read a text file with revision |
| PUT | /api/runs/RUN/files | {root,path,content,revision?} → save a text file |
| POST | /api/runs/RUN/open-editor | {root?,path?} → open the instance file or directory in the IDE |
| GET | /api/runs/RUN/events?after=N | next bounded page; tail=1 / before=N selects recent / earlier history |
| POST | /api/runs/RUN/events | {event,node?,data?} → queue typed input for a live, paused or resumable persistent instance |
| GET | /api/runs/RUN/queue?limit=N | durable event queue: inline/disk counts, pending events and current controls |
| DELETE | /api/runs/RUN/queue | clear queued events on a paused or non-live instance |
| GET | /api/runs/RUN/schedules | durable scheduled tasks and their next fire time |
| POST | /api/runs/RUN/schedules | {id,every?\|delayMs?\|at?,event?,node?,data?,enabled?} → upsert a task |
| DELETE | /api/runs/RUN/schedules/ID | remove a scheduled task |
| GET | /api/runs/RUN/controls | current persisted controls and recent control-change history |
| POST | /api/runs/RUN/controls | {values:{key:value}} → apply live or stage persisted controls for resume |
| POST | /api/runs/RUN/stop | interrupt active work |
| POST | /api/runs/RUN/pause | hold future dispatch in a live run |
| POST | /api/runs/RUN/continue | release paused dispatch in the same process |
| POST | /api/runs/RUN/supervisor | {text,model?,effort?} → native Supervisor turn |
| POST | /api/runs/RUN/supervision | {enabled?,maxActivations?,model?,effort?} → updated run |
| POST | /api/runs/RUN/resume | {retryInterrupted: true?} → same pinned run |
| POST | /api/runs/RUN/review | {key,approved,note?} → human gate decision |
| POST | /api/agents/THREAD/message | {text} → steer/followup a known agent |
| POST | /api/agents/THREAD/open | rejoin its native live subscription without starting a model turn |
| POST | /api/agents/THREAD/stop | interrupt a known agent turn |
| POST | /api/agents/THREAD/revert | {beforeTurnId} → remove that turn and later turns from the conversation; files, runs and team state are unchanged |
| GET | /api/agents/THREAD/events?after=N | local event history; tail=1 / before=N selects a bounded page, even with the backend offline |
| GET | /api/agents/THREAD/usage | latest saved or live tokenUsage for a workbench conversation; no model request |
| POST | /api/approvals/ID | {decision: "accept" or "decline"} |
| GET | /api/models?workflow=ID&thread=THREAD&role=architect\|builder | optional context → model catalog, effective defaults (model/effort/source), metadata warnings; no inference turn |
| GET | /api/events | SSE invalidations and live event notices |

IDs are validated. New runs accept an existing absolute execution directory in
`project`, separate from business `input`. It is resolved and validated before
creating any run records or processes. Legacy workflows with a saved project
binding can still supply that default to older API clients. Run/event IDs never
accept filesystem paths; resuming a run always retains its original directory.
`run ID` opens the application at /apps/ID without mounting the editor. The local
host can serve several applications and the workbench together; they share the
same authenticated local API. This is a UI mode, not a separate security tenant.

Workflow definitions include `flow`, parsed from optional flow.json. Run `flow`
contains the pinned declaration plus saved runtime nodes/edges and a revision.
Its nodes reference checkpoints, outputs, reviews and worker bindings using short
keys; those values are not copied into every node. Graph changes arrive through
normal run SSE invalidations. `/apps/ID?run=RUN` restores a specific saved run.
Definitions and runs with `ui.mode: "custom"` also return a random loopback
`customUrl`. That URL serves the sandboxed custom HTML and has no workbench token;
do not publish it beyond the local machine.
