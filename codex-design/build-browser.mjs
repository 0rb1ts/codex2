import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
let builder;
try { builder = require("esbuild"); }
catch { builder = require("../codex-rs/web-ui/frontend/node_modules/esbuild"); }
await builder.build({ entryPoints: [join(root, "browser-markdown.mjs")], nodePaths: [join(root, "node_modules"), join(root, "../codex-rs/web-ui/frontend/node_modules")], bundle: true, format: "esm", target: "es2022", minify: true, legalComments: "eof", outfile: join(root, "public", "markdown.js") });
