import { build } from "esbuild";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

const result = await build({
  entryPoints: ["vendor.js"],
  bundle: true,
  format: "iife",
  globalName: "CodexMarkdown",
  minify: true,
  legalComments: "eof",
  outfile: "../static/vendor.js",
  write: false,
});

for (const output of result.outputFiles) {
  await writeFile(output.path, output.text.replace(/[ \t]+$/gm, ""));
}

const mathCSS = await readFile("node_modules/katex/dist/katex.min.css", "utf8");
await build({
  stdin: {
    contents: mathCSS.replace(/,url\([^)]*\.(?:woff|ttf)\) format\("[^"]+"\)/g, ""),
    loader: "css",
    resolveDir: resolve("node_modules/katex/dist"),
  },
  bundle: true,
  minify: true,
  loader: { ".woff2": "dataurl" },
  outfile: "../static/math.css",
});
