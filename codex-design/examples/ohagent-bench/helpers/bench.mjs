import { spawn } from "node:child_process";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

export const MODEL = "deepseek-v4.1-flash";
export const readJson = file => JSON.parse(readFileSync(file, "utf8"));
export const writeJson = (file, value) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
export const python = process.env.OHAGENT_BENCH_PYTHON || join(homedir(), ".cache/codex2/ohagent-bench-python/bin/python");

export function isFatalProviderError(error) {
  return /(?:insufficient balance|insufficient funds|quota exceeded|billing limit)/i.test(String(error?.message || error));
}

export async function command(program, args, { cwd, signal, timeout = 120000, env = process.env, input } = {}) {
  return new Promise((resolveCommand, reject) => {
    const processHandle = spawn(program, args, { cwd, env, signal, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => processHandle.kill("SIGTERM"), timeout);
    processHandle.stdout.on("data", chunk => { stdout += chunk; });
    processHandle.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-12000); });
    processHandle.on("error", error => { clearTimeout(timer); reject(error); });
    processHandle.stdin?.on("error", error => { if (error.code !== "EPIPE") reject(error); });
    processHandle.on("close", code => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`${program} ${args[0]} failed (${code}): ${stderr.slice(-3000)}`));
      else resolveCommand(stdout.trim());
    });
    if (input !== undefined) processHandle.stdin.end(input);
  });
}

export async function nativeStage(ctx, task, stage, options = {}) {
  const directory = resolve(ctx.project, options.directory || task.directory);
  const data_dir = join(dirname(ctx.project), "results", ctx.runId, "native-data", task.key);
  const head = options.head || task.head;
  const path = options.path || task.path;
  const payload = { ...options, stage, directory, data_dir, head, path, scan: options.scan ?? task.scan ?? false };
  const output = await command(python, [fileURLToPath(new URL("./native.py", import.meta.url))], {
    cwd: directory, signal: ctx.signal, timeout: 900000, input: JSON.stringify(payload),
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file" },
  });
  return JSON.parse(output);
}

export function parseObject(text) {
  const plain = String(text).trim().replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, "");
  try { return JSON.parse(plain); }
  catch {
    const start = plain.indexOf("{");
    const end = plain.lastIndexOf("}");
    if (start < 0 || end < start) throw new Error("The worker did not return a JSON object");
    return JSON.parse(plain.slice(start, end + 1));
  }
}

export async function inventory(ctx, task) {
  const directory = resolve(ctx.project, task.directory);
  const head = await command("git", ["rev-parse", "HEAD"], { cwd: directory, signal: ctx.signal });
  if (head !== task.head) throw new Error(`Repository changed for ${task.key}`);
  const lines = readFileSync(join(directory, task.path), "utf8").split("\n");
  const outline = await command(python, ["-c", "import sys;from pathlib import Path;from ohagent.discover.outline import render_outline;print(render_outline(sys.argv[1],Path(sys.argv[1]).read_text(errors='replace').splitlines()))", task.path], { cwd: directory, signal: ctx.signal });
  return { lineCount: lines.length, outline: outline.slice(0, 22000), preview: lines.slice(0, Math.min(80, lines.length)).map((line, index) => `${index + 1}: ${line}`).join("\n") };
}

const normalized = value => String(value).trim().replace(/\s+/g, " ");

export function verifyCandidates(project, task, payload) {
  const lines = readFileSync(join(project, task.directory, task.path), "utf8").split("\n");
  const items = Array.isArray(payload.candidates) ? payload.candidates : Array.isArray(payload.guesses) ? payload.guesses : [];
  return items.slice(0, 3).flatMap(candidate => {
    const line = Number(candidate.line);
    if (!Number.isInteger(line) || line < 1 || line > lines.length || candidate.path && candidate.path !== task.path) return [];
    const quote = normalized(candidate.quote || lines[line - 1]);
    let located = line;
    if (quote && normalized(lines[line - 1]) !== quote) {
      const matches = lines.flatMap((text, index) => Math.abs(index + 1 - line) <= 8 && normalized(text) === quote ? [index + 1] : []);
      if (matches.length !== 1) return [];
      located = matches[0];
    }
    return [{ path: task.path, line: located, quote: lines[located - 1].trim(), reason: String(candidate.reason || candidate.explanation || "").slice(0, 2000), cwes: (candidate.cwes || []).map(String).slice(0, 2) }];
  });
}

export async function history(ctx, task, candidates) {
  const cwd = join(ctx.project, task.directory);
  const evidence = [];
  for (const candidate of candidates) {
    const blame = await command("git", ["blame", "-w", "-M", "-C", "--line-porcelain", "-L", `${candidate.line},${candidate.line}`, "HEAD", "--", task.path], { cwd, signal: ctx.signal });
    let chain;
    try { chain = await command("git", ["log", "--format=commit %H%n%s", "--no-color", "-L", `${candidate.line},${candidate.line}:${task.path}`, "HEAD"], { cwd, signal: ctx.signal, timeout: 60000 }); }
    catch (error) { chain = `Line history unavailable: ${error.message}`; }
    const blocks = chain.split(/(?=^commit [0-9a-f]{40}$)/m).filter(Boolean);
    const selected = blocks.length > 8 ? [...blocks.slice(0, 4), `[${blocks.length - 8} intermediate commits omitted]`, ...blocks.slice(-4)] : blocks;
    const windows = readFileSync(join(cwd, task.path), "utf8").split("\n").slice(Math.max(0, candidate.line - 9), candidate.line + 8).map((line, index) => `${Math.max(1, candidate.line - 8) + index}: ${line}`).join("\n");
    evidence.push({ ...candidate, sourceWindow: windows, blame: blame.slice(0, 7000), lineHistory: selected.map(block => block.slice(0, 6000)).join("\n").slice(0, 26000) });
  }
  return evidence;
}

export async function validateGuesses(ctx, task, payload) {
  if (!Array.isArray(payload.guesses)) throw new Error("Expected {guesses:[...]} from the tracing worker");
  const directory = resolve(ctx.project, task.directory);
  const lines = readFileSync(join(directory, task.path), "utf8").split("\n");
  const guesses = [];
  for (const item of payload.guesses.slice(0, 2)) {
    if (item.path !== task.path || !Number.isInteger(item.line) || item.line < 1 || item.line > lines.length) throw new Error("A returned location is outside the supplied target file");
    const commits = [];
    for (const commit of [...new Set(item.commits || [])].slice(0, 3)) {
      if (!/^[0-9a-f]{40}$/i.test(commit)) continue;
      try { await command("git", ["merge-base", "--is-ancestor", commit, task.head || "HEAD"], { cwd: resolve(ctx.project, task.directory), signal: ctx.signal }); commits.push(commit.toLowerCase()); }
      catch {}
    }
    const cwes = [...new Set(item.cwes || [])].filter(value => /^CWE-\d+$/.test(value)).slice(0, 2);
    guesses.push({ path: item.path, line: item.line, commits, cwes });
  }
  return guesses;
}

export function usageOf(answers) {
  const total = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, totalTokens: 0, unknownTurns: 0 };
  for (const answer of answers) {
    const usage = answer.usageDelta || answer.usage?.total || answer.usage;
    if (!usage) total.unknownTurns++;
    else {
      for (const key of ["inputTokens", "outputTokens", "cachedInputTokens"]) total[key] += Number(usage[key] || 0);
      total.totalTokens += Number(usage.totalTokens ?? Number(usage.inputTokens || 0) + Number(usage.outputTokens || 0));
    }
  }
  return total;
}

const CWE_SEVERITY = {
  "CWE-119": "critical",
  "CWE-120": "critical",
  "CWE-122": "critical",
  "CWE-125": "critical",
  "CWE-190": "high",
  "CWE-191": "high",
  "CWE-415": "critical",
  "CWE-416": "critical",
  "CWE-476": "high",
  "CWE-787": "critical",
  "CWE-22": "high",
  "CWE-23": "high",
  "CWE-59": "high",
  "CWE-78": "high",
  "CWE-94": "high",
  "CWE-269": "high",
  "CWE-362": "medium",
  "CWE-367": "medium",
  "CWE-400": "medium",
  "CWE-401": "low",
  "CWE-404": "low",
  "CWE-502": "high",
  "CWE-611": "medium",
  "CWE-665": "medium",
  "CWE-667": "medium",
  "CWE-672": "medium",
  "CWE-754": "medium",
  "CWE-770": "medium",
  "CWE-772": "low",
  "CWE-798": "high",
  "CWE-835": "medium",
  "CWE-862": "high",
  "CWE-863": "high",
  "CWE-918": "high",
};
export const SEVERITY_RANK = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };

export function severityOf(cwes = []) {
  let severity = "info";
  for (const value of cwes) {
    const cwe = String(value).toUpperCase().startsWith("CWE-") ? String(value).toUpperCase() : `CWE-${value}`;
    const candidate = CWE_SEVERITY[cwe];
    if (candidate && SEVERITY_RANK[candidate] > SEVERITY_RANK[severity]) severity = candidate;
  }
  return severity;
}

const unique = values => [...new Set(values.filter(value => value !== undefined && value !== null && String(value) !== ""))];
const statusRank = { completed: 3, no_prediction: 2, failed: 1, not_run: 0 };

export function mergeScanFindings(findings) {
  const merged = new Map();
  for (const finding of findings) {
    const regions = unique([...(finding.Regions || []), finding.Region]);
    const commits = unique(finding.Commits || []);
    const cwes = unique(finding.CWEs || []);
    const confidence = Number(finding.Confidence || 0);
    const key = `${finding.File}:${finding.Line}`;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, {
        File: finding.File,
        Line: finding.Line,
        Regions: regions,
        Commits: commits,
        CWEs: cwes,
        Severity: severityOf(cwes),
        Confidence: confidence,
        Reason: finding.Reason || "",
        Status: finding.Status || "",
      });
      continue;
    }
    existing.Regions = unique([...existing.Regions, ...regions]);
    existing.Commits = unique([...existing.Commits, ...commits]);
    existing.CWEs = unique([...existing.CWEs, ...cwes]);
    existing.Severity = SEVERITY_RANK[severityOf(existing.CWEs)] >= SEVERITY_RANK[existing.Severity] ? severityOf(existing.CWEs) : existing.Severity;
    existing.Confidence = Math.max(existing.Confidence, confidence);
    if (!existing.Reason && finding.Reason) existing.Reason = finding.Reason;
    if ((statusRank[finding.Status] ?? 0) > (statusRank[existing.Status] ?? 0)) existing.Status = finding.Status;
  }
  const values = [...merged.values()].sort((left, right) =>
    (SEVERITY_RANK[right.Severity] ?? 0) - (SEVERITY_RANK[left.Severity] ?? 0)
    || Number(right.Confidence || 0) - Number(left.Confidence || 0)
    || left.File.localeCompare(right.File)
    || Number(left.Line) - Number(right.Line)
  );
  return { findings: values, raw: findings.length, merged: values.length };
}

export function scanFindingRow(item) {
  return {
    Region: (item.Regions || []).join(", "),
    File: item.File,
    Line: item.Line,
    Commits: (item.Commits || []).slice(0, 2).join(", "),
    CWEs: (item.CWEs || []).slice(0, 2).join(", "),
    Severity: item.Severity || "info",
    Confidence: item.Confidence ?? "",
    Reason: item.Reason || "",
    Status: item.Status || "",
  };
}

export function scanSarif({ repo, revision, findings }) {
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [{
      tool: {
        driver: {
          name: "codex-design-ohagent-repo-scan",
          informationUri: "https://github.com/0rb1ts/codex2",
          rules: [],
        },
      },
      originalUriBaseIds: { SRCROOT: { uri: `file://${repo.replace(/\\/g, "/")}/` } },
      results: findings.map(item => ({
        ruleId: (item.CWEs || [])[0] || "ohagent.finding",
        level: ["critical", "high"].includes(item.Severity) ? "error" : item.Severity === "medium" ? "warning" : "note",
        message: { text: item.Reason || `Potential vulnerability at ${item.File}:${item.Line}` },
        locations: [{
          physicalLocation: {
            artifactLocation: { uri: item.File, uriBaseId: "SRCROOT" },
            region: { startLine: Number(item.Line) },
          },
        }],
        properties: {
          regions: item.Regions,
          commits: item.Commits,
          cwes: item.CWEs,
          confidence: item.Confidence,
          status: item.Status,
          revision,
        },
      })),
    }],
  };
}

export function loadReusableResults(project, tasks, reference, model) {
  if (!reference) return [];
  if (!/^run-[a-f0-9-]{36}$/.test(reference)) throw new Error("Reuse source must be a saved run ID");
  const directory = join(dirname(project), "results", reference);
  const summary = readJson(join(directory, "summary.json"));
  if (summary.model !== model) throw new Error("Reuse source used a different model");
  const selected = new Map(tasks.map(task => [task.key, task]));
  const seen = new Set();
  return readJson(join(directory, "workflow-results.json")).flatMap(result => {
    const task = selected.get(result.key);
    if (!["completed", "no_prediction"].includes(result.status) || !task) return [];
    if (seen.has(result.key) || result.suite !== task.suite || result.path !== task.path || !Array.isArray(result.guesses)) throw new Error("Reuse source does not match the selected tasks");
    seen.add(result.key);
    return [{ key: result.key, suite: result.suite, path: result.path, status: result.status, error: null, guesses: result.guesses, answers: [], usage: usageOf([]), elapsedSeconds: 0, reusedFrom: reference, originRun: result.originRun || result.reusedFrom || reference }];
  });
}

export async function grade(ctx, tasks, results, { source, model, elapsedSeconds }) {
  const directory = join(dirname(ctx.project), "results", ctx.runId);
  mkdirSync(directory, { recursive: true });
  const mapping = readJson(join(dirname(ctx.project), "control/mapping.json"));
  const artifacts = [];
  const snapshots = [];
  for (const suite of [...new Set(tasks.map(task => task.suite))]) {
    const chosen = tasks.filter(task => task.suite === suite);
    const original = readJson(mapping[chosen[0].key].casesFile);
    const selectedIds = new Set(chosen.map(task => mapping[task.key].id));
    const cases = { ...original, cases: original.cases.filter(item => selectedIds.has(item.id)) };
    const casesFile = join(directory, `${suite}-cases.json`);
    writeJson(casesFile, cases);
    const predictions = {};
    const runs = {};
    for (const task of chosen) {
      const result = results.find(item => item.key === task.key);
      const identity = mapping[task.key].id;
      predictions[identity] = result.guesses || [];
      runs[identity] = { status: ["completed", "no_prediction"].includes(result.status) ? "ok" : result.status, elapsed_s: result.elapsedSeconds, prompt_tokens: result.usage.inputTokens, prompt_cache_hit_tokens: result.usage.cachedInputTokens, completion_tokens: result.usage.outputTokens };
    }
    const predictionsFile = join(directory, `${suite}-predictions.json`);
    const snapshotFile = join(directory, `${suite}-score.json`);
    writeJson(predictionsFile, { model, predictions, runs });
    const output = await command(python, ["-m", "ohagent.cli", "bench", "score", "--cases", casesFile, "--predictions", predictionsFile, "--name", `codex-design-${suite}`, "--out", snapshotFile], { cwd: source, signal: ctx.signal, env: { ...process.env, DEEPSEEK_MODEL: model, OHAGENT_DATA_DIR: join(directory, "scorer-data") } });
    writeFileSync(join(directory, `${suite}-score.log`), output);
    const snapshot = readJson(snapshotFile);
    snapshot.meta = { ...snapshot.meta, model, workflowRun: ctx.runId, wall_time_s: elapsedSeconds, partial: results.some(result => !["completed", "no_prediction"].includes(result.status)), cost_note: "Provider billing not configured; scorer cost fields must not be interpreted as actual charges.", answer_isolation: "Only target path, source and ancestor history were supplied to bounded native investigators. Grading occurs after every case finishes." };
    writeJson(snapshotFile, snapshot);
    snapshots.push({ suite, file: snapshotFile, summary: snapshot.summary, results: snapshot.results });
    artifacts.push({ name: `${suite} predictions`, path: predictionsFile }, { name: `${suite} official project scorer snapshot`, path: snapshotFile });
  }
  writeJson(join(directory, "workflow-results.json"), results);
  return { directory, snapshots, artifacts };
}

export function reportText({ model, tasks, results, graded, elapsedSeconds, kbMode = "off", oracle = false, assisted = false }) {
  const usage = usageOf(results.flatMap(result => result.answers || []));
  const completed = results.filter(result => ["completed", "no_prediction"].includes(result.status)).length;
  const partial = completed !== tasks.length;
  const rows = oracle
    ? ["| oracle | not scored | — | — | — |"]
    : graded.snapshots.map(item => `| ${item.suite} | ${item.summary.points}/${item.summary.max_points} | ${item.summary.hits.location}/${item.summary.cases} | ${item.summary.hits.commit}/${item.summary.cases} | ${item.summary.hits.cwe}/${item.summary.cases} |`);
  const points = graded.snapshots.reduce((sum, item) => sum + item.summary.points, 0);
  const maximum = graded.snapshots.reduce((sum, item) => sum + item.summary.max_points, 0);
  const overall = !oracle && !partial && maximum ? `\nOverall: **${points}/${maximum} (${(100 * points / maximum).toFixed(1)}%)** · 85% target **${points / maximum >= 0.85 ? "met" : "not met"}**.\n` : "";
  const oracleNote = oracle ? "\n**ORACLE MODE — NOT SCORED.** Target repair metadata was exposed to the investigator. Do not compare this run with blind benchmark results.\n" : "";
  const assistedNote = assisted && !oracle ? "\n**ASSISTED — NOT BLIND.** A repair diff/commit was used to derive L1/L2/L3 candidates. Do not compare this run directly with blind benchmark results.\n" : "";
  const isolationNote = oracle
    ? "- Oracle mode intentionally exposes target repair labels; its output is diagnostic only."
    : assisted
      ? "- Assisted mode derives candidates from a repair diff, then lets the ordinary investigator and verifier confirm them."
    : "- Source positions and ancestor hashes are checked deterministically. No future repair objects or model-visible answer labels are available in the prepared repositories.";
  return `# OpenHarmony vulnerability benchmark${partial ? " · INCOMPLETE" : ""}\n\nModel: **${model}** · KB: **${kbMode}** · Selected cases: **${tasks.length}** · Scored cases: **${oracle ? 0 : completed}** · Model-run wall time: **${elapsedSeconds.toFixed(1)} seconds**\n${oracleNote}${assistedNote}${partial ? "\n**Partial diagnostic only.** Provider or execution failures are excluded from the score table. Do not compare this to a full suite.\n" : overall}\n| Suite | Score | Location | Introducing commit | CWE |\n|---|---:|---:|---:|---:|\n${rows.join("\n") || "| No scored cases | — | — | — | — |"}\n\n## Execution\n\n- ${completed} completed (including ${results.filter(item => item.status === "no_prediction").length} no-prediction cases scored as zero); ${results.filter(item => item.status === "failed").length} failed; ${results.filter(item => item.status === "not_run").length} not run.\n- Ohagent's bounded read-only investigator locates source defects. Uncertain cases receive a short source-evidence synthesis; only unresolved balanced-mode cases get an independent second investigation. Its native trace engine follows ancestor line history.\n${isolationNote}\n- Scoring occurs after inference and never feeds labels back into a case. Existing standard and holdout sets are engineering regression data, not untouched acceptance data.\n\n## Reported usage\n\n- Billed completed calls: ${usage.inputTokens.toLocaleString()} input tokens (${usage.cachedInputTokens.toLocaleString()} server-cached), ${usage.outputTokens.toLocaleString()} output, ${usage.totalTokens.toLocaleString()} total.\n- Failed or interrupted requests may incur additional tokens; these totals are a lower bound. Currency cost is not estimated without provider rates.\n\n## Scoring limits\n\nThe unmodified ohagent scorer awards 5 points for location, then 4 for the introducing commit, then 1 for CWE. At most 2 locations / 3 commit candidates / 2 CWEs are accepted. CWE credit requires the prior two levels to pass. These are reviewed/advisory labels, not official contest answers.\n\nAn unbiased 85% or 95% acceptance claim needs a newly sealed set and a preregistered run. Older baselines used deepseek-v4-flash and different budgets, so they are reference only.\n\nArtifacts: \`${graded.directory}\`.\n`;
}

export function scanReportText({
  repo,
  revision,
  tasks,
  results,
  findings,
  elapsedSeconds,
  candidateRegions = 0,
  omittedRegions = 0,
  duplicatesMerged = 0,
  fileSummary = [],
}) {
  const usage = usageOf(results.flatMap(result => result.answers || []));
  const completed = results.filter(result => ["completed", "no_prediction"].includes(result.status)).length;
  const counts = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const finding of findings) counts[finding.Severity] = (counts[finding.Severity] || 0) + 1;
  const severityRows = ["critical", "high", "medium", "low", "info"].map(severity =>
    `| ${severity} | ${counts[severity] || 0} |`
  );
  const rows = findings.slice(0, 120).map(item =>
    `| ${item.Severity} | ${item.File}:${item.Line} | ${(item.Regions || []).join(", ") || "—"} | ${(item.CWEs || []).join(", ") || "—"} | ${item.Confidence ?? "—"} |`
  );
  const fileRows = fileSummary.slice(0, 20).map(item => `| ${item.path} | ${item.regions} |`);
  return `# Repository vulnerability scan\n\nRepo: **${repo}** · Revision: **${revision}** · Selected regions: **${tasks.length}** · Candidate regions: **${candidateRegions || tasks.length}** · Omitted: **${omittedRegions}** · Completed: **${completed}** · Findings: **${findings.length}** · Wall time: **${elapsedSeconds.toFixed(1)} seconds**\n\nThis is discovery, not a labeled benchmark score. Findings are source-verified candidates from bounded investigators; they still require human triage. ${duplicatesMerged ? `${duplicatesMerged} cross-region duplicate(s) were merged by file:line.` : ""}\n\n| Severity | Findings |\n|---|---:|\n${severityRows.join("\n")}\n\n| Severity | Location | Regions | CWE | Confidence |\n|---|---|---|---:|---:|\n${rows.join("\n") || "| — | No findings | — | — | — |"}\n\n## Selected files\n\n| File | Regions |\n|---|---:|\n${fileRows.join("\n") || "| — | — |"}\n\n## Reported usage\n\n- ${usage.inputTokens.toLocaleString()} input tokens (${usage.cachedInputTokens.toLocaleString()} server-cached), ${usage.outputTokens.toLocaleString()} output, ${usage.totalTokens.toLocaleString()} total.\n- Failed or interrupted requests may incur additional tokens; these totals are a lower bound.\n\n## Limits\n\n- Regions are non-overlapping; oversized functions are split at statement/brace boundaries, and large gaps become block regions.\n- Investigators receive a bounded caller/reference context pack, but cross-file call graphs and taint propagation are not exhaustive.\n- Findings are deduplicated by \`file:line\`; severity is a CWE-based heuristic, not a verified CVSS score.\n- This report is not an acceptance score and has no ground-truth labels.\n`;
}
