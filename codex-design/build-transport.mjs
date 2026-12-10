import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
let builder;
try { builder = require("esbuild"); }
catch { builder = require("../codex-rs/web-ui/frontend/node_modules/esbuild"); }
const source = process.env.CODEX_DESIGN_WS_SOURCE || require.resolve("ws");
mkdirSync(join(root, "vendor"), { recursive: true });
await builder.build({ entryPoints: [source], bundle: true, platform: "node", format: "cjs", target: "node24", minify: true, legalComments: "eof", define: { "process.env.WS_NO_BUFFER_UTIL": '"1"', "process.env.WS_NO_UTF_8_VALIDATE": '"1"' }, outfile: join(root, "vendor", "websocket.cjs") });
writeFileSync(join(root, "vendor", "WS-LICENSE.txt"), readFileSync(join(dirname(source), "LICENSE")));
