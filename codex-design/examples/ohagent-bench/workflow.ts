import { defineWorkflow } from "./sdk.mjs";
import { dirname, join, resolve } from "node:path";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { MODEL, readJson, writeJson, nativeStage, validateGuesses, usageOf, grade, reportText, scanReportText, mergeScanFindings, scanFindingRow, scanSarif, isFatalProviderError } from "./helpers/bench.mjs";

export default defineWorkflow({
  async run(ctx, input) {
    const started = Date.now();
    const model = String(input.model || MODEL);
    const concurrency = Math.max(1, Math.min(4, Math.trunc(Number(input.concurrency) || 4)));
    const requestedRunMode = String(input.runMode || "").trim();
    if (requestedRunMode && !["case", "repo"].includes(requestedRunMode)) throw new Error("runMode must be case or repo");
    const scanRepo = input.scanRepo ? resolve(ctx.project, String(input.scanRepo)) : null;
    const runMode = requestedRunMode || (scanRepo ? "repo" : "case");
    if (runMode === "repo" && !scanRepo) throw new Error("runMode=repo requires scanRepo");
    if (runMode === "case" && scanRepo) throw new Error("scanRepo requires runMode=repo");
    const scanRevision = String(input.scanRevision || "HEAD").trim();
    const scanStepCap = Math.max(4, Math.min(40, Math.trunc(Number(input.scanMaxSteps) || 40)));
    const requestedSuite = String(input.suite || "").trim();
    const suite = runMode === "repo"
      ? (requestedSuite && requestedSuite !== "all" ? requestedSuite : "scan")
      : (requestedSuite || "all");
    let mode = String(input.mode || "fast");
    if (runMode === "repo") mode = "saturn";
    const kbMode = String(input.kb || "off");
    const fixCommit = String(input.fixCommit || "").trim();
    if (!["all", "standard", "holdout", "scan"].includes(suite)) throw new Error("Suite must be all, standard, holdout or scan");
    if (runMode === "repo" && suite !== "scan") throw new Error("Repo mode requires suite=scan");
    if (runMode === "case" && suite === "scan") throw new Error("suite=scan requires runMode=repo");
    if (runMode === "repo" && (input.caseKey || input.caseKeys)) throw new Error("Repo mode does not accept caseKey or caseKeys");
    if (!["fast", "balanced", "saturn"].includes(mode)) throw new Error("Mode must be fast, balanced or saturn");
    if (!["off", "history", "oracle", "fix"].includes(kbMode)) throw new Error("KB mode must be off, history, oracle or fix");
    if (kbMode !== "off" && mode !== "saturn") throw new Error("KB mode is supported only in saturn mode");
    if (runMode === "repo" && ["oracle", "fix"].includes(kbMode)) throw new Error("Repo scan supports only kb=off or kb=history");
    const oracle = kbMode === "oracle";
    const assisted = oracle || kbMode === "fix";
    if (input.reuseRun) throw new Error("Previous generic-agent predictions cannot be reused in a controlled native-investigator run");
    const source = resolve(ctx.project, "../../ohagent");
    const control = join(dirname(ctx.project), "control");
    const fixRepo = input.fixRepo ? resolve(ctx.project, String(input.fixRepo)) : null;
    const fixSnapshot = input.fixSnapshot ? String(input.fixSnapshot).trim() : null;
    if (fixRepo && !existsSync(fixRepo)) throw new Error(`Fix repository does not exist: ${fixRepo}`);
    const fixRepoFor = task => {
      if (!fixRepo) return undefined;
      const candidate = join(fixRepo, task.directory);
      return existsSync(candidate) ? candidate : fixRepo;
    };
    let tasks;
    let scanSummary = null;
    if (scanRepo) {
      if (!existsSync(scanRepo)) throw new Error(`Scan repository does not exist: ${scanRepo}`);
      const scanTask = { key: "scan", suite: "scan", directory: scanRepo, path: "", head: scanRevision };
      const scan = await ctx.step("scan-preflight", () => nativeStage(ctx, scanTask, "scan-regions", {
        directory: scanRepo,
        head: scanRevision,
        maxRegions: input.scanMaxRegions,
        maxFiles: input.scanMaxFiles,
        maxInvestigators: input.scanMaxInvestigators,
        maxRegionLines: input.scanRegionLines,
        maxFunctions: input.scanRegionFunctions,
        maxRegionsPerFile: input.scanMaxRegionsPerFile,
        minPriority: input.scanMinPriority,
        contextRefs: input.scanContextRefs,
        contextLines: input.scanContextLines,
        maxContextChars: input.scanContextChars,
        paths: String(input.scanPaths || "").split(",").map(path => path.trim()).filter(Boolean),
      }), { input: { repo: scanRepo, revision: scanRevision } });
      scanSummary = scan;
      tasks = (scan.regions || []).map(region => ({
        key: region.key,
        suite: "scan",
        scan: true,
        directory: scanRepo,
        path: region.path,
        head: scan.head || scanRevision,
        region: { start: region.start, end: region.end },
        kind: region.kind,
        symbol: region.symbol,
        functions: region.functions,
        context: region.context,
        steps: Math.min(region.steps, scanStepCap),
        runs: region.runs,
        priority: region.priority,
      }));
      if (!tasks.length) throw new Error("No source regions found in the scan repository");
    } else {
      tasks = await ctx.step("preflight", () => {
        const manifest = readJson(join(ctx.project, "tasks.json"));
        const only = String(input.caseKey || "").trim();
        const onlyList = String(input.caseKeys || "")
          .split(",")
          .map(item => item.trim())
          .filter(Boolean);
        const chosen = manifest.tasks
          .filter(task => (suite === "all" || task.suite === suite) && (onlyList.length ? onlyList.includes(task.key) : (!only || task.key === only)))
          .slice(0, Math.max(1, Math.min(36, Number(input.maxCases) || 36)));
        if (!chosen.length) throw new Error("No prepared tasks found; run prepare.mjs first");
        for (const task of chosen) {
          if (!/^c\d{3}$/.test(task.key) || !/^repos\/r\d{2}$/.test(task.directory) || !/^[0-9a-f]{40}$/.test(task.head) || typeof task.path !== "string" || task.path.startsWith("/") || task.path.split("/").includes("..")) throw new Error("Prepared task manifest contains an invalid repository or source path");
        }
        return chosen;
      }, { input: { suite, maxCases: input.maxCases || 36 } });
    }
    if (kbMode === "fix" && fixCommit && tasks.length > 1) throw new Error("fixCommit is supported for a single case; run one case at a time or omit it to use each case's label");
    const results = [];
    let providerFailure = null;
    const states = new Map(tasks.map(task => [task.key, { Case: task.key, Suite: task.suite, File: task.path, Region: task.region ? `${task.region.start}-${task.region.end}` : "", Stage: "queued", Seconds: 0, Tokens: 0, Score: scanRepo ? "n/a" : "pending" }]));
    let publication = Promise.resolve();
    const publishProgress = () => {
      publication = publication.then(async () => {
        await ctx.publish("cases", [...states.values()]);
        const usage = usageOf(results.flatMap(result => result.answers || []));
        await ctx.publish("stats", { Cases: tasks.length, Completed: results.filter(result => ["completed", "no_prediction"].includes(result.status)).length, Failed: results.filter(result => result.status === "failed").length, "Not run": results.filter(result => result.status === "not_run").length, "Billed tokens": usage.totalTokens, Seconds: Math.round((Date.now() - started) / 1000) });
      });
      return publication;
    };
    await publishProgress();
    await ctx.publish("report", mode === "saturn"
      ? "# Benchmark in progress\n\nEach case first runs a zero-token surface ranker, then a bounded read-only investigator with the Saturn trust-boundary method, then an independent adversarial verifier. Only verified or context-limited candidates enter the native tracer. A second independent pass runs only when the verifier cannot confirm the first pass.\n\nLabels stay outside the worker workspace; scoring runs after all selected cases finish."
      : "# Benchmark in progress\n\nEach case uses ohagent's bounded, read-only investigator. Uncertain results receive a short source-evidence synthesis; a second independent investigation runs only if synthesis cannot resolve them. The native tracer follows the change chain.\n\nLabels stay outside the worker workspace; scoring runs after all selected cases finish.");
    await ctx.parallel(tasks, async task => {
      const caseStarted = Date.now();
      const answers = [];
      if (providerFailure) {
        const result = { key: task.key, suite: task.suite, path: task.path, status: "not_run", error: providerFailure, guesses: [], answers, usage: usageOf(answers), elapsedSeconds: 0 };
        results.push(result);
        states.get(task.key).Stage = "not run";
        await publishProgress();
        return result;
      }
      const group = `case-${task.key}`;
      const locateNode = `investigate-${task.key}`;
      const rankNode = `rank-${task.key}`;
      const kbNode = `kb-${task.key}`;
      const auditNode = `audit-${task.key}`;
      const synthesisNode = `synthesize-${task.key}`;
      const retryNode = `retry-${task.key}`;
      const verifyNode = `verify-${task.key}`;
      const traceNode = `trace-${task.key}`;
      const checkNode = `check-${task.key}`;
      const regionLabel = task.region ? `:${task.region.start}-${task.region.end}` : "";
      const symbolLabel = task.symbol ? ` · ${task.symbol}` : "";
      await ctx.graph.node(group, { kind: "group", parent: "cases", title: `${task.key} · ${task.path.split("/").pop()}${regionLabel}${symbolLabel}`, description: `${task.suite} · ${task.kind || "region"} · ${task.path}${regionLabel}`, status: "running" });
      await ctx.graph.node(locateNode, { kind: "task", parent: group, title: "Bounded source investigation", after: "preflight", description: `ohagent investigator · ${task.directory}` });
      if (mode === "saturn") await ctx.graph.node(rankNode, { kind: "task", parent: group, title: "Zero-token surface ranking", after: "preflight", description: "trust-boundary and sink heuristics" });
      if (kbMode !== "off") await ctx.graph.node(kbNode, { kind: "task", parent: group, title: oracle ? "Oracle fix metadata" : kbMode === "fix" ? "Repair-diff L1/L2/L3" : "Ancestor fix KB", after: "preflight", description: oracle ? "exposes target repair labels; not scored" : kbMode === "fix" ? "derives L1/L2/L3 candidates from a repair diff; assisted, not blind" : "historical security-fix patterns before this revision" });
      await ctx.graph.node(traceNode, { kind: "task", parent: group, title: "Trace the change chain", after: locateNode });
      await ctx.graph.node(checkNode, { kind: "task", parent: group, title: "Validate evidence", after: traceNode });
      let guesses = [];
      let status = "completed";
      let error = null;
      try {
        let rank = null;
        let kb = null;
        const auditSuspects = [];
        let found = { suspects: [], sourceRead: [], finished: [] };
        let investigated = false;
        if (mode === "saturn") {
          states.get(task.key).Stage = "ranking";
          await publishProgress();
          rank = await ctx.step(`${task.key}-rank`, () => nativeStage(ctx, task, "rank", { region: task.region }), { node: rankNode, input: { head: task.head, region: task.region || null } });
          await ctx.graph.node(rankNode, { data: { functions: rank.functions?.slice(0, 8), regions: rank.regions?.slice(0, 6), hotLines: rank.hotLines?.slice(0, 12), pathReasons: rank.pathReasons } });
          if (kbMode !== "off") {
            states.get(task.key).Stage = "loading kb";
            await publishProgress();
            kb = await ctx.step(`${task.key}-kb`, () => nativeStage(ctx, task, "kb", {
              kbMode,
              source,
              control,
              taskKey: task.key,
              fixCommit: fixCommit || undefined,
              directory: kbMode === "fix" ? fixRepoFor(task) : undefined,
              head: kbMode === "fix" ? (fixSnapshot || undefined) : undefined,
              since: input.kbSince,
              maxCommits: input.kbMaxCommits,
              minScore: input.kbMinScore,
              maxHints: input.kbMaxHints,
            }), { node: kbNode, input: { head: fixSnapshot || task.head, kbMode, fixCommit: fixCommit || null, directory: kbMode === "fix" ? fixRepoFor(task) : null } });
            await ctx.graph.node(kbNode, {
              data: {
                mode: kb.mode,
                oracle: kb.oracle,
                assisted: kb.assisted,
                scanned: kb.scanned,
                records: kb.records,
                fixCommit: kb.fix_commit,
                fixParent: kb.fix_parent,
                skipped: kb.skipped,
                entries: (kb.entries || []).slice(0, 8),
                hints: (kb.hints || []).slice(0, 8),
                warnings: kb.warnings,
              },
            });
            await ctx.publish(`kb-${task.key}`, {
              ...kb,
              entries: (kb.entries || []).slice(0, 20),
              hints: (kb.hints || []).slice(0, 20),
            }, { from: kbNode });
          }
          const investigationRuns = task.runs || 2;
          await ctx.graph.node(locateNode, { kind: "task", parent: group, title: `${investigationRuns} independent investigation${investigationRuns === 1 ? "" : "s"}`, after: rankNode, description: `${investigationRuns} read-only investigator${investigationRuns === 1 ? "" : "s"} · high effort · rank hints` });
          states.get(task.key).Stage = `investigating (${investigationRuns} run${investigationRuns === 1 ? "" : "s"})`;
          await publishProgress();
          found = await ctx.step(`${task.key}-investigate`, () => nativeStage(ctx, task, "investigate", { model, max_steps: task.steps || 20, saturn: true, rank, runs: task.runs || 2, thinking: true, region: task.region, context: task.context, kb: kb?.hints || [], kbEntries: kb?.entries || [] }), { node: locateNode, input: { head: task.head, model, mode, region: task.region || null, context: task.context?.callers?.length || 0, kb: kb?.hints?.length || 0, kbEntries: kb?.entries?.length || 0 } });
          answers.push(found);
          investigated = true;
          await ctx.graph.node(locateNode, { data: { steps: found.steps, tools: found.tools, toolTrace: found.toolTrace, suspects: found.suspects, votes: found.votes, sourceRead: found.sourceRead, finished: found.finished } });
        } else {
          states.get(task.key).Stage = "investigating";
          await publishProgress();
          found = await ctx.step(`${task.key}-investigate`, () => nativeStage(ctx, task, "investigate", { model, max_steps: mode === "fast" ? 12 : 16 }), { node: locateNode, input: { head: task.head, model, mode } });
          answers.push(found);
          investigated = true;
          await ctx.graph.node(locateNode, { data: { steps: found.steps, tools: found.tools, toolTrace: found.toolTrace, suspects: found.suspects, sourceRead: found.sourceRead, finished: found.finished } });
        }
        if (mode === "saturn") {
          await ctx.graph.node(verifyNode, { kind: "task", parent: group, title: "Adversarial verification", after: locateNode });
          states.get(task.key).Stage = "verifying";
          await publishProgress();
          const ranked = [...found.suspects, ...auditSuspects]
            .filter((suspect, index, items) => items.findIndex(other => other.path === suspect.path && other.line === suspect.line) === index)
            .sort((left, right) => Number(right.votes || 0) - Number(left.votes || 0) || Number(right.confidence || 0) - Number(left.confidence || 0));
          const top = ranked.slice(0, 3);
          const topCwes = new Set(top.flatMap(item => item.cwes || []));
          const topFunctions = new Set(top.map(item => item.function));
          const novelty = (item) =>
            (item.cwes || []).filter(cwe => !topCwes.has(cwe)).length + (topFunctions.has(item.function) ? 0 : 1);
          const staticHedge = ranked
            .filter(item => item.static && !top.some(entry => entry.path === item.path && entry.line === item.line))
            .sort((left, right) => novelty(right) - novelty(left) || Number(right.confidence || 0) - Number(left.confidence || 0))[0];
          const combined = [...ranked.slice(0, 3), ...(staticHedge ? [staticHedge] : [])]
            .filter((suspect, index, items) => items.findIndex(other => other.path === suspect.path && other.line === suspect.line) === index)
            .slice(0, 4);
          let verified = await ctx.step(`${task.key}-verify`, () => nativeStage(ctx, task, "verify", { model, suspects: combined, rank }), { node: verifyNode, input: { head: task.head, suspects: combined } });
          answers.push(verified);
          await ctx.graph.node(verifyNode, { data: { summary: verified.summary, alternates: verified.alternates, needsSecondPass: verified.needsSecondPass } });
          const auditRefuted = verified.summary?.some(item => item.falsePositiveKind === "guard");
          const needSecond = !investigated && (auditRefuted || !verified.suspects.length);
          if (needSecond) {
            await ctx.graph.node(retryNode, { kind: "task", parent: group, title: "Investigator fallback", after: verifyNode });
            states.get(task.key).Stage = "investigator fallback";
            await publishProgress();
            const retried = await ctx.step(`${task.key}-retry`, () => nativeStage(ctx, task, "investigate", { model, max_steps: Math.min(task.steps || 12, 12), saturn: true, rank, sample: 1, survey: auditSuspects, avoid: auditSuspects, region: task.region, kb: kb?.hints || [], kbEntries: kb?.entries || [] }), { node: retryNode, input: { head: task.head, model, mode, region: task.region || null, kb: kb?.hints?.length || 0, kbEntries: kb?.entries?.length || 0 } });
            answers.push(retried);
            await ctx.graph.node(retryNode, { data: { steps: retried.steps, tools: retried.tools, toolTrace: retried.toolTrace, suspects: retried.suspects, sourceRead: retried.sourceRead, finished: retried.finished } });
            const retryCombined = [...retried.suspects, ...found.suspects, ...auditSuspects]
              .filter((suspect, index, items) => items.findIndex(other => other.path === suspect.path && other.line === suspect.line) === index)
              .sort((left, right) => Number(right.confidence || 0) - Number(left.confidence || 0))
              .slice(0, 3);
            const reverified = await ctx.step(`${task.key}-reverify`, () => nativeStage(ctx, task, "verify", { model, suspects: retryCombined, rank }), { node: verifyNode, input: { head: task.head, suspects: retryCombined } });
            answers.push(reverified);
            const combined = [...reverified.suspects, ...reverified.alternates, ...verified.suspects, ...verified.alternates];
            const order = { confirmed: 0, needs_context: 1, alternate: 2, false_positive: 3 };
            const unique = combined.filter((suspect, index) => combined.findIndex(other => other.path === suspect.path && other.line === suspect.line) === index)
              .sort((left, right) => (order[left.verifier?.verdict] ?? 1) - (order[right.verifier?.verdict] ?? 1) || Number(right.confidence || 0) - Number(left.confidence || 0))
              .slice(0, 2);
            found = { ...found, suspects: unique, sourceRead: unique.map(() => true), finished: [...(found.finished || []), ...(retried.finished || [])], verifier: [...(verified.summary || []), ...(reverified.summary || [])] };
            await ctx.graph.node(verifyNode, { data: { summary: found.verifier, needsSecondPass: false } });
          } else {
            const primary = verified.suspects[0];
            const verifiedCwes = new Set(verified.suspects.slice(0, 2).flatMap(item => item.cwes || []));
            const verifiedStatic = verified.suspects
              .filter(item => item.static && item.line !== primary?.line)
              .sort((left, right) => (right.cwes || []).filter(cwe => !verifiedCwes.has(cwe)).length - (left.cwes || []).filter(cwe => !verifiedCwes.has(cwe)).length || Number(right.confidence || 0) - Number(left.confidence || 0))[0]
              || (verified.alternates || []).find(item => item.static);
            const otherSuspect = verified.suspects.find(item => item.line !== primary?.line);
            const primaryAlt = (verified.alternates || []).find(item => item.sourceLine === primary?.line);
            const secondary = verifiedStatic || otherSuspect || primaryAlt || (verified.alternates || [])[0];
            const finalSuspects = [primary, secondary].filter(Boolean).slice(0, 2);
            found = { ...found, suspects: finalSuspects, sourceRead: finalSuspects.map(() => true), verifier: verified.summary };
          }
          await ctx.graph.node(traceNode, { after: verifyNode });
        } else {
          const uncertain = found.finished.every(state => state === "failed") || !found.suspects.length || Number(found.suspects[0].confidence) < 0.6 || found.sourceRead?.[0] === false;
          if (uncertain && (mode === "balanced" || !found.suspects.length)) {
            await ctx.graph.node(synthesisNode, { kind: "task", parent: group, title: "Source-evidence synthesis", after: locateNode });
            states.get(task.key).Stage = "synthesizing";
            await publishProgress();
            const synthesis = await ctx.step(`${task.key}-synthesize`, () => nativeStage(ctx, task, "synthesize", { model, found }), { node: synthesisNode, input: { head: task.head, model, found } });
            answers.push(synthesis);
            await ctx.graph.node(synthesisNode, { data: { suspects: synthesis.suspects, sourceRead: synthesis.sourceRead, evidenceChars: synthesis.evidenceChars, finished: synthesis.finished } });
            if (synthesis.suspects.length) {
              const combined = [...synthesis.suspects.map((suspect, index) => ({ suspect, sourceRead: synthesis.sourceRead[index] })), ...found.suspects.map((suspect, index) => ({ suspect, sourceRead: found.sourceRead?.[index] }))];
              const unique = combined.filter((entry, index) => combined.findIndex(other => other.suspect.path === entry.suspect.path && other.suspect.line === entry.suspect.line) === index).slice(0, 2);
              found = { ...found, suspects: unique.map(entry => entry.suspect), sourceRead: unique.map(entry => entry.sourceRead), finished: synthesis.finished };
              await ctx.graph.node(traceNode, { after: synthesisNode });
            } else if (mode === "balanced") {
              await ctx.graph.node(retryNode, { kind: "task", parent: group, title: "Independent second investigation", after: synthesisNode });
              states.get(task.key).Stage = "second investigation";
              await publishProgress();
              const retried = await ctx.step(`${task.key}-retry`, () => nativeStage(ctx, task, "investigate", { model, max_steps: 16, runs: 2 }), { node: retryNode, input: { head: task.head, model, mode } });
              answers.push(retried);
              await ctx.graph.node(retryNode, { data: { steps: retried.steps, tools: retried.tools, toolTrace: retried.toolTrace, suspects: retried.suspects, sourceRead: retried.sourceRead, votes: retried.votes, finished: retried.finished } });
              if (retried.suspects.length) found = retried;
              await ctx.graph.node(traceNode, { after: retryNode });
            }
          }
        }
        states.get(task.key).Stage = "tracing";
        await publishProgress();
        const traced = await ctx.step(`${task.key}-trace`, () => nativeStage(ctx, task, "trace", { model, suspects: found.suspects }), { node: traceNode, input: { head: task.head, model, suspects: found.suspects } });
        answers.push(traced);
        await ctx.graph.node(traceNode, { data: { evidence: traced.evidence, guesses: traced.guesses } });
        states.get(task.key).Stage = "validating";
        await publishProgress();
        guesses = await ctx.step(`${task.key}-validate`, () => validateGuesses(ctx, task, traced), { node: checkNode, input: traced.guesses });
        if (!guesses.length) status = "no_prediction";
        await ctx.publish(`prediction-${task.key}`, { guesses, evidence: traced.evidence, source: task.path }, { from: checkNode });
      } catch (failure) {
        ctx.signal.throwIfAborted();
        status = "failed";
        error = failure.message;
        if (isFatalProviderError(failure)) providerFailure ||= "Model provider rejected requests: insufficient balance or quota";
        await ctx.log(`${task.key}: ${error}`);
      }
      const result = { key: task.key, suite: task.suite, path: task.path, status, error, guesses, answers, usage: usageOf(answers), elapsedSeconds: Math.round((Date.now() - caseStarted) / 100) / 10 };
      results.push(result);
      Object.assign(states.get(task.key), { Stage: status, Seconds: result.elapsedSeconds, Tokens: result.usage.totalTokens });
      await ctx.graph.node(group, { status: ["completed", "no_prediction"].includes(status) ? "completed" : "failed", data: { guesses: guesses.length, error } });
      if (!oracle && !scanRepo) await ctx.graph.connect(checkNode, "grade", { kind: "dependency" });
      await publishProgress();
      return result;
    }, { concurrency, key: "cases", title: "Independent source investigations" });
    await publication;
    const elapsedSeconds = Math.round((Date.now() - started) / 100) / 10;
    if (scanRepo) {
      const directory = join(dirname(ctx.project), "results", ctx.runId);
      const rawFindings = [];
      for (const result of results) {
        const suspects = (result.answers || []).flatMap(answer => Array.isArray(answer.suspects) ? answer.suspects : []);
        for (const guess of result.guesses || []) {
          const suspect = suspects.find(item => item.path === guess.path && item.line === guess.line) || {};
          rawFindings.push({
            Region: result.key,
            Regions: [result.key],
            File: guess.path,
            Line: guess.line,
            Commits: [...new Set(guess.commits || [])].slice(0, 3),
            CWEs: [...new Set(guess.cwes || [])].slice(0, 2),
            Confidence: Number(suspect.confidence ?? 0),
            Reason: suspect.reason || "",
            Status: result.status,
          });
        }
      }
      const merged = mergeScanFindings(rawFindings);
      const uniqueFindings = merged.findings;
      const publishedFindings = uniqueFindings.map(scanFindingRow);
      const duplicatesMerged = Math.max(0, merged.raw - merged.merged);
      const findingsBySeverity = uniqueFindings.reduce((counts, item) => {
        counts[item.Severity] = (counts[item.Severity] || 0) + 1;
        return counts;
      }, {});
      const fileSummary = scanSummary?.fileSummary?.length
        ? scanSummary.fileSummary
        : [...new Set(tasks.map(task => task.path))].map(path => ({ path, regions: tasks.filter(task => task.path === path).length }));
      const completed = results.filter(result => ["completed", "no_prediction"].includes(result.status)).length;
      const report = scanReportText({
        repo: scanRepo,
        revision: scanRevision,
        tasks,
        results,
        findings: uniqueFindings,
        elapsedSeconds,
        candidateRegions: scanSummary?.candidateRegions || tasks.length,
        omittedRegions: scanSummary?.omittedRegions || 0,
        duplicatesMerged,
        fileSummary,
      });
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "report.md"), report);
      writeJson(join(directory, "scan-findings.json"), {
        repo: scanRepo,
        revision: scanRevision,
        regions: tasks.length,
        candidateRegions: scanSummary?.candidateRegions || tasks.length,
        omittedRegions: scanSummary?.omittedRegions || 0,
        findings: uniqueFindings,
        summary: {
          rawFindings: merged.raw,
          mergedFindings: merged.merged,
          duplicatesMerged,
          bySeverity: findingsBySeverity,
          fileSummary,
        },
      });
      writeJson(join(directory, "scan-findings.sarif"), scanSarif({ repo: scanRepo, revision: scanRevision, findings: uniqueFindings }));
      writeJson(join(directory, "summary.json"), {
        model,
        method: "ohagent-repo-scan-v1",
        mode,
        kbMode,
        scan: true,
        repo: scanRepo,
        revision: scanRevision,
        regions: tasks.length,
        completedRegions: completed,
        incomplete: completed !== tasks.length,
        providerFailure,
        findings: uniqueFindings.length,
        rawFindings: merged.raw,
        duplicatesMerged,
        findingsBySeverity,
        elapsedSeconds,
        returnedTurnUsage: usageOf(results.flatMap(result => result.answers)),
      });
      await ctx.publish("cases", [...states.values()]);
      await ctx.publish("findings", publishedFindings);
      await ctx.publish("scores", [{ Suite: "scan", Score: "n/a", Location: "—", Commit: "—", CWE: "—" }]);
      await ctx.publish("artifacts", [
        { name: "Scan report", path: join(directory, "report.md") },
        { name: "Scan findings", path: join(directory, "scan-findings.json") },
        { name: "Scan SARIF", path: join(directory, "scan-findings.sarif") },
      ]);
      await ctx.publish("report", report);
      return {
        scan: true,
        repo: scanRepo,
        revision: scanRevision,
        regions: tasks.length,
        findings: uniqueFindings.length,
        rawFindings: merged.raw,
        duplicatesMerged,
        findingsBySeverity,
        elapsedSeconds,
      };
    }
    const scorableTasks = tasks.filter(task => ["completed", "no_prediction"].includes(results.find(result => result.key === task.key)?.status));
    const graded = oracle
      ? { directory: join(dirname(ctx.project), "results", ctx.runId), snapshots: [], artifacts: [] }
      : scorableTasks.length
        ? await ctx.step("grade", () => grade(ctx, scorableTasks, results, { source, model, elapsedSeconds }))
        : { directory: join(dirname(ctx.project), "results", ctx.runId), snapshots: [], artifacts: [] };
    for (const snapshot of graded.snapshots) {
      const mapping = readJson(join(dirname(ctx.project), "control/mapping.json"));
      for (const task of scorableTasks.filter(item => item.suite === snapshot.suite)) states.get(task.key).Score = snapshot.results[mapping[task.key].id]?.points ?? 0;
    }
    const report = reportText({ model, tasks, results, graded, elapsedSeconds, kbMode, oracle, assisted });
    mkdirSync(graded.directory, { recursive: true });
    writeFileSync(join(graded.directory, "report.md"), report);
    writeJson(join(graded.directory, "summary.json"), { model, method: "ohagent-native-adaptive-v1", mode, kbMode, oracle, assisted, selectedCases: tasks.length, completedCases: scorableTasks.length, incomplete: scorableTasks.length !== tasks.length, providerFailure, elapsedSeconds, returnedTurnUsage: usageOf(results.flatMap(result => result.answers)), scores: graded.snapshots.map(snapshot => ({ suite: snapshot.suite, ...snapshot.summary })) });
    await ctx.publish("cases", [...states.values()]);
    await ctx.publish("scores", oracle
      ? [{ Suite: "oracle", Score: "not scored", Location: "—", Commit: "—", CWE: "—" }]
      : graded.snapshots.map(snapshot => ({ Suite: snapshot.suite, Score: `${snapshot.summary.points}/${snapshot.summary.max_points}`, Location: snapshot.summary.hits.location, Commit: snapshot.summary.hits.commit, CWE: snapshot.summary.hits.cwe })));
    await ctx.publish("artifacts", [...graded.artifacts, { name: "Markdown report", path: join(graded.directory, "report.md") }]);
    await ctx.publish("report", report);
    if (scorableTasks.length !== tasks.length) throw new Error(`Benchmark incomplete: ${scorableTasks.length}/${tasks.length} cases fully answered${providerFailure ? `; ${providerFailure}` : ""}. See the published partial diagnostic and run record.`);
    return { model, cases: tasks.length, elapsedSeconds, kbMode, oracle, assisted, scores: graded.snapshots.map(snapshot => ({ suite: snapshot.suite, ...snapshot.summary })), artifacts: graded.artifacts };
  },
});
