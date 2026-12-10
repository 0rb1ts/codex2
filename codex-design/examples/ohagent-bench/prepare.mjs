import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const [sourceArgument, workspaceArgument, ...suitesArgument] = process.argv.slice(2);
if (!sourceArgument || !workspaceArgument) throw new Error("Usage: node prepare.mjs OHAGENT WORKSPACE [standard holdout]");
const source = resolve(sourceArgument);
const workspace = resolve(workspaceArgument);
const control = join(dirname(workspace), "control");
mkdirSync(control, { recursive: true });
mkdirSync(join(workspace, "repos"), { recursive: true });
const suites = suitesArgument.length ? suitesArgument : ["standard"];
const repositories = new Map();
const tasks = [];
const mapping = {};
for (const suite of suites) {
  if (!["standard", "holdout"].includes(suite)) throw new Error("Unknown suite");
  const casesFile = join(source, "bench", suite === "standard" ? "cases.json" : "cases-holdout.json");
  const data = JSON.parse(readFileSync(casesFile, "utf8"));
  for (const item of data.cases) {
    const revision = item.rev || data.rev;
    const identity = `${item.repo}@${revision}`;
    if (!repositories.has(identity)) repositories.set(identity, { key: `r${String(repositories.size + 1).padStart(2, "0")}`, repo: item.repo, revision, fixes: [] });
    const repository = repositories.get(identity);
    repository.fixes.push(item.fix);
    const key = `c${String(tasks.length + 1).padStart(3, "0")}`;
    tasks.push({ key, suite, directory: `repos/${repository.key}`, path: item.path, revision });
    mapping[key] = { suite, id: item.id, casesFile };
  }
}
writeFileSync(join(control, "mapping.json"), JSON.stringify(mapping, null, 2));

async function git(directory, args, log) {
  return new Promise((resolveCommand, reject) => {
    const processHandle = spawn("git", ["-c", "http.version=HTTP/1.1", "-C", directory, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let errors = "";
    processHandle.stdout.on("data", chunk => { output += chunk; });
    processHandle.stderr.on("data", chunk => { errors = (errors + chunk).slice(-8000); log?.write(chunk); });
    processHandle.on("error", reject);
    processHandle.on("close", code => code === 0 ? resolveCommand(output.trim()) : reject(new Error(`git ${args[0]} failed: ${errors.slice(-2000)}`)));
  });
}

const queue = [...repositories.values()];
async function worker() {
  while (queue.length) {
    const repository = queue.shift();
    const target = join(workspace, "repos", repository.key);
    const log = createWriteStream(join(control, `${repository.key}-clone.log`), { flags: "a" });
    try {
      console.log(`Preparing ${repository.key}: ${repository.repo} ${repository.revision}`);
      if (!existsSync(join(target, ".git"))) {
        await git(workspace, ["clone", "--single-branch", "--no-tags", "--branch", repository.revision, `https://gitcode.com/openharmony/${repository.repo}.git`, target], log);
      }
      if (await git(target, ["rev-parse", "--is-shallow-repository"], log) === "true") await git(target, ["fetch", "--unshallow", "--no-tags", "origin", repository.revision], log);
      if (await git(target, ["rev-parse", "--is-shallow-repository"], log) !== "false") throw new Error(`Benchmark repository ${repository.key} must contain complete ancestor history`);
      if (await git(target, ["remote"], log)) await git(target, ["remote", "remove", "origin"], log);
      const refs = (await git(target, ["for-each-ref", "--format=%(objectname)"], log)).split("\n").filter(Boolean);
      const head = await git(target, ["rev-parse", "HEAD"], log);
      for (const reference of refs) await git(target, ["merge-base", "--is-ancestor", `${reference}^{commit}`, head], log);
      for (const fix of repository.fixes) {
        let visible = true;
        try { await git(target, ["cat-file", "-e", fix], log); } catch { visible = false; }
        if (visible) throw new Error(`A future repair is visible in ${repository.key}; isolation failed`);
      }
      await git(target, ["config", "protocol.allow", "never"], log);
      for (const task of tasks.filter(item => item.directory === `repos/${repository.key}`)) {
        if (!existsSync(join(target, task.path))) throw new Error(`Target file is missing in ${repository.key}: ${task.path}`);
        task.head = head;
      }
      console.log(`Ready ${repository.key}: complete ancestor history, no remotes, future repairs unavailable`);
    } finally { log.end(); }
  }
}
await Promise.all([worker(), worker()]);
writeFileSync(join(workspace, "tasks.json"), JSON.stringify({ format: 1, tasks }, null, 2));
writeFileSync(join(control, "preparation.json"), JSON.stringify({ preparedAt: new Date().toISOString(), tasks: tasks.length, suites, repositories: repositories.size, source, workspace, answerFieldsExposed: false }, null, 2));
console.log(JSON.stringify({ ready: true, tasks: tasks.length, repositories: repositories.size, workspace }));
