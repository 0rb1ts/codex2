import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

const candidates = ["code", "codium", "cursor", "code-insiders"];

export function openInEditor(path) {
  if (typeof path !== "string" || !existsSync(path)) throw new Error("The editor target does not exist");
  const configured = process.env.CODEX_DESIGN_EDITOR;
  const commands = configured ? [configured] : candidates;
  for (const command of commands) {
    const available = spawnSync("which", [command], { encoding: "utf8" });
    if (available.status !== 0) continue;
    const child = spawn(command, [path], { detached: true, stdio: "ignore" });
    child.unref();
    return { command, path };
  }
  throw new Error(`No editor command found (${commands.join(", ")}). Set CODEX_DESIGN_EDITOR to the command that opens a directory.`);
}
