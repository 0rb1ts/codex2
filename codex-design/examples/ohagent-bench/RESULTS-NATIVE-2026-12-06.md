# Native ohagent workflow pilot (2026-12-06)

## What changed

- Codex Design still owns the run: `ctx.parallel` schedules cases, `ctx.step`
  checkpoints each stage, `ctx.graph` exposes status, source candidates and trace
  evidence, and `ctx.publish` feeds the app. The domain reasoning now uses
  ohagent's bounded read-only investigator and line-chain tracer instead of two
  general Codex agents with a shell.
- A Responses transport uses the configured Codex2 provider at runtime. Secrets
  remain in `~/.codex2/config.toml`; they are not exported with the design.
- Each case has an independent SQLite cache. A second investigation is reserved
  for failed, empty, low-confidence or source-unread first passes in balanced
  mode. Source positions and ancestor hashes are checked before scoring.
- The unchanged ohagent scorer runs only after model inference. No benchmark
  labels or future repair objects are made available to the investigator.

## Observed pilot

| Run | Scope | Completed | Score | Wall time | Billed tokens |
| --- | --- | ---: | ---: | ---: | ---: |
| `run-fdf6bdbf-86da-400a-9c45-85204efd6a4d` | c001, balanced, initial implementation | 1/1 | 0/10 | 170.8 s | 149,345 |
| `run-3a9ff91c-c71d-449c-94f4-f0bdd9f9f9e9` | c001-c002, fast, per-case cache | 1/2 | 0/10 on the completed case | 473.9 s | at least 419,197 |
| `run-58f6b77e-0f3c-4050-a11b-37787ecf20b3` | all 36, fast, text JSON protocol | 36/36 | **114/360** | 1960.4 s | 6,337,816 |

The second pilot is **incomplete**, not a 0/20 score: c002 produced no valid
answer after 19 model calls. Its 338,881 reported tokens included 47,378
reasoning/output tokens and several length retries. The provider honored
`reasoning.effort=none` on a short protocol probe, but complex calls still
reported substantial reasoning. That model/provider behavior is a remaining
latency and cost risk.

The complete fast-mode run scored 84/150 standard and 30/210 holdout: 14/36
locations, 9/36 introducing commits and 8/36 CWEs. Four no-prediction cases
were included as zero, and no provider or execution cases were excluded.
Compared with the earlier two-general-agent workflow's 110/360, 69.7 minutes
and 84.87 million reported tokens, this is 4 more points with about 2.1x less
wall time and 13.4x fewer reported tokens. It is still nowhere near 85%.
The run was pinned before the later forced-function JSON transport was installed;
its results do not measure that protocol change.

## 2026-12-07 protocol check

Before inspecting per-case labels, we selected the first five standard and first
five holdout cases for a small protocol comparison. The text-JSON results below
are those cases from the complete run; the forced-function results are fresh
isolated runs. This is a regression diagnostic, not a controlled final benchmark.

| Five-case subset | Text JSON | Forced function | Reported tokens, text → function |
| --- | ---: | ---: | ---: |
| Standard | 29/50 | 29/50 | 657,084 → 1,031,950 |
| Holdout | 10/50 | 10/50 | 830,043 → 1,255,281 |
| Combined | **39/100** | **39/100** | **1,487,127 → 2,287,231** |

Forced function calls were accepted by the provider, but hard requests still
spent their output budget on reasoning before producing a function call. The
protocol did not improve score on this preselected subset and used about 54%
more reported tokens, so it was removed from the installed workflow. Source
runs: `run-f841ac0e-a912-49b9-a313-98142f0ddaab` (standard) and
`run-ec1cb58c-0dec-42d2-abb1-b3e217ba6f9c` (holdout).

A separate balanced-mode run of the same first five holdout cases,
`run-2e25324d-fe78-4f2a-8bea-c7c9aab746e1`, scored **0/50** with
1,761,933 reported tokens and 637 seconds. The fast text-JSON run scored
10/50 with 830,043 per-case reported tokens. This small, previously used set
cannot prove balanced mode is generally worse, but it is enough to reject it as
the default for the stated speed/token goal. Balanced remains an explicit
experimental option; the installed default is fast.

An earlier attempted 36-case run, `run-1ed33c50-459d-400e-befd-4fd92821a8d1`,
was cancelled after two simultaneous SQLite initializations failed. Its scores
are invalid. The per-case cache fix passed a real two-case concurrency run.

## Acceptance boundary

These existing 36 cases are regression data and were previously examined during
engineering. They cannot establish an unbiased 85% or 95% claim. The project
baseline with two native investigations scored 60/150 standard and 35/210
holdout using a different model and budget. A valid acceptance test needs a new
sealed set, declared metric (case solve rate or points / max points), frozen
workflow/model/budgets, and one run without inspecting labels during inference
or tuning. The 85% target remains **unmet**.
