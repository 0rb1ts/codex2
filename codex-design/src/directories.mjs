import { readdir, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";

export async function listDirectories(path, prefix = "") {
  if (typeof path !== "string" || !isAbsolute(path) || path.length > 4096 || prefix.length > 255 || /[/\\]/.test(prefix)) throw new Error("Expected an absolute directory path and a single path prefix");
  const entries = await readdir(path, { withFileTypes: true });
  const matches = await Promise.all(entries.filter(entry => entry.name.startsWith(prefix)).map(async entry => {
    if (entry.isDirectory()) return entry.name;
    if (entry.isSymbolicLink()) {
      try { if ((await stat(`${path.replace(/\/$/, "")}/${entry.name}`)).isDirectory()) return entry.name; }
      catch {}
    }
    return null;
  }));
  return { path, directories: matches.filter(name => name !== null).sort((first, second) => first.localeCompare(second, undefined, { numeric: true })) };
}
