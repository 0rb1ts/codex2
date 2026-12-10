# OpenHarmony historical-source benchmark

For the current implementation state, operating notes and design rationale,
see [`HANDOFF.md`](HANDOFF.md) and [`DESIGN.md`](DESIGN.md). `HANDOFF.tmp.md`
is retained only as early task context.

This Codex Design workflow evaluates source-level defect location, introducing
commits and CWE classification on ohagent's existing 15-case standard set and
21-case holdout set. It uses ohagent's bounded native investigator and trace
engine with deepseek-v4.1-flash through Codex2's configured Responses provider.
No actual contest submissions occur.

The App view shows the static **workflow template** until a run is selected.
Choose **New run**, pick an execution directory, and start an **isolated
instance**. Every instance gets its own run graph, checkpoints, response cache
and `results/<runId>` directory; the template itself is never mutated by a run.
Select a run from the history dropdown to see that instance's dynamic
per-case graph. The default `saturn` mode runs zero-token surface ranking,
parallel function audits, ohagent's bounded investigator, adversarial
verification and ancestor-chain tracing. `fast` and `balanced` remain available
as explicit alternatives.

Prepare once:

```sh
node prepare.mjs /absolute/path/to/ohagent /absolute/path/to/ohagent-bench/workspace standard holdout
```

Preparation clones the exact Gitcode historical tags and complete ancestor
history, removes remotes, checks that future repair objects are unavailable,
then writes sanitized tasks.json. Labels and the opaque-ID mapping stay in the
sibling control directory, outside the worker workspace. This is a visibility
boundary and an explicit worker instruction; it is not a claim that read-only
Codex sandboxing forbids every OS-level read outside cwd.

The Python interpreter defaults to
~/.cache/codex2/ohagent-bench-python/bin/python and must have Python 3.13 and the
ohagent package installed. OHAGENT_BENCH_PYTHON can select another interpreter.
The ohagent source directory is resolved as ../../ohagent relative to workspace.

Import design.json, requirements.json, flow.json, ui.json, workflow.ts and the
helpers directory as one portable Codex Design bundle. The host installs sdk.mjs
and the progressive API documentation. Open the standalone app and Run using the
prepared workspace as the execution directory. The default is all 36 cases and
four parallel cases. The default `fast` mode caps the first investigation at 12 steps and only
synthesizes a result when it has no candidate. `balanced` allows 16 steps and
synthesizes failed, empty, low-confidence or source-unread results. If synthesis
still cannot resolve the case, balanced mode tries one additional independent
16-step sample. Balanced mode is experimental: its first five holdout cases
scored worse with more than twice the reported tokens (see the measured results).
Both modes then use ohagent's line-chain tracer. A completed investigation
without a usable prediction scores zero; provider or execution errors remain
separately marked as failed.
The investigator's model sees only its read-only, ancestry-limited toolbox; it
does not receive a general shell or the answer labels. Each stage is a
checkpointed `ctx.step`, cases are scheduled by `ctx.parallel`, and candidates,
evidence and stage states appear on the live graph.

## KB modes

`kb` is opt-in and only available in `saturn` mode:

- `kb=off` (default): no knowledge base.
- `kb=history`: scans commits that touch the target file and are reachable from
  the target revision, scores security-fix messages, extracts repair sites with
  ohagent's SZZ helpers, and keeps only patterns whose vulnerable code still
  matches the target revision. The target case's future repair is not reachable
  and therefore cannot enter this KB. These hints are injected into both
  investigators and the normal scorer still runs.
- `kb=oracle`: reads `control/mapping.json` and the matching case file, exposes
  the target repair commit, line range, CWE and note, and injects them as an
  explicit oracle. This mode is diagnostic only: grading is skipped, the report
  is marked `ORACLE MODE — NOT SCORED`, and the result must not be compared with
  blind runs.
- `kb=fix`: given a repair commit that is visible in a full repository, parses
  its diff, maps the pre-fix code back onto the requested snapshot, and derives
  L1/L2/L3 candidates (line, introducing commit, CWE). It is an assisted mode:
  the report is marked `ASSISTED — NOT BLIND`. Use `fixRepo` for a full clone
  and `fixCommit` for a single repair commit; when `fixCommit` is omitted, the
  case label is used. `fixRepo` may also be a root containing `repos/rXX`, so a
  multi-case run can use one full clone per prepared task. `fixSnapshot`
  overrides the target snapshot.

Optional inputs: `kbSince` (e.g. `2025-01-01`), `kbMaxCommits` (default 3000),
`kbMinScore` (default 1.5), `kbMaxHints` (default 8), `fixRepo`, `fixCommit`,
and `fixSnapshot`.

## Repository scan mode

Set `runMode: "repo"` (or just `scanRepo`; repo mode is inferred) to bypass
`tasks.json` and the labeled benchmark. Repo mode rejects `caseKey/caseKeys`
and ignores `maxCases`; case mode rejects `scanRepo`. The scan mode:

- lists C/C++ source files, filters test/vendor/build paths, ranks files and
  splits functions into non-overlapping regions; oversized functions are cut
  at statement/brace boundaries, and large gaps become block regions;
- assigns each region a step budget from its size and sensitive-pattern count,
  and at most `scanMaxInvestigators` investigators (default 2, low-complexity
  regions get one);
- caps regions per file (`scanMaxRegionsPerFile`, default 3) so one huge file
  cannot consume the whole scan;
- collects a bounded caller/reference context pack for each selected region
  (`scanContextRefs` default 3, `scanContextLines` default 10) and injects it
  into the investigator prompt;
- runs the same rank → investigate → verify → trace → validate pipeline per
  region; rank is region-aware, and investigators may read callers/callees
  outside their region but the region remains the target;
- merges findings by `file:line` across regions, ranks them by CWE severity,
  and publishes `findings` plus `scan-findings.json`, `scan-findings.sarif`
  and `report.md` under `results/<runId>`. There is no ground-truth score;
  findings require human triage.

Inputs: `scanRevision` (default `HEAD`), `scanMaxRegions` (default 24),
`scanMaxFiles` (default 200), `scanMaxInvestigators` (default 2),
`scanRegionLines` (default 500), `scanRegionFunctions` (default 8),
`scanMaxRegionsPerFile` (default 3), `scanMinPriority` (default 0),
`scanContextRefs` (default 3), `scanContextLines` (default 10).

The host verifies source quotations and ancestor hashes. Failed cases do not
abort unrelated cases. Scores are computed after every selected case finishes,
with ohagent's unmodified bench score command and its existing labels. Scoring
feedback is never sent to the workers. A smaller maxCases produces an explicitly
partial subset rather than silently pretending that the entire suite ran.
A valid `guesses: []` is a finished 0-point prediction, not a provider failure.

Per-case stages, source candidates and trace evidence are available in Workflow.
These native stages do not create Codex worker conversations. Results contains
case scores, billed token accounting and artifact paths.
Detailed predictions, score snapshots and report.md are saved in the sibling
results/RUN directory. Resume reuses completed checkpoints in the same run.
If the provider reports insufficient balance or quota, dispatch stops after
currently active cases settle. Unstarted cases are marked `not run`, the run
fails visibly, and only fully answered cases receive a **partial diagnostic**
score. Never compare this partial score to a full-suite baseline. Starting a
new run after restoring balance is necessary; a failed historical run remains
pinned to its original source version.
Resume uses the current run's checkpoints and local response cache. New runs
use a new cache directory and do not reuse the generic-agent predictions from
the prior architecture. Each case gets its own cache to avoid SQLite startup
locks during parallel dispatch. A cold controlled replicate must start a new
run. See `RESULTS-NATIVE-2026-12-06.md` for the measured pilot and its limits.

Currency charges are unknown unless the configured provider's actual rates are
supplied. Native input token accounting includes repeated and cached request
prefixes; it is not the amount of unique source text or peak context size.
Published ohagent/dsh baselines use a different model and different sampling,
so they are reference data rather than a controlled same-model comparison.
The existing standard and holdout labels have been examined during engineering;
they are regression diagnostics, not an untouched validation set. An 85% or 95%
unbiased acceptance claim requires a newly sealed set and a preregistered run.
