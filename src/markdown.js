// Small Markdown renderer for assistant replies in the side panel.
// Parsing is pure and unit tested. Rendering builds DOM nodes with createElement and createTextNode only.

const ESCAPABLE = new Set("\\`*_{}[]()#+-.!|>~".split(""));
const SAFE_LINK = /^(https?:|mailto:)/i;

export function parseInline(text) {
  const s = String(text ?? "");
  const out = [];
  let buf = "";
  const flush = () => {
    if (buf) {
      out.push({ type: "text", text: buf });
      buf = "";
    }
  };
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === "\\" && i + 1 < s.length && ESCAPABLE.has(s[i + 1])) {
      buf += s[i + 1];
      i += 2;
      continue;
    }
    if (ch === "`") {
      const run = /^`+/.exec(s.slice(i))[0];
      const close = s.indexOf(run, i + run.length);
      if (close !== -1) {
        flush();
        let code = s.slice(i + run.length, close);
        if (code.length > 1 && code.startsWith(" ") && code.endsWith(" ") && code.trim()) code = code.slice(1, -1);
        out.push({ type: "code", text: code });
        i = close + run.length;
        continue;
      }
    }
    if (ch === "[") {
      const m = /^\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(s.slice(i));
      if (m) {
        flush();
        out.push({ type: "link", text: m[1], href: m[2] });
        i += m[0].length;
        continue;
      }
    }
    if (ch === "*" || ch === "_" || ch === "~") {
      const pair = ch + ch;
      if (s.startsWith(pair, i)) {
        const close = s.indexOf(pair, i + 2);
        if (close > i + 2) {
          flush();
          out.push({ type: ch === "~" ? "del" : "strong", children: parseInline(s.slice(i + 2, close)) });
          i = close + 2;
          continue;
        }
      } else if (ch !== "~") {
        const prev = i === 0 ? " " : s[i - 1];
        const next = s[i + 1] || "";
        if (next && !/\s/.test(next) && !(ch === "_" && /[A-Za-z0-9]/.test(prev))) {
          let j = i + 1;
          let close = -1;
          while (j < s.length) {
            if (s[j] === ch) {
              if (s[j + 1] === ch) {
                j += 2;
                continue;
              }
              if (s[j - 1] !== " " && !/[A-Za-z0-9]/.test(s[j + 1] || " ")) {
                close = j;
                break;
              }
            }
            j++;
          }
          if (close > i + 1) {
            flush();
            out.push({ type: "em", children: parseInline(s.slice(i + 1, close)) });
            i = close + 1;
            continue;
          }
        }
      }
    }
    if (ch === "\n") {
      flush();
      out.push({ type: "br" });
      i++;
      continue;
    }
    buf += ch;
    i++;
  }
  flush();
  return out;
}

const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/;
const HR = /^\s*([-*_])(\s*\1){2,}\s*$/;
const FENCE = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const QUOTE = /^\s*>/;
const isBlank = (l) => !l.trim();

function splitRow(line) {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
}

function startsBlock(line) {
  return FENCE.test(line) || HEADING.test(line) || QUOTE.test(line) || LIST_ITEM.test(line) || HR.test(line);
}

export function parseMarkdown(source) {
  const lines = String(source ?? "").replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1][0];
      const len = fence[1].length;
      const closing = new RegExp("^\\s*" + (marker === "`" ? "`" : "~") + "{" + len + ",}\\s*$");
      const code = [];
      i++;
      while (i < lines.length && !closing.test(lines[i])) {
        code.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: "code", lang: fence[2] || "", text: code.join("\n") });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ type: "heading", level: heading[1].length, children: parseInline(heading[2]) });
      i++;
      continue;
    }
    if (HR.test(line)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }
    if (QUOTE.test(line)) {
      const quote = [];
      while (i < lines.length && QUOTE.test(lines[i])) {
        quote.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      blocks.push({ type: "quote", children: parseInline(quote.join("\n")) });
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1])) {
      const header = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && !isBlank(lines[i]) && lines[i].includes("|")) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      blocks.push({ type: "table", header: header.map(parseInline), rows: rows.map((r) => r.map(parseInline)) });
      continue;
    }
    const item = LIST_ITEM.exec(line);
    if (item) {
      const ordered = /\d/.test(item[2]);
      const items = [];
      while (i < lines.length) {
        const m = LIST_ITEM.exec(lines[i]);
        if (!m || /\d/.test(m[2]) !== ordered) break;
        items.push(m[3]);
        i++;
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !LIST_ITEM.test(lines[i])) {
          items[items.length - 1] += "\n" + lines[i].trim();
          i++;
        }
      }
      blocks.push({ type: "list", ordered, items: items.map(parseInline) });
      continue;
    }
    const para = [line];
    i++;
    while (i < lines.length && !isBlank(lines[i]) && !startsBlock(lines[i])) {
      para.push(lines[i]);
      i++;
    }
    blocks.push({ type: "paragraph", children: parseInline(para.join("\n")) });
  }
  return blocks;
}

function inlineNode(node) {
  switch (node.type) {
    case "text":
      return document.createTextNode(node.text);
    case "code": {
      const el = document.createElement("code");
      el.textContent = node.text;
      return el;
    }
    case "strong":
    case "em":
    case "del": {
      const tag = node.type === "strong" ? "strong" : node.type === "em" ? "em" : "del";
      const el = document.createElement(tag);
      appendInlines(el, node.children);
      return el;
    }
    case "link": {
      if (!SAFE_LINK.test(node.href)) return document.createTextNode(node.text);
      const a = document.createElement("a");
      a.href = node.href;
      a.target = "_blank";
      a.rel = "noreferrer noopener";
      a.textContent = node.text;
      return a;
    }
    case "br":
      return document.createElement("br");
    default:
      return document.createTextNode(node.text || "");
  }
}

function appendInlines(parent, nodes) {
  for (const n of nodes || []) parent.append(inlineNode(n));
  return parent;
}

function blockNode(block) {
  switch (block.type) {
    case "paragraph": {
      const p = document.createElement("p");
      return appendInlines(p, block.children);
    }
    case "heading": {
      const level = Math.max(1, Math.min(6, block.level));
      const h = document.createElement("h" + level);
      return appendInlines(h, block.children);
    }
    case "code": {
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      if (block.lang) code.dataset.lang = block.lang;
      code.textContent = block.text;
      pre.append(code);
      return pre;
    }
    case "list": {
      const list = document.createElement(block.ordered ? "ol" : "ul");
      for (const item of block.items) {
        const li = document.createElement("li");
        appendInlines(li, item);
        list.append(li);
      }
      return list;
    }
    case "quote": {
      const q = document.createElement("blockquote");
      return appendInlines(q, block.children);
    }
    case "hr":
      return document.createElement("hr");
    case "table": {
      const wrap = document.createElement("div");
      wrap.className = "md-table";
      const table = document.createElement("table");
      const thead = document.createElement("thead");
      const htr = document.createElement("tr");
      for (const cell of block.header) {
        const th = document.createElement("th");
        appendInlines(th, cell);
        htr.append(th);
      }
      thead.append(htr);
      table.append(thead);
      const tbody = document.createElement("tbody");
      for (const row of block.rows) {
        const tr = document.createElement("tr");
        for (let c = 0; c < block.header.length; c++) {
          const td = document.createElement("td");
          appendInlines(td, row[c] || []);
          tr.append(td);
        }
        tbody.append(tr);
      }
      table.append(tbody);
      wrap.append(table);
      return wrap;
    }
    default:
      return document.createTextNode("");
  }
}

export function renderMarkdown(container, source) {
  container.textContent = "";
  const frag = document.createDocumentFragment();
  for (const block of parseMarkdown(source)) frag.append(blockNode(block));
  container.append(frag);
  return container;
}
