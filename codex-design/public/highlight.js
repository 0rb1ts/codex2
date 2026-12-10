const escapeHtml = value => String(value).replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
const wrap = (kind, value) => `<span class="tok-${kind}">${escapeHtml(value)}</span>`;

const keywords = {
  javascript: new Set("as async await break case catch class const continue debugger default delete do else export extends finally for from function get if import in instanceof let new of return set static super switch this throw try typeof undefined var void while with yield true false null".split(" ")),
  typescript: new Set("abstract accessor any as async await bigint boolean break case catch class const continue debugger declare default delete do else enum export extends finally for from function get global if implements import in infer instanceof interface keyof let module namespace never new number object of override private protected public readonly require return satisfies set static string super switch symbol this throw try type typeof undefined unknown using var void while with yield true false null".split(" ")),
  python: new Set("and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield match case".split(" ")),
  rust: new Set("as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while".split(" ")),
  go: new Set("break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var true false nil".split(" ")),
  c: new Set("auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while true false NULL".split(" ")),
  cpp: new Set("alignas alignof and and_eq asm auto bitand bitor bool break case catch char char16_t char32_t class compl const constexpr const_cast continue decltype default delete do double dynamic_cast else enum explicit export extern false float for friend goto if inline int long mutable namespace new noexcept not nullptr operator or private protected public register reinterpret_cast return short signed sizeof static static_cast struct switch template this throw true try typedef typeid typename union unsigned using virtual void volatile wchar_t while".split(" ")),
  java: new Set("abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while true false null".split(" ")),
  kotlin: new Set("as break class continue do else false for fun if in interface is null object package return super this throw true try typealias typeof val var when while by catch constructor delegate dynamic field file finally get import init param property receiver set setparam where actual abstract annotation companion const crossinline data enum expect external final infix inline inner internal lateinit noinline open operator out override private protected public reified sealed suspend tailrec vararg".split(" ")),
  swift: new Set("associatedtype class deinit enum extension fileprivate func import init inout internal let open operator private protocol public rethrows static struct subscript typealias var break case continue default defer do else fallthrough for guard if in repeat return switch where while as Any catch false is nil super self Self throw throws true try".split(" ")),
  ruby: new Set("BEGIN END alias and begin break case class def defined do else elsif end ensure false for if in module next nil not or redo rescue retry return self super then true undef unless until when while yield".split(" ")),
  php: new Set("abstract and array as break callable case catch class clone const continue declare default do echo else elseif empty enddeclare endfor endforeach endif endswitch endwhile eval exit extends final finally fn for foreach function global goto if implements include include_once instanceof insteadof interface isset list match namespace new or print private protected public readonly require require_once return static switch throw trait try unset use var while xor yield true false null".split(" ")),
  lua: new Set("and break do else elseif end false for function goto if in local nil not or repeat return then true until while".split(" ")),
  sql: new Set("select from where join left right inner outer on as and or not null insert into values update set delete create table alter drop index group by order having limit offset union all distinct case when then else end".split(" ")),
  bash: new Set("if then else elif fi for while do done case esac function in select until time coproc true false".split(" ")),
  graphql: new Set("query mutation subscription fragment on type interface union enum input scalar schema extend directive implements true false null".split(" ")),
};

const hashComment = new Set(["python", "bash", "ruby", "php", "graphql"]);
const slashComment = new Set(["javascript", "typescript", "rust", "go", "c", "cpp", "java", "sql", "css", "kotlin", "swift", "php"]);

function tokenPattern(language) {
  const comment = language === "sql" ? "(--[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/)" : language === "lua" ? "(--[^\\n]*)" : slashComment.has(language) ? "(\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/)" : hashComment.has(language) ? "(#[^\\n]*)" : null;
  const string = language === "python"
    ? "([rRbBuUfF]{0,2}(?:'''[\\s\\S]*?'''|\"\"\"[\\s\\S]*?\"\"\"|\"(?:\\\\.|[^\"\\\\])*\"|'(?:\\\\.|[^'\\\\])*'))"
    : "(`(?:\\\\.|[^`\\\\])*`|\"(?:\\\\.|[^\"\\\\])*\"|'(?:\\\\.|[^'\\\\])*')";
  const parts = [];
  if (comment) parts.push(comment);
  parts.push(string);
  parts.push("(\\b(?:0[xX][0-9a-fA-F]+|0[bB][01]+|\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)\\b)");
  parts.push("([A-Za-z_$][\\w$]*)");
  parts.push("([{}()[\\].,;:+\\-*/%=&|!<>?~^@]+)");
  return new RegExp(parts.join("|"), "g");
}

const patterns = new Map();

export function highlight(code, language = "text") {
  const text = String(code ?? "");
  if (language === "text" || language === "csv") return escapeHtml(text);
  if (language === "markdown") return markdown(text);
  if (language === "yaml") return yaml(text);
  if (language === "toml") return toml(text);
  if (language === "ini" || language === "dotenv") return ini(text, language);
  if (language === "html" || language === "xml") return markup(text);
  if (language === "css") return css(text);
  if (language === "bash") return shell(text);
  if (language === "json") return json(text);
  if (language === "dockerfile") return dockerfile(text);
  if (language === "makefile") return makefile(text);
  const pattern = patterns.get(language) || (patterns.set(language, tokenPattern(language)), patterns.get(language));
  const words = keywords[language] || keywords.javascript;
  let result = "";
  let last = 0;
  pattern.lastIndex = 0;
  for (let match; (match = pattern.exec(text));) {
    if (match.index > last) result += escapeHtml(text.slice(last, match.index));
    const value = match[0];
    const [comment, string, number, identifier, punctuation] = match.slice(1);
    if (comment) result += wrap("comment", value);
    else if (string) result += wrap("string", value);
    else if (number) result += wrap("number", value);
    else if (identifier) {
      if (words.has(value)) result += wrap("keyword", value);
      else if (value === "true" || value === "false" || value === "null" || value === "None" || value === "True" || value === "False" || value === "nil") result += wrap("constant", value);
      else result += escapeHtml(value);
    } else if (punctuation) result += wrap("punctuation", value);
    else result += escapeHtml(value);
    last = match.index + value.length;
    if (value.length === 0) pattern.lastIndex++;
  }
  if (last < text.length) result += escapeHtml(text.slice(last));
  return result;
}

function splitComment(line, markers = ["#"]) {
  let quote = null;
  for (let index = 0; index < line.length; index++) {
    const character = line[index];
    if (quote) {
      if (character === quote && line[index - 1] !== "\\") quote = null;
      continue;
    }
    if (character === '"' || character === "'") { quote = character; continue; }
    if (markers.includes(character) && (index === 0 || /\s/.test(line[index - 1]))) return [line.slice(0, index), line.slice(index)];
  }
  return [line, ""];
}

function simpleScalars(text) {
  let result = "";
  let last = 0;
  const pattern = /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(\$\{[^}]+\}|\$\([^)]+\)|\$[A-Za-z_][\w]*)|((?<![\w.])-?(?:0[xX][0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?![\w.]))|([{}\[\],:=])/g;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) result += escapeHtml(text.slice(last, match.index));
    const [value, string, variable, number, punctuation] = match;
    if (string) result += wrap("string", value);
    else if (variable) result += wrap("variable", value);
    else if (number) result += wrap("number", value);
    else if (punctuation) result += wrap("punctuation", value);
    last = match.index + value.length;
  }
  result += escapeHtml(text.slice(last));
  return result;
}

function yamlScalars(text) {
  let result = "";
  let last = 0;
  const pattern = /("(?:\\.|[^"\\])*"|'(?:''|[^'])*')|(\b(?:true|false|null|yes|no|on|off)\b)|((?<![\w.])-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?![\w.]))|([&*!][A-Za-z0-9_!:-]+)|([{}\[\],:])/gi;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) result += escapeHtml(text.slice(last, match.index));
    const [value, string, constant, number, annotation, punctuation] = match;
    if (string) result += wrap("string", value);
    else if (constant) result += wrap("constant", value);
    else if (number) result += wrap("number", value);
    else if (annotation) result += wrap("annotation", value);
    else if (punctuation) result += wrap("punctuation", value);
    last = match.index + value.length;
  }
  result += escapeHtml(text.slice(last));
  return result;
}

function yaml(text) {
  return text.split("\n").map(line => {
    const [code, comment] = splitComment(line);
    if (!code.trim() && comment) return wrap("comment", comment);
    if (/^\s*(---|\.\.\.)\s*$/.test(code)) return escapeHtml(code.slice(0, code.indexOf(code.trim()))) + wrap("punctuation", code.trim()) + (comment ? wrap("comment", comment) : "");
    const parts = code.match(/^(\s*)(-\s+)?(.*)$/);
    let out = escapeHtml(parts[1]);
    if (parts[2]) out += wrap("punctuation", parts[2]);
    let rest = parts[3];
    const key = rest.match(/^((?:"[^"]*"|'[^']*'|[^:#\s][^:#]*?))\s*:(?=\s|$)/);
    if (key) {
      out += wrap("key", key[1]) + wrap("punctuation", ":");
      rest = rest.slice(key[0].length);
    }
    out += yamlScalars(rest);
    if (comment) out += wrap("comment", comment);
    return out;
  }).join("\n");
}

function tomlScalars(text) {
  let result = "";
  let last = 0;
  const pattern = /("(?:\\.|[^"\\])*"|'[^']*')|(\b(?:true|false)\b)|((?<![\w.])-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?![\w.]))|(\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?\b)|([{}\[\],=.])/g;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) result += escapeHtml(text.slice(last, match.index));
    const [value, string, constant, number, date, punctuation] = match;
    if (string) result += wrap("string", value);
    else if (constant) result += wrap("constant", value);
    else if (number) result += wrap("number", value);
    else if (date) result += wrap("annotation", value);
    else if (punctuation) result += wrap("punctuation", value);
    last = match.index + value.length;
  }
  result += escapeHtml(text.slice(last));
  return result;
}

function toml(text) {
  return text.split("\n").map(line => {
    const [code, comment] = splitComment(line);
    const header = code.match(/^(\s*)(\[\[?[^\]]+\]\]?)(\s*)$/);
    if (header) return escapeHtml(header[1]) + wrap("key", header[2]) + escapeHtml(header[3]) + (comment ? wrap("comment", comment) : "");
    const pair = code.match(/^(\s*)([A-Za-z0-9_.-]+|"[^"]+")\s*(=)/);
    if (pair) return escapeHtml(pair[1]) + wrap("key", pair[2]) + wrap("punctuation", pair[3]) + tomlScalars(code.slice(pair[0].length)) + (comment ? wrap("comment", comment) : "");
    return tomlScalars(code) + (comment ? wrap("comment", comment) : "");
  }).join("\n");
}

function ini(text, language = "ini") {
  return text.split("\n").map(line => {
    const [code, comment] = splitComment(line, language === "dotenv" ? ["#"] : ["#", ";"]);
    const section = code.match(/^(\s*)(\[[^\]]+\])(\s*)$/);
    if (section) return escapeHtml(section[1]) + wrap("key", section[2]) + escapeHtml(section[3]) + (comment ? wrap("comment", comment) : "");
    const pair = code.match(/^(\s*)(export\s+)?([A-Za-z_][\w.-]*)(\s*[=:]\s*)(.*)$/);
    if (pair) return escapeHtml(pair[1]) + (pair[2] ? wrap("keyword", pair[2].trim()) + " " : "") + wrap("key", pair[3]) + wrap("punctuation", pair[4].trim()) + simpleScalars(pair[5]) + (comment ? wrap("comment", comment) : "");
    return simpleScalars(code) + (comment ? wrap("comment", comment) : "");
  }).join("\n");
}

function attributeMarkup(text) {
  let result = "";
  let last = 0;
  const pattern = /([A-Za-z_:][\w:.-]*)(\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+)?/g;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) result += escapeHtml(text.slice(last, match.index));
    const [value, name, equals, attribute] = match;
    const leading = equals.match(/^\s*/)[0];
    const trailing = equals.match(/\s*$/)[0];
    result += wrap("attribute", name) + escapeHtml(leading) + wrap("punctuation", "=") + escapeHtml(trailing);
    if (attribute) result += wrap("string", attribute);
    last = match.index + value.length;
  }
  result += escapeHtml(text.slice(last));
  return result;
}

function markup(text) {
  let result = "";
  let last = 0;
  const pattern = /(<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<!DOCTYPE[^>]*>)|(<\/?)([A-Za-z][\w:.-]*)((?:\s+[A-Za-z_:][\w:.-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?>)/g;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) result += escapeHtml(text.slice(last, match.index));
    const [value, comment, open, tag, attributes, close] = match;
    if (comment) result += wrap("comment", value);
    else result += wrap("punctuation", open) + wrap("tag", tag) + attributeMarkup(attributes || "") + wrap("punctuation", close);
    last = match.index + value.length;
  }
  result += escapeHtml(text.slice(last));
  return result;
}

function css(text) {
  let result = "";
  let last = 0;
  const pattern = /(\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(@[A-Za-z-]+)|(#[0-9a-fA-F]{3,8}\b)|((?<![\w.-])-?\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw|vmin|vmax|s|ms|deg|fr)?(?![\w.-]))|([A-Za-z-]+)(?=\s*:)/g;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) result += escapeHtml(text.slice(last, match.index));
    const [value, comment, string, atRule, color, number, property] = match;
    if (comment) result += wrap("comment", value);
    else if (string) result += wrap("string", value);
    else if (atRule) result += wrap("keyword", value);
    else if (color) result += wrap("constant", value);
    else if (number) result += wrap("number", value);
    else if (property) result += wrap("key", value);
    last = match.index + value.length;
  }
  result += escapeHtml(text.slice(last));
  return result;
}

function shell(text) {
  let result = "";
  let last = 0;
  const pattern = /(#[^\n]*)|("(?:\\.|[^"\\])*"|'[^']*')|(\$\{[^}]+\}|\$\([^)]+\)|\$[A-Za-z_][\w]*)|(\b(?:if|then|else|elif|fi|for|while|do|done|case|esac|function|in|select|until|time|coproc|true|false)\b)|(\b\d+\b)/g;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) result += escapeHtml(text.slice(last, match.index));
    const [value, comment, string, variable, keyword, number] = match;
    if (comment) result += wrap("comment", value);
    else if (string) result += wrap("string", value);
    else if (variable) result += wrap("variable", value);
    else if (keyword) result += wrap("keyword", value);
    else if (number) result += wrap("number", value);
    last = match.index + value.length;
  }
  result += escapeHtml(text.slice(last));
  return result;
}

function json(text) {
  let result = "";
  let last = 0;
  const pattern = /("(?:\\.|[^"\\])*")(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b/g;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) result += escapeHtml(text.slice(last, match.index));
    const [value, string, colon, number, constant] = match;
    if (string) {
      result += wrap(colon ? "key" : "string", string);
      if (colon) result += escapeHtml(colon.match(/^\s*/)[0]) + wrap("punctuation", ":");
    } else if (number) result += wrap("number", number);
    else if (constant) result += wrap("constant", constant);
    last = match.index + value.length;
  }
  result += escapeHtml(text.slice(last));
  return result;
}

function dockerfile(text) {
  return text.split("\n").map(line => {
    if (/^\s*#/.test(line)) return wrap("comment", line);
    const match = line.match(/^(\s*)([A-Za-z]+)(\s+)(.*)$/);
    if (match) return escapeHtml(match[1]) + wrap("keyword", match[2].toUpperCase()) + escapeHtml(match[3]) + simpleScalars(match[4]);
    return simpleScalars(line);
  }).join("\n");
}

function makefile(text) {
  return text.split("\n").map(line => {
    if (/^\s*#/.test(line)) return wrap("comment", line);
    const target = line.match(/^([A-Za-z0-9_.%/-]+)(:)(.*)$/);
    if (target) return wrap("key", target[1]) + wrap("punctuation", target[2]) + simpleScalars(target[3]);
    return simpleScalars(line);
  }).join("\n");
}

function markdown(text) {
  let result = escapeHtml(text);
  result = result.replace(/^(#{1,6})\s+(.+)$/gm, (_, marks, title) => `<span class="tok-heading">${marks} ${title}</span>`);
  result = result.replace(/(`[^`\n]+`)/g, '<span class="tok-inline-code">$1</span>');
  result = result.replace(/(\*\*[^*\n]+\*\*|__[^_\n]+__)/g, '<span class="tok-strong">$1</span>');
  result = result.replace(/(\[[^\]\n]+\]\([^)\n]+\))/g, '<span class="tok-link">$1</span>');
  return result;
}

export function languageLabel(language) {
  return ({ javascript: "JavaScript", typescript: "TypeScript", python: "Python", rust: "Rust", go: "Go", c: "C", cpp: "C++", java: "Java", kotlin: "Kotlin", swift: "Swift", ruby: "Ruby", php: "PHP", lua: "Lua", json: "JSON", markdown: "Markdown", bash: "Shell", yaml: "YAML", toml: "TOML", ini: "INI", dotenv: "Dotenv", html: "HTML", css: "CSS", sql: "SQL", xml: "XML", graphql: "GraphQL", dockerfile: "Dockerfile", makefile: "Makefile", csv: "CSV", text: "Text" })[language] || "Text";
}
