import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { isFatalProviderError, loadReusableResults, mergeScanFindings, reportText, scanFindingRow, severityOf, validateGuesses } from "../examples/ohagent-bench/helpers/bench.mjs";

test("fatal provider errors stop new native benchmark stages and publish an incomplete diagnostic", async context => {
  const directory = mkdtempSync(join(tmpdir(), "codex-design-bench-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const project = join(directory, "workspace");
  mkdirSync(project);
  const source = new URL("../examples/ohagent-bench/", import.meta.url);
  const workflowDirectory = join(directory, "workflow");
  mkdirSync(join(workflowDirectory, "helpers"), { recursive: true });
  copyFileSync(new URL("workflow.ts", source), join(workflowDirectory, "workflow.ts"));
  copyFileSync(new URL("helpers/bench.mjs", source), join(workflowDirectory, "helpers/bench.mjs"));
  copyFileSync(new URL("../sdk.mjs", import.meta.url), join(workflowDirectory, "sdk.mjs"));
  const workflow = (await import(pathToFileURL(join(workflowDirectory, "workflow.ts")).href)).default;
  writeFileSync(join(project, "tasks.json"), JSON.stringify({ tasks: ["c001", "c002", "c003"].map(key => ({ key, suite: "standard", directory: "repos/r01", path: "src/source.c", head: "a".repeat(40) })) }));
  const outputs = new Map();
  let requests = 0;
  const ctx = {
    runId: "test-balance",
    project,
    signal: new AbortController().signal,
    graph: { node: async () => {}, connect: async () => {} },
    step: async (key, work) => {
      if (key.endsWith("-investigate")) { requests++; throw new Error("403 Forbidden: insufficient balance"); }
      return work();
    },
    parallel: async (tasks, worker) => { const values = []; for (const task of tasks) values.push(await worker(task)); return values; },
    publish: async (key, value) => { outputs.set(key, value); },
    log: async () => {},
  };
  await assert.rejects(workflow.run(ctx, { maxCases: 3, concurrency: 1 }), /Benchmark incomplete: 0\/3.*insufficient balance/);
  assert.equal(requests, 1);
  assert.deepEqual(outputs.get("cases").map(row => row.Stage), ["failed", "not run", "not run"]);
  assert.equal(outputs.has("scores"), true);
  assert.deepEqual(outputs.get("scores"), []);
  assert.match(outputs.get("report"), /INCOMPLETE/);
  const summary = JSON.parse(readFileSync(join(dirname(project), "results/test-balance/summary.json")));
  assert.equal(summary.incomplete, true);
  assert.equal(summary.completedCases, 0);
});

test("partial reports cannot be mistaken for full-suite scores", () => {
  assert.equal(isFatalProviderError(new Error("insufficient balance")), true);
  assert.equal(isFatalProviderError(new Error("temporary timeout")), false);
  const report = reportText({ model: "deepseek-v4.1-flash", tasks: [{ key: "a" }, { key: "b" }], results: [{ key: "a", status: "completed", answers: [] }, { key: "b", status: "failed", answers: [] }], graded: { snapshots: [{ suite: "standard", summary: { points: 10, max_points: 10, hits: { location: 1, commit: 1, cwe: 1 }, cases: 1 } }], directory: "/tmp/results" }, elapsedSeconds: 10 });
  assert.match(report, /Partial diagnostic only/);
  assert.match(report, /Scored cases: \*\*1\*\*/);
  assert.doesNotMatch(report, /85% target/);
  assert.doesNotMatch(report, /10\/20/);
});

test("complete reports expose the measured score and unmet target", () => {
  const report = reportText({ model: "deepseek-v4.1-flash", tasks: [{ key: "a" }], results: [{ key: "a", status: "no_prediction", answers: [] }], graded: { snapshots: [{ suite: "standard", summary: { points: 0, max_points: 10, hits: { location: 0, commit: 0, cwe: 0 }, cases: 1 } }], directory: "/tmp/results" }, elapsedSeconds: 1 });
  assert.match(report, /Overall: \*\*0\/10 \(0\.0%\)\*\* · 85% target \*\*not met\*\*/);
  assert.match(report, /1 no-prediction cases scored as zero/);
});

test("balanced mode retries a failed native investigation before tracing", async context => {
  const directory = mkdtempSync(join(tmpdir(), "codex-design-native-retry-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const project = join(directory, "workspace");
  mkdirSync(join(project, "repos/r01/src"), { recursive: true });
  writeFileSync(join(project, "repos/r01/src/source.c"), "int value;\n");
  writeFileSync(join(project, "tasks.json"), JSON.stringify({ tasks: [{ key: "c001", suite: "standard", directory: "repos/r01", path: "src/source.c", head: "a".repeat(40) }] }));
  const source = new URL("../examples/ohagent-bench/", import.meta.url);
  const workflowDirectory = join(directory, "workflow");
  mkdirSync(join(workflowDirectory, "helpers"), { recursive: true });
  copyFileSync(new URL("workflow.ts", source), join(workflowDirectory, "workflow.ts"));
  copyFileSync(new URL("helpers/bench.mjs", source), join(workflowDirectory, "helpers/bench.mjs"));
  copyFileSync(new URL("../sdk.mjs", import.meta.url), join(workflowDirectory, "sdk.mjs"));
  const workflow = (await import(pathToFileURL(join(workflowDirectory, "workflow.ts")).href)).default;
  const calls = [];
  const outputs = new Map();
  const usage = { calls: 1, inputTokens: 100, cachedInputTokens: 50, outputTokens: 10 };
  const ctx = {
    runId: "test-retry", project, signal: new AbortController().signal,
    graph: { node: async key => key, connect: async () => {} },
    parallel: async (tasks, worker) => Promise.all(tasks.map(worker)),
    step: async (key, work) => {
      calls.push(key);
      if (key === "c001-investigate") return { suspects: [], finished: ["failed"], sourceRead: [], usage };
      if (key === "c001-synthesize") return { suspects: [], finished: ["failed"], sourceRead: [], usage };
      if (key === "c001-retry") return { suspects: [{ path: "src/source.c", line: 1, text: "int value;", confidence: 0.8, cwes: ["CWE-123"], reason: "example" }], finished: ["answered"], sourceRead: [true], usage };
      if (key === "c001-trace") return { guesses: [{ path: "src/source.c", line: 1, commits: [], cwes: ["CWE-123"] }], evidence: [], usage };
      if (key === "grade") return { directory: join(directory, "results", "test-retry"), snapshots: [], artifacts: [] };
      return work();
    },
    publish: async (key, value) => { outputs.set(key, value); },
    log: async () => {},
  };
  const result = await workflow.run(ctx, { suite: "standard", maxCases: 1, mode: "balanced" });
  assert.equal(result.cases, 1);
  assert.ok(calls.indexOf("c001-retry") > calls.indexOf("c001-synthesize"));
  assert.equal(outputs.get("cases")[0].Stage, "completed");
  assert.equal(outputs.get("stats")["Billed tokens"], 440);
});

test("source synthesis avoids a full second investigation when it finds a source-anchored candidate", async context => {
  const directory = mkdtempSync(join(tmpdir(), "codex-design-synthesis-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const project = join(directory, "workspace");
  mkdirSync(project);
  writeFileSync(join(project, "tasks.json"), JSON.stringify({ tasks: [{ key: "c001", suite: "standard", directory: "repos/r01", path: "src/source.c", head: "a".repeat(40) }] }));
  const workflowDirectory = join(directory, "workflow");
  mkdirSync(join(workflowDirectory, "helpers"), { recursive: true });
  const source = new URL("../examples/ohagent-bench/", import.meta.url);
  for (const name of ["workflow.ts", "helpers/bench.mjs"]) copyFileSync(new URL(name, source), join(workflowDirectory, name));
  copyFileSync(new URL("../sdk.mjs", import.meta.url), join(workflowDirectory, "sdk.mjs"));
  const workflow = (await import(pathToFileURL(join(workflowDirectory, "workflow.ts")).href)).default;
  const calls = [];
  const candidate = { path: "src/source.c", line: 1, text: "int value;", confidence: 0.8, cwes: ["CWE-123"], reason: "source evidence" };
  const ctx = {
    runId: "test-synthesis", project, signal: new AbortController().signal,
    graph: { node: async key => key, connect: async () => {} },
    parallel: async (tasks, worker) => Promise.all(tasks.map(worker)),
    step: async (key, work) => {
      calls.push(key);
      if (key === "c001-investigate") return { suspects: [], finished: ["failed"], sourceRead: [], usage: {} };
      if (key === "c001-synthesize") return { suspects: [candidate], finished: ["synthesized"], sourceRead: [true], usage: {} };
      if (key === "c001-trace") return { guesses: [], evidence: [], usage: {} };
      if (key === "c001-validate") return [];
      if (key === "grade") return { directory: join(directory, "results", "test-synthesis"), snapshots: [], artifacts: [] };
      return work();
    },
    publish: async () => {}, log: async () => {},
  };
  await workflow.run(ctx, { mode: "balanced" });
  assert.ok(calls.includes("c001-synthesize"));
  assert.ok(calls.includes("c001-trace"));
  assert.ok(!calls.includes("c001-retry"));
});

test("a failed second investigation does not discard the first source-verified candidate", async context => {
  const directory = mkdtempSync(join(tmpdir(), "codex-design-prior-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const workflowDirectory = join(directory, "workflow");
  mkdirSync(join(workflowDirectory, "helpers"), { recursive: true });
  const source = new URL("../examples/ohagent-bench/", import.meta.url);
  for (const name of ["workflow.ts", "helpers/bench.mjs"]) copyFileSync(new URL(name, source), join(workflowDirectory, name));
  copyFileSync(new URL("../sdk.mjs", import.meta.url), join(workflowDirectory, "sdk.mjs"));
  const workflow = (await import(pathToFileURL(join(workflowDirectory, "workflow.ts")).href)).default;
  const project = join(directory, "workspace");
  mkdirSync(project);
  const candidate = { path: "src/source.c", line: 1, text: "int value;", confidence: 0.3, cwes: [], reason: "possible defect" };
  let tracedInput;
  const ctx = {
    runId: "test-prior", project, signal: new AbortController().signal,
    graph: { node: async key => key, connect: async () => {} },
    parallel: async (tasks, worker) => Promise.all(tasks.map(worker)),
    step: async (key, work, options) => {
      if (key === "preflight") return [{ key: "c001", suite: "standard", directory: "repos/r01", path: "src/source.c", head: "a".repeat(40) }];
      if (key === "c001-investigate") return { suspects: [candidate], finished: ["answered"], sourceRead: [true], usage: {} };
      if (key === "c001-synthesize" || key === "c001-retry") return { suspects: [], finished: ["failed"], sourceRead: [], usage: {} };
      if (key === "c001-trace") { tracedInput = options.input; return { guesses: [], evidence: [], usage: {} }; }
      if (key === "c001-validate") return [];
      if (key === "grade") return { directory: join(directory, "results", "test-prior"), snapshots: [], artifacts: [] };
      return work();
    },
    publish: async () => {}, log: async () => {},
  };
  await workflow.run(ctx, { mode: "balanced" });
  assert.equal(tracedInput.suspects[0].line, 1);
});

test("model format failure with no candidate remains a scored no-prediction case", async context => {
  const directory = mkdtempSync(join(tmpdir(), "codex-design-no-prediction-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const workflowDirectory = join(directory, "workflow");
  mkdirSync(join(workflowDirectory, "helpers"), { recursive: true });
  const source = new URL("../examples/ohagent-bench/", import.meta.url);
  for (const name of ["workflow.ts", "helpers/bench.mjs"]) copyFileSync(new URL(name, source), join(workflowDirectory, name));
  copyFileSync(new URL("../sdk.mjs", import.meta.url), join(workflowDirectory, "sdk.mjs"));
  const workflow = (await import(pathToFileURL(join(workflowDirectory, "workflow.ts")).href)).default;
  const project = join(directory, "workspace");
  mkdirSync(project);
  const outputs = new Map();
  const ctx = {
    runId: "test-no-prediction", project, signal: new AbortController().signal,
    graph: { node: async key => key, connect: async () => {} },
    parallel: async (tasks, worker) => Promise.all(tasks.map(worker)),
    step: async (key, work) => {
      if (key === "preflight") return [{ key: "c001", suite: "standard", directory: "repos/r01", path: "src/source.c", head: "a".repeat(40) }];
      if (key === "c001-investigate" || key === "c001-synthesize" || key === "c001-retry") return { suspects: [], finished: ["failed"], sourceRead: [], usage: {} };
      if (key === "c001-trace") return { guesses: [], evidence: [], usage: {} };
      if (key === "c001-validate") return [];
      if (key === "grade") return { directory: join(directory, "results", "test-no-prediction"), snapshots: [], artifacts: [] };
      return work();
    },
    publish: async (key, value) => { outputs.set(key, value); }, log: async () => {},
  };
  await workflow.run(ctx, { mode: "balanced" });
  assert.equal(outputs.get("cases")[0].Stage, "no_prediction");
  assert.equal(outputs.get("stats").Completed, 1);
});

test("legacy result loader keeps historical token cost out of reused predictions", context => {
  const directory = mkdtempSync(join(tmpdir(), "codex-design-reuse-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const project = join(directory, "workspace");
  mkdirSync(project);
  const reference = "run-12345678-1234-1234-1234-123456789abc";
  const previous = join(directory, "results", reference);
  mkdirSync(previous, { recursive: true });
  writeFileSync(join(previous, "summary.json"), JSON.stringify({ model: "deepseek-v4.1-flash" }));
  writeFileSync(join(previous, "workflow-results.json"), JSON.stringify([
    { key: "c001", suite: "standard", path: "src/one.c", status: "completed", guesses: [{ path: "src/one.c", line: 12, commits: [], cwes: [] }], answers: [{ usageDelta: { totalTokens: 1000 } }] },
    { key: "c002", suite: "standard", path: "src/two.c", status: "no_prediction", guesses: [] },
  ]));
  const tasks = [{ key: "c001", suite: "standard", path: "src/one.c" }, { key: "c002", suite: "standard", path: "src/two.c" }];
  const reused = loadReusableResults(project, tasks, reference, "deepseek-v4.1-flash");
  assert.deepEqual(reused.map(result => result.key), ["c001", "c002"]);
  assert.equal(reused[0].reusedFrom, reference);
  assert.equal(reused[0].originRun, reference);
  assert.equal(reused[0].usage.totalTokens, 0);
  assert.deepEqual(reused[0].answers, []);
  assert.equal(reused[1].status, "no_prediction");
  assert.throws(() => loadReusableResults(project, tasks, reference, "another-model"), /different model/);
  assert.throws(() => loadReusableResults(project, tasks, "../outside", "deepseek-v4.1-flash"), /saved run ID/);
});

test("saturn history KB injects ancestor hints and still grades", async context => {
  const directory = mkdtempSync(join(tmpdir(), "codex-design-kb-history-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const workflowDirectory = join(directory, "workflow");
  mkdirSync(join(workflowDirectory, "helpers"), { recursive: true });
  const source = new URL("../examples/ohagent-bench/", import.meta.url);
  for (const name of ["workflow.ts", "helpers/bench.mjs"]) copyFileSync(new URL(name, source), join(workflowDirectory, name));
  copyFileSync(new URL("../sdk.mjs", import.meta.url), join(workflowDirectory, "sdk.mjs"));
  const workflow = (await import(pathToFileURL(join(workflowDirectory, "workflow.ts")).href)).default;
  const project = join(directory, "workspace");
  mkdirSync(project);
  writeFileSync(join(project, "tasks.json"), JSON.stringify({ tasks: [{ key: "c001", suite: "standard", directory: "repos/r01", path: "src/source.c", head: "a".repeat(40) }] }));
  const calls = [];
  let investigateInput;
  const candidate = { path: "src/source.c", line: 1, text: "int value;", confidence: 0.8, cwes: ["CWE-123"], reason: "example" };
  const ctx = {
    runId: "test-kb-history", project, signal: new AbortController().signal,
    graph: { node: async key => key, connect: async () => {} },
    parallel: async (tasks, worker) => Promise.all(tasks.map(worker)),
    step: async (key, work, options) => {
      calls.push(key);
      if (key === "preflight") return [{ key: "c001", suite: "standard", directory: "repos/r01", path: "src/source.c", head: "a".repeat(40) }];
      if (key === "c001-rank") return { functions: [] };
      if (key === "c001-kb") return { mode: "history", oracle: false, scanned: 2, records: 1, entries: [], hints: [{ sha: "b".repeat(40), subject: "fix: guard", path: "src/source.c", line: 1 }], warnings: [] };
      if (key === "c001-investigate") { investigateInput = options.input; return { suspects: [candidate], finished: ["answered"], sourceRead: [true], votes: [1], usage: {} }; }
      if (key === "c001-verify") return { suspects: [candidate], alternates: [], summary: [], needsSecondPass: false, usage: {} };
      if (key === "c001-trace") return { guesses: [{ path: "src/source.c", line: 1, commits: [], cwes: ["CWE-123"] }], evidence: [], usage: {} };
      if (key === "c001-validate") return [{ path: "src/source.c", line: 1, commits: [], cwes: ["CWE-123"] }];
      if (key === "grade") return { directory: join(directory, "results", "test-kb-history"), snapshots: [], artifacts: [] };
      return work();
    },
    publish: async () => {}, log: async () => {},
  };
  const result = await workflow.run(ctx, { mode: "saturn", kb: "history" });
  assert.ok(calls.includes("c001-kb"));
  assert.ok(calls.includes("grade"));
  assert.equal(investigateInput.kb, 1);
  assert.equal(result.kbMode, "history");
  assert.equal(result.oracle, false);
});

test("saturn oracle KB skips grading and marks the result as not scored", async context => {
  const directory = mkdtempSync(join(tmpdir(), "codex-design-kb-oracle-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const workflowDirectory = join(directory, "workflow");
  mkdirSync(join(workflowDirectory, "helpers"), { recursive: true });
  const source = new URL("../examples/ohagent-bench/", import.meta.url);
  for (const name of ["workflow.ts", "helpers/bench.mjs"]) copyFileSync(new URL(name, source), join(workflowDirectory, name));
  copyFileSync(new URL("../sdk.mjs", import.meta.url), join(workflowDirectory, "sdk.mjs"));
  const workflow = (await import(pathToFileURL(join(workflowDirectory, "workflow.ts")).href)).default;
  const project = join(directory, "workspace");
  mkdirSync(project);
  writeFileSync(join(project, "tasks.json"), JSON.stringify({ tasks: [{ key: "c001", suite: "standard", directory: "repos/r01", path: "src/source.c", head: "a".repeat(40) }] }));
  const calls = [];
  const outputs = new Map();
  const candidate = { path: "src/source.c", line: 1, text: "int value;", confidence: 0.8, cwes: ["CWE-123"], reason: "oracle" };
  const ctx = {
    runId: "test-kb-oracle", project, signal: new AbortController().signal,
    graph: { node: async key => key, connect: async () => {} },
    parallel: async (tasks, worker) => Promise.all(tasks.map(worker)),
    step: async (key, work) => {
      calls.push(key);
      if (key === "preflight") return [{ key: "c001", suite: "standard", directory: "repos/r01", path: "src/source.c", head: "a".repeat(40) }];
      if (key === "c001-rank") return { functions: [] };
      if (key === "c001-kb") return { mode: "oracle", oracle: true, scanned: 0, records: 1, entries: [], hints: [{ sha: "c".repeat(40), subject: "oracle", path: "src/source.c", line: 1, oracle: true }], warnings: ["oracle"] };
      if (key === "c001-investigate") return { suspects: [candidate], finished: ["answered"], sourceRead: [true], votes: [1], usage: {} };
      if (key === "c001-verify") return { suspects: [candidate], alternates: [], summary: [], needsSecondPass: false, usage: {} };
      if (key === "c001-trace") return { guesses: [{ path: "src/source.c", line: 1, commits: [], cwes: ["CWE-123"] }], evidence: [], usage: {} };
      if (key === "c001-validate") return [{ path: "src/source.c", line: 1, commits: [], cwes: ["CWE-123"] }];
      return work();
    },
    publish: async (key, value) => { outputs.set(key, value); }, log: async () => {},
  };
  const result = await workflow.run(ctx, { mode: "saturn", kb: "oracle" });
  assert.ok(calls.includes("c001-kb"));
  assert.ok(!calls.includes("grade"));
  assert.equal(result.oracle, true);
  assert.equal(outputs.get("scores")[0].Score, "not scored");
  const summary = JSON.parse(readFileSync(join(directory, "results", "test-kb-oracle", "summary.json")));
  assert.equal(summary.oracle, true);
  assert.equal(summary.kbMode, "oracle");
});

test("saturn fix KB derives assisted candidates and still grades", async context => {
  const directory = mkdtempSync(join(tmpdir(), "codex-design-kb-fix-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const workflowDirectory = join(directory, "workflow");
  mkdirSync(join(workflowDirectory, "helpers"), { recursive: true });
  const source = new URL("../examples/ohagent-bench/", import.meta.url);
  for (const name of ["workflow.ts", "helpers/bench.mjs"]) copyFileSync(new URL(name, source), join(workflowDirectory, name));
  copyFileSync(new URL("../sdk.mjs", import.meta.url), join(workflowDirectory, "sdk.mjs"));
  const workflow = (await import(pathToFileURL(join(workflowDirectory, "workflow.ts")).href)).default;
  const project = join(directory, "workspace");
  const fullRepo = join(directory, "full-repo");
  const perCaseRepo = join(fullRepo, "repos", "r01");
  mkdirSync(project);
  mkdirSync(perCaseRepo, { recursive: true });
  writeFileSync(join(project, "tasks.json"), JSON.stringify({ tasks: [{ key: "c001", suite: "standard", directory: "repos/r01", path: "src/source.c", head: "a".repeat(40) }] }));
  const calls = [];
  let kbInput;
  const candidate = { path: "src/source.c", line: 2, text: "p->run();", confidence: 0.8, cwes: ["CWE-476"], reason: "fix diff" };
  const ctx = {
    runId: "test-kb-fix", project, signal: new AbortController().signal,
    graph: { node: async key => key, connect: async () => {} },
    parallel: async (tasks, worker) => Promise.all(tasks.map(worker)),
    step: async (key, work, options) => {
      calls.push(key);
      if (key === "preflight") return [{ key: "c001", suite: "standard", directory: "repos/r01", path: "src/source.c", head: "a".repeat(40) }];
      if (key === "c001-rank") return { functions: [] };
      if (key === "c001-kb") { kbInput = options.input; return { mode: "fix", oracle: false, assisted: true, scanned: 1, records: 1, fix_commit: "d".repeat(40), fix_parent: "e".repeat(40), entries: [], hints: [{ sha: "d".repeat(40), subject: "modify code", path: "src/source.c", line: 2, cwes: ["CWE-476"], assisted: true }], warnings: [] }; }
      if (key === "c001-investigate") return { suspects: [candidate], finished: ["answered"], sourceRead: [true], votes: [1], usage: {} };
      if (key === "c001-verify") return { suspects: [candidate], alternates: [], summary: [], needsSecondPass: false, usage: {} };
      if (key === "c001-trace") return { guesses: [{ path: "src/source.c", line: 2, commits: [], cwes: ["CWE-476"] }], evidence: [], usage: {} };
      if (key === "c001-validate") return [{ path: "src/source.c", line: 2, commits: [], cwes: ["CWE-476"] }];
      if (key === "grade") return { directory: join(directory, "results", "test-kb-fix"), snapshots: [], artifacts: [] };
      return work();
    },
    publish: async () => {}, log: async () => {},
  };
  const result = await workflow.run(ctx, { mode: "saturn", kb: "fix", fixRepo: fullRepo, fixCommit: "d".repeat(40), fixSnapshot: "e".repeat(40) });
  assert.ok(calls.includes("c001-kb"));
  assert.ok(calls.includes("grade"));
  assert.equal(kbInput.fixCommit, "d".repeat(40));
  assert.equal(kbInput.head, "e".repeat(40));
  assert.equal(kbInput.directory, perCaseRepo);
  assert.equal(result.kbMode, "fix");
  assert.equal(result.assisted, true);
  assert.equal(result.oracle, false);
});

test("repo scan partitions regions and publishes findings without grading", async context => {
  const directory = mkdtempSync(join(tmpdir(), "codex-design-repo-scan-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const workflowDirectory = join(directory, "workflow");
  mkdirSync(join(workflowDirectory, "helpers"), { recursive: true });
  const source = new URL("../examples/ohagent-bench/", import.meta.url);
  for (const name of ["workflow.ts", "helpers/bench.mjs"]) copyFileSync(new URL(name, source), join(workflowDirectory, name));
  copyFileSync(new URL("../sdk.mjs", import.meta.url), join(workflowDirectory, "sdk.mjs"));
  const workflow = (await import(pathToFileURL(join(workflowDirectory, "workflow.ts")).href)).default;
  const project = join(directory, "workspace");
  const repo = join(directory, "repo");
  mkdirSync(project);
  mkdirSync(repo);
  const calls = [];
  const outputs = new Map();
  const candidate = { path: "src/source.c", line: 4, text: "p[0] = 1;", confidence: 0.8, cwes: ["CWE-787"], reason: "bounds" };
  const ctx = {
    runId: "test-repo-scan", project, signal: new AbortController().signal,
    graph: { node: async key => key, connect: async () => {} },
    parallel: async (tasks, worker) => Promise.all(tasks.map(worker)),
    step: async (key, work, options) => {
      calls.push(key);
      if (key === "scan-preflight") return { head: "a".repeat(40), regions: [{ key: "r001", path: "src/source.c", start: 1, end: 10, steps: 18, runs: 2, priority: 9 }] };
      if (key === "r001-rank") return { functions: [] };
      if (key === "r001-investigate") return { suspects: [candidate], finished: ["answered"], sourceRead: [true], votes: [2], usage: {} };
      if (key === "r001-verify") return { suspects: [candidate], alternates: [], summary: [], needsSecondPass: false, usage: {} };
      if (key === "r001-trace") return { guesses: [{ path: "src/source.c", line: 4, commits: ["b".repeat(40)], cwes: ["CWE-787"] }], evidence: [], usage: {} };
      if (key === "r001-validate") return [{ path: "src/source.c", line: 4, commits: ["b".repeat(40)], cwes: ["CWE-787"] }];
      return work();
    },
    publish: async (key, value) => { outputs.set(key, value); }, log: async () => {},
  };
  const result = await workflow.run(ctx, { scanRepo: repo, scanRevision: "HEAD" });
  assert.ok(calls.includes("scan-preflight"));
  assert.ok(calls.includes("r001-investigate"));
  assert.ok(!calls.includes("grade"));
  assert.equal(result.scan, true);
  assert.equal(result.regions, 1);
  assert.equal(result.findings, 1);
  assert.equal(outputs.get("findings").length, 1);
  assert.equal(outputs.get("scores")[0].Score, "n/a");
});

test("repo scan findings merge across regions and rank by CWE severity", () => {
  const merged = mergeScanFindings([
    { Region: "r001", File: "src/a.c", Line: 10, Commits: ["a".repeat(40)], CWEs: ["CWE-476"], Confidence: 0.6, Reason: "null deref", Status: "completed" },
    { Region: "r002", File: "src/a.c", Line: 10, Commits: ["b".repeat(40)], CWEs: ["CWE-787"], Confidence: 0.8, Reason: "", Status: "no_prediction" },
    { Region: "r003", File: "src/b.c", Line: 2, Commits: [], CWEs: ["CWE-401"], Confidence: 0.4, Reason: "leak", Status: "completed" },
  ]);
  assert.equal(merged.raw, 3);
  assert.equal(merged.merged, 2);
  const primary = merged.findings[0];
  assert.deepEqual(primary.Regions, ["r001", "r002"]);
  assert.deepEqual(primary.Commits, ["a".repeat(40), "b".repeat(40)]);
  assert.equal(primary.Severity, "critical");
  assert.equal(primary.Confidence, 0.8);
  assert.equal(primary.Status, "completed");
  assert.equal(scanFindingRow(primary).Region, "r001, r002");
  assert.equal(severityOf(["CWE-476"]), "high");
  assert.equal(severityOf(["CWE-401"]), "low");
});

test("repo scan validation accepts absolute repository directories", async context => {
  const directory = mkdtempSync(join(tmpdir(), "codex-design-repo-validate-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const project = join(directory, "workspace");
  const repo = join(directory, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  mkdirSync(project);
  writeFileSync(join(repo, "src", "source.c"), "int a;\nint b;\n");
  const guesses = await validateGuesses(
    { project, signal: new AbortController().signal },
    { directory: repo, path: "src/source.c", head: "HEAD" },
    { guesses: [{ path: "src/source.c", line: 2, commits: [], cwes: ["CWE-787"] }] },
  );
  assert.deepEqual(guesses, [{ path: "src/source.c", line: 2, commits: [], cwes: ["CWE-787"] }]);
});

test("repo mode is explicit and rejects mixed case inputs", async context => {
  const directory = mkdtempSync(join(tmpdir(), "codex-design-repo-mode-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const workflowDirectory = join(directory, "workflow");
  mkdirSync(join(workflowDirectory, "helpers"), { recursive: true });
  const source = new URL("../examples/ohagent-bench/", import.meta.url);
  for (const name of ["workflow.ts", "helpers/bench.mjs"]) copyFileSync(new URL(name, source), join(workflowDirectory, name));
  copyFileSync(new URL("../sdk.mjs", import.meta.url), join(workflowDirectory, "sdk.mjs"));
  const workflow = (await import(pathToFileURL(join(workflowDirectory, "workflow.ts")).href)).default;
  const project = join(directory, "workspace");
  mkdirSync(project);
  const ctx = {
    runId: "test-repo-mode", project, signal: new AbortController().signal,
    graph: { node: async () => {}, connect: async () => {} },
    parallel: async () => [],
    step: async () => { throw new Error("validation should happen before any step"); },
    publish: async () => {},
    log: async () => {},
  };
  await assert.rejects(() => workflow.run(ctx, { runMode: "repo" }), /requires scanRepo/);
  await assert.rejects(() => workflow.run(ctx, { runMode: "case", scanRepo: project }), /requires runMode=repo/);
  await assert.rejects(() => workflow.run(ctx, { runMode: "repo", scanRepo: project, caseKeys: "c001" }), /does not accept caseKey/);
});

test("repo scan publishes one deduplicated finding for repeated file:line evidence", async context => {
  const directory = mkdtempSync(join(tmpdir(), "codex-design-repo-dedup-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const workflowDirectory = join(directory, "workflow");
  mkdirSync(join(workflowDirectory, "helpers"), { recursive: true });
  const source = new URL("../examples/ohagent-bench/", import.meta.url);
  for (const name of ["workflow.ts", "helpers/bench.mjs"]) copyFileSync(new URL(name, source), join(workflowDirectory, name));
  copyFileSync(new URL("../sdk.mjs", import.meta.url), join(workflowDirectory, "sdk.mjs"));
  const workflow = (await import(pathToFileURL(join(workflowDirectory, "workflow.ts")).href)).default;
  const project = join(directory, "workspace");
  const repo = join(directory, "repo");
  mkdirSync(project);
  mkdirSync(repo);
  const outputs = new Map();
  const candidate = { path: "src/source.c", line: 4, text: "p[0] = 1;", confidence: 0.8, cwes: ["CWE-787"], reason: "bounds" };
  const regions = ["r001", "r002"].map(key => ({ key, path: "src/source.c", start: 1, end: 10, steps: 18, runs: 1, priority: 9 }));
  const ctx = {
    runId: "test-repo-dedup", project, signal: new AbortController().signal,
    graph: { node: async key => key, connect: async () => {} },
    parallel: async (tasks, worker) => Promise.all(tasks.map(worker)),
    step: async (key, work) => {
      if (key === "scan-preflight") return { head: "a".repeat(40), candidateRegions: 2, omittedRegions: 0, fileSummary: [{ path: "src/source.c", regions: 2 }], regions };
      if (/^r00[12]-rank$/.test(key)) return { functions: [] };
      if (/^r00[12]-investigate$/.test(key)) return { suspects: [candidate], finished: ["answered"], sourceRead: [true], votes: [2], usage: {} };
      if (/^r00[12]-verify$/.test(key)) return { suspects: [candidate], alternates: [], summary: [], needsSecondPass: false, usage: {} };
      if (/^r00[12]-trace$/.test(key)) return { guesses: [{ path: "src/source.c", line: 4, commits: ["b".repeat(40)], cwes: ["CWE-787"] }], evidence: [], usage: {} };
      if (/^r00[12]-validate$/.test(key)) return [{ path: "src/source.c", line: 4, commits: ["b".repeat(40)], cwes: ["CWE-787"] }];
      return work();
    },
    publish: async (key, value) => { outputs.set(key, value); },
    log: async () => {},
  };
  const result = await workflow.run(ctx, { runMode: "repo", scanRepo: repo, scanRevision: "HEAD", suite: "all" });
  assert.equal(result.rawFindings, 2);
  assert.equal(result.findings, 1);
  assert.equal(result.duplicatesMerged, 1);
  assert.equal(outputs.get("findings").length, 1);
  assert.equal(outputs.get("findings")[0].Region, "r001, r002");
  assert.equal(outputs.get("findings")[0].Severity, "critical");
});
