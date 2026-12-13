import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const customGuard = `<meta http-equiv="Content-Security-Policy" content="default-src * data: blob: 'unsafe-inline' 'unsafe-eval'; connect-src * data: blob:; img-src * data: blob:; media-src * data: blob:; font-src * data:; frame-src * data: blob:; form-action *; worker-src * data: blob:;">`;

function localPath(base, href) {
  if (!href || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(href)) return null;
  const parts = [];
  for (const part of `${base}${href}`.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(part);
  }
  return parts.join("/");
}

export function buildCustomDocument(files, ui) {
  const entry = ui?.custom?.entry;
  if (ui?.mode !== "custom" || !entry) throw new Error("Custom UI mode needs ui.custom.entry");
  if (typeof files?.[entry] !== "string") throw new Error(`Custom UI entry is missing: ${entry}`);
  const base = entry.includes("/") ? `${entry.slice(0, entry.lastIndexOf("/") + 1)}` : "";
  const asset = href => {
    const path = localPath(base, href);
    return path && typeof files[path] === "string" ? files[path] : null;
  };
  let html = files[entry];
  html = html.replace(/<link\b[^>]*>/gi, tag => {
    if (!/\brel\s*=\s*["']stylesheet["']/i.test(tag)) return tag;
    const href = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1];
    const content = href ? asset(href) : null;
    return content === null ? tag : `<style>${content}</style>`;
  });
  html = html.replace(/<script\b([^>]*?)\bsrc\s*=\s*(["'])(.*?)\2([^>]*)>\s*<\/script>/gi, (tag, before, _quote, src, after) => {
    const content = asset(src);
    return content === null ? tag : `<script${before}${after}>${content}</script>`;
  });
  if (/<head\b[^>]*>/i.test(html)) return html.replace(/<head\b[^>]*>/i, tag => `${tag}${customGuard}`);
  return `${customGuard}${html}`;
}

export function readSourceFiles(directory) {
  const files = {};
  const walk = (relative = "") => {
    for (const entry of readdirSync(join(directory, relative), { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error("Custom UI source symlinks are not supported");
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (!entry.isFile() || !/\.(?:html|css|js|mjs|json|svg|txt|md)$/i.test(entry.name)) continue;
      const target = join(directory, path);
      if (lstatSync(target).size > 8 * 1024 * 1024) throw new Error(`Custom UI asset is too large: ${path}`);
      files[path] = readFileSync(target, "utf8");
    }
  };
  walk();
  return files;
}
