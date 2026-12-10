import { marked } from "marked";
import DOMPurify from "dompurify";

export function renderMarkdown(root, text) {
  if (root.markdownText === text) return;
  root.markdownText = text;
  root.classList.add("rendered-markdown");
  root.innerHTML = DOMPurify.sanitize(marked.parse(text, { breaks: false, gfm: true }), { FORBID_TAGS: ["style", "form", "input", "iframe"], FORBID_ATTR: ["style"] });
  for (const link of root.querySelectorAll("a")) { link.target = "_blank"; link.rel = "noopener noreferrer"; }
  for (const pre of root.querySelectorAll("pre")) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "code-copy";
    button.textContent = "Copy";
    button.setAttribute("aria-label", "Copy code");
    button.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(pre.querySelector("code")?.textContent || ""); button.textContent = "Copied"; }
      catch { button.textContent = "Copy failed"; }
    });
    pre.append(button);
  }
}
