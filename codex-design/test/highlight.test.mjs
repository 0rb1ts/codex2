import assert from "node:assert/strict";
import test from "node:test";
import { highlight, languageLabel } from "../public/highlight.js";
import { languageFor } from "../public/source-editor.js";

test("language detection covers source and config files", () => {
  assert.equal(languageFor("config.yaml"), "yaml");
  assert.equal(languageFor("config.yml"), "yaml");
  assert.equal(languageFor("Cargo.toml"), "toml");
  assert.equal(languageFor("main.ts"), "typescript");
  assert.equal(languageFor("main.mts"), "typescript");
  assert.equal(languageFor("script.sh"), "bash");
  assert.equal(languageFor("Dockerfile"), "dockerfile");
  assert.equal(languageFor("Makefile"), "makefile");
  assert.equal(languageFor(".env"), "dotenv");
  assert.equal(languageFor("styles.scss"), "css");
  assert.equal(languageFor("page.html"), "html");
  assert.equal(languageFor("schema.graphql"), "graphql");
  assert.equal(languageFor("data.csv"), "csv");
  assert.equal(languageFor("README.unknown"), "text");
  assert.equal(languageLabel("yaml"), "YAML");
  assert.equal(languageLabel("dockerfile"), "Dockerfile");
});

test("YAML highlights keys, comments, strings, numbers and booleans", () => {
  const html = highlight("name: \"demo\"\ncount: 3\nenabled: true\n# note\n- item\n", "yaml");
  assert.match(html, /tok-key">name</);
  assert.match(html, /tok-string">&quot;demo&quot;</);
  assert.match(html, /tok-number">3</);
  assert.match(html, /tok-constant">true</);
  assert.match(html, /tok-comment"># note</);
  assert.match(html, /tok-punctuation">- </);
});

test("TypeScript highlights the whole file instead of stopping at the first token", () => {
  const html = highlight('import { defineWorkflow } from "./sdk.mjs";\nexport default defineWorkflow({ async run(ctx) { const value: number = 1; return value; } });\n', "typescript");
  assert.match(html, /tok-keyword">export</);
  assert.match(html, /tok-keyword">const</);
  assert.match(html, /tok-keyword">return</);
  assert.match(html, /tok-keyword">number</);
  assert.match(html, /tok-string">&quot;.\/sdk.mjs&quot;/);
  assert.match(html, /tok-number">1</);
  assert.ok((html.match(/tok-keyword/g) || []).length >= 6);
});

test("TOML highlights tables, keys and values", () => {
  const html = highlight("[package]\nname = \"demo\"\nversion = 1\n", "toml");
  assert.match(html, /tok-key">\[package\]</);
  assert.match(html, /tok-key">name</);
  assert.match(html, /tok-string">&quot;demo&quot;</);
  assert.match(html, /tok-number">1</);
});

test("HTML highlights tags, attributes and strings", () => {
  const html = highlight('<div class="card">Hi</div>', "html");
  assert.match(html, /tok-tag">div</);
  assert.match(html, /tok-attribute">class</);
  assert.match(html, /tok-string">&quot;card&quot;</);
});

test("CSS and JSON highlight structural keys", () => {
  assert.match(highlight("body { color: #fff; margin: 8px; }", "css"), /tok-key">color</);
  assert.match(highlight('{"name": "demo", "count": 2}', "json"), /tok-key">&quot;name&quot;</);
  assert.match(highlight('{"name": "demo", "count": 2}', "json"), /tok-number">2</);
});

test("Shell highlights variables and commands", () => {
  const html = highlight('#!/bin/sh\nif [ -n $HOME ]; then echo ${USER}; fi\n', "bash");
  assert.match(html, /tok-comment">#!\/bin\/sh</);
  assert.match(html, /tok-keyword">if</);
  assert.match(html, /tok-variable">\$HOME</);
  assert.match(html, /tok-variable">\$\{USER\}</);
});

test("INI and Dockerfile highlight keys and instructions", () => {
  assert.match(highlight("[app]\nname = demo\n", "ini"), /tok-key">\[app\]</);
  assert.match(highlight("[app]\nname = demo\n", "ini"), /tok-key">name</);
  assert.match(highlight("FROM node:24\nRUN echo hi\n", "dockerfile"), /tok-keyword">FROM</);
  assert.match(highlight("FROM node:24\nRUN echo hi\n", "dockerfile"), /tok-keyword">RUN</);
});
