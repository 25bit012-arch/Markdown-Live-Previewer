const STORAGE_KEY = "md_live_previewer_doc_v1";
const THEME_KEY = "md_live_previewer_theme_v1";

const SAMPLE_MARKDOWN = `# Welcome to Markdown Live Previewer

Type on the left and watch your formatted **HTML** update in real time on the right. Everything runs locally in your browser with *zero external dependencies*.

## Quick Syntax Highlights

You can combine **bold**, *italic*, ***bold italic***, ~~strikethrough~~, and \`inline code\` effortlessly. Visit [MDN Web Docs](https://developer.mozilla.org/) for web standards.

> Good writing is clear thinking made visible.
> Use blockquotes to highlight key ideas or callouts.

### Code Blocks

\`\`\`javascript
function greet(name) {
  return \`Hello, \${name}!\`;
}

console.log(greet("Markdown"));
\`\`\`

### Task List

- [x] Real-time Markdown to HTML rendering
- [x] Formatting toolbar & keyboard shortcuts (\`Ctrl+B\`, \`Ctrl+I\`, \`Ctrl+K\`)
- [x] Light / dark theme & resizable split pane
- [ ] Write your own notes here!

### Tables

| Feature | Shortcut | Supported |
| :--- | :---: | ---: |
| Bold | \`Ctrl + B\` | Yes |
| Italic | \`Ctrl + I\` | Yes |
| Link | \`Ctrl + K\` | Yes |

---

1. Click **Copy HTML** to grab the rendered markup.
2. Click **Export .md** to download your document.
`;

// DOM references
const editor = document.getElementById("editor");
const preview = document.getElementById("preview");
const workspace = document.getElementById("workspace");
const resizer = document.getElementById("resizer");
const syncScroll = document.getElementById("syncScroll");
const copyHtmlBtn = document.getElementById("copyHtmlBtn");
const downloadBtn = document.getElementById("downloadBtn");
const sampleBtn = document.getElementById("sampleBtn");
const themeBtn = document.getElementById("themeBtn");
const themeIcon = document.getElementById("themeIcon");
const statWords = document.getElementById("statWords");
const statChars = document.getElementById("statChars");
const statLines = document.getElementById("statLines");
const statRead = document.getElementById("statRead");
const saveStatus = document.getElementById("saveStatus");
const toast = document.getElementById("toast");

let lastRenderedHtml = "";
let toastTimer = null;
let isSyncingScroll = false;

// --- Safe Markdown Parser ---

function escapeHtml(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeUrl(rawUrl, allowDataImage = false) {
  const url = rawUrl.trim().replace(/&amp;/g, "&");
  if (!url) return "#";
  if (/^(\/|\.\/|\.\.\/|#)/.test(url)) return escapeHtml(url);
  if (allowDataImage && /^data:image\/(png|jpeg|jpg|gif|webp|svg\+xml);base64,/i.test(url)) {
    return escapeHtml(url);
  }
  try {
    const parsed = new URL(url, "https://example.com");
    const allowed = ["http:", "https:", "mailto:"];
    if (allowed.includes(parsed.protocol)) {
      return escapeHtml(url);
    }
  } catch {
    return "#";
  }
  return "#";
}

function slugify(text) {
  return text
    .toLowerCase()
    .replace(/<[^>]+>/g, "")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-");
}

function parseInline(text) {
  // Strip null characters so placeholder sentinels stay unambiguous
  let src = text.replace(/\0/g, "");
  const codeSpans = [];

  // 1. Extract inline code spans first so formatting inside code is untouched
  src = src.replace(/(`+)([\s\S]*?)\1/g, (_, _ticks, code) => {
    const idx = codeSpans.length;
    codeSpans.push(`<code>${escapeHtml(code.trim())}</code>`);
    return `\0CODE${idx}\0`;
  });

  // 2. Escape remaining HTML to prevent XSS
  src = escapeHtml(src);

  // 3. Images: ![alt](url)
  src = src.replace(/!\[([^\]]*)\]\(((?:[^\s()]+|\([^()\s]*\))+)(?:\s+&quot;((?:(?!&quot;).)*)&quot;)?\)/g, (_, alt, url, title) => {
    const safeSrc = sanitizeUrl(url, true);
    const titleAttr = title ? ` title="${title}"` : "";
    return `<img src="${safeSrc}" alt="${alt}"${titleAttr} loading="lazy" />`;
  });

  // 4. Links: [label](url)
  src = src.replace(/\[([^\]]+)\]\(((?:[^\s()]+|\([^()\s]*\))+)(?:\s+&quot;((?:(?!&quot;).)*)&quot;)?\)/g, (_, label, url, title) => {
    const safeHref = sanitizeUrl(url, false);
    const titleAttr = title ? ` title="${title}"` : "";
    return `<a href="${safeHref}"${titleAttr} target="_blank" rel="noopener noreferrer">${label}</a>`;
  });

  // 5. Bold + italic, bold, italic, strikethrough
  src = src
    .replace(/\*\*\*(.+?)\*\*\*/g, "<strong><em>$1</em></strong>")
    .replace(/___(.+?)___/g, "<strong><em>$1</em></strong>")
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^\w])__(.+?)__(?=[^\w]|$)/g, "$1<strong>$2</strong>")
    .replace(/\*([^*\n]+)\*/g, "<em>$1</em>")
    .replace(/(^|[^\w])_([^_\n]+)_(?=[^\w]|$)/g, "$1<em>$2</em>")
    .replace(/~~(.+?)~~/g, "<del>$1</del>");

  // 6. Restore inline code placeholders
  return src.replace(/\0CODE(\d+)\0/g, (_, idx) => codeSpans[Number(idx)] || "");
}

function splitTableRow(line) {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|")) row = row.slice(0, -1);
  return row.split("|").map((cell) => cell.trim());
}

function isTableSeparator(line) {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line) ||
    /^\s*\|\s*:?-{3,}:?\s*\|\s*$/.test(line);
}

function parseBlocks(markdown) {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Skip empty lines
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code blocks
    const fenceMatch = line.match(/^\s*(```|~~~)\s*([a-zA-Z0-9_+-]*)\s*$/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const lang = fenceMatch[2];
      const codeLines = [];
      i++;
      while (i < lines.length && !new RegExp(`^\\s*${marker}\\s*$`).test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const classAttr = lang ? ` class="language-${escapeHtml(lang)}"` : "";
      out.push(`<pre><code${classAttr}>${escapeHtml(codeLines.join("\n"))}</code></pre>`);
      continue;
    }

    // ATX Headings
    const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const content = parseInline(headingMatch[2]);
      const id = slugify(content);
      out.push(`<h${level} id="${id}">${content}</h${level}>`);
      i++;
      continue;
    }

    // Horizontal rule
    if (/^\s*(\*{3,}|-{3,}|_{3,})\s*$/.test(line)) {
      out.push("<hr />");
      i++;
      continue;
    }

    // Tables
    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(line);
      const alignments = splitTableRow(lines[i + 1]).map((cell) => {
        if (cell.startsWith(":") && cell.endsWith(":")) return "center";
        if (cell.endsWith(":")) return "right";
        return "left";
      });
      i += 2;

      const bodyRows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
        bodyRows.push(splitTableRow(lines[i]));
        i++;
      }

      const thead = headers
        .map((h, col) => `<th style="text-align:${alignments[col] || "left"}">${parseInline(h)}</th>`)
        .join("");
      const tbody = bodyRows
        .map((row) => {
          const cells = headers
            .map((_, col) => {
              const val = row[col] ?? "";
              return `<td style="text-align:${alignments[col] || "left"}">${parseInline(val)}</td>`;
            })
            .join("");
          return `<tr>${cells}</tr>`;
        })
        .join("");

      out.push(`<div class="table-wrap"><table><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table></div>`);
      continue;
    }

    // Blockquotes (supports nested markdown blocks)
    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      out.push(`<blockquote>${parseBlocks(quoteLines.join("\n"))}</blockquote>`);
      continue;
    }

    // Unordered & Task Lists
    if (/^\s*[-*+]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const text = lines[i].replace(/^\s*[-*+]\s+/, "");
        const taskMatch = text.match(/^\[([ xX])\]\s+(.*)$/);
        if (taskMatch) {
          const checked = taskMatch[1].toLowerCase() === "x";
          items.push(
            `<li class="task-item${checked ? " done" : ""}"><input type="checkbox"${checked ? " checked" : ""} disabled /><span>${parseInline(taskMatch[2])}</span></li>`
          );
        } else {
          items.push(`<li>${parseInline(text)}</li>`);
        }
        i++;
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // Ordered Lists
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        const text = lines[i].replace(/^\s*\d+[.)]\s+/, "");
        items.push(`<li>${parseInline(text)}</li>`);
        i++;
      }
      out.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // Paragraphs
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\s*(```|~~~)/.test(lines[i]) &&
      !/^(#{1,6})\s+/.test(lines[i]) &&
      !/^\s*(\*{3,}|-{3,}|_{3,})\s*$/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]) &&
      !(lines[i].includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    out.push(`<p>${paraLines.map((l) => parseInline(l)).join("<br />")}</p>`);
  }

  return out.join("\n");
}

// --- Rendering & Stats ---

function render() {
  const md = editor.value;
  lastRenderedHtml = parseBlocks(md);
  preview.innerHTML = lastRenderedHtml;
  updateStats(md);
  saveDraft(md);
}

function updateStats(md) {
  const trimmed = md.trim();
  const words = trimmed ? trimmed.split(/\s+/).length : 0;
  const chars = md.length;
  const lines = md ? md.split(/\r\n?|\n/).length : 0;
  const minutes = words === 0 ? 0 : Math.max(1, Math.ceil(words / 200));

  statWords.textContent = `${words} ${words === 1 ? "word" : "words"}`;
  statChars.textContent = `${chars} ${chars === 1 ? "char" : "chars"}`;
  statLines.textContent = `${lines} ${lines === 1 ? "line" : "lines"}`;
  statRead.textContent = `${minutes} min read`;
}

function saveDraft(md) {
  try {
    localStorage.setItem(STORAGE_KEY, md);
    saveStatus.textContent = "Saved locally";
  } catch {
    saveStatus.textContent = "Local save unavailable";
  }
}

function showToast(message) {
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 2000);
}

// --- Formatting Toolbar Helpers ---

function wrapSelection(before, after, placeholder) {
  const start = editor.selectionStart;
  const end = editor.selectionEnd;
  const selected = editor.value.slice(start, end) || placeholder;
  const replacement = `${before}${selected}${after}`;

  editor.setRangeText(replacement, start, end, "select");
  editor.focus();
  // Select inner text for easy overwriting
  editor.setSelectionRange(start + before.length, start + before.length + selected.length);
  render();
}

function insertBlock(snippet) {
  const start = editor.selectionStart;
  const needsLeadingBreak = start > 0 && editor.value[start - 1] !== "\n";
  const text = `${needsLeadingBreak ? "\n\n" : ""}${snippet}`;
  editor.setRangeText(text, start, editor.selectionEnd, "end");
  editor.focus();
  render();
}

const actionsMap = {
  heading: () => insertBlock("## Heading"),
  bold: () => wrapSelection("**", "**", "bold text"),
  italic: () => wrapSelection("*", "*", "italic text"),
  strike: () => wrapSelection("~~", "~~", "strikethrough"),
  code: () => wrapSelection("`", "`", "code"),
  codeblock: () => insertBlock("```javascript\n// code here\n```\n"),
  quote: () => insertBlock("> Quote text\n"),
  list: () => insertBlock("- List item 1\n- List item 2\n"),
  task: () => insertBlock("- [ ] Task item\n"),
  link: () => wrapSelection("[", "](https://example.com)", "link text"),
  table: () =>
    insertBlock("| Column 1 | Column 2 |\n| :--- | :--- |\n| Cell 1 | Cell 2 |\n"),
};

document.querySelectorAll(".tool-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const fn = actionsMap[btn.dataset.action];
    if (fn) fn();
  });
});

// --- View Mode Switcher ---

document.querySelectorAll(".view-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".view-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    workspace.dataset.view = btn.dataset.view;
  });
});

// --- Editor Events (Input, Tab, Shortcuts) ---

editor.addEventListener("input", render);

editor.addEventListener("keydown", (e) => {
  if (e.key === "Tab") {
    e.preventDefault();
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    editor.setRangeText("  ", start, end, "end");
    render();
    return;
  }

  if (e.ctrlKey || e.metaKey) {
    const key = e.key.toLowerCase();
    if (key === "b") {
      e.preventDefault();
      actionsMap.bold();
    } else if (key === "i") {
      e.preventDefault();
      actionsMap.italic();
    } else if (key === "k") {
      e.preventDefault();
      actionsMap.link();
    }
  }
});

// --- Synchronized Scrolling ---

function syncScrollPosition(source, target) {
  if (!syncScroll.checked || isSyncingScroll) return;
  const maxSource = source.scrollHeight - source.clientHeight;
  const maxTarget = target.scrollHeight - target.clientHeight;
  if (maxSource <= 0 || maxTarget <= 0) return;

  isSyncingScroll = true;
  const ratio = source.scrollTop / maxSource;
  target.scrollTop = ratio * maxTarget;
  requestAnimationFrame(() => {
    isSyncingScroll = false;
  });
}

editor.addEventListener("scroll", () => syncScrollPosition(editor, preview));
preview.addEventListener("scroll", () => syncScrollPosition(preview, editor));

// --- Resizable Split Pane ---

let dragging = false;

resizer.addEventListener("mousedown", (e) => {
  e.preventDefault();
  dragging = true;
  resizer.classList.add("dragging");
  document.body.style.cursor = "col-resize";
});

window.addEventListener("mousemove", (e) => {
  if (!dragging) return;
  const rect = workspace.getBoundingClientRect();
  const percent = ((e.clientX - rect.left) / rect.width) * 100;
  const clamped = Math.min(80, Math.max(20, percent));
  workspace.style.setProperty("--split", `${clamped}%`);
});

window.addEventListener("mouseup", () => {
  if (!dragging) return;
  dragging = false;
  resizer.classList.remove("dragging");
  document.body.style.cursor = "";
});

// --- Export & Theme ---

copyHtmlBtn.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(lastRenderedHtml);
    showToast("Rendered HTML copied to clipboard");
  } catch {
    showToast("Could not copy — please select and copy manually");
  }
});

downloadBtn.addEventListener("click", () => {
  const blob = new Blob([editor.value], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "document.md";
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  showToast("Downloaded document.md");
});

sampleBtn.addEventListener("click", () => {
  editor.value = SAMPLE_MARKDOWN;
  render();
  showToast("Sample Markdown restored");
});

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  themeIcon.innerHTML = theme === "dark" ? "&#9728;" : "&#9790;";
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // Ignore storage errors
  }
}

themeBtn.addEventListener("click", () => {
  const current = document.documentElement.getAttribute("data-theme") || "light";
  applyTheme(current === "dark" ? "light" : "dark");
});

// --- Initialize ---

(function init() {
  let savedTheme = "light";
  try {
    savedTheme =
      localStorage.getItem(THEME_KEY) ||
      (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  } catch {
    savedTheme = "light";
  }
  applyTheme(savedTheme);

  let savedDoc = null;
  try {
    savedDoc = localStorage.getItem(STORAGE_KEY);
  } catch {
    savedDoc = null;
  }
  editor.value = savedDoc !== null ? savedDoc : SAMPLE_MARKDOWN;
  render();
})();
