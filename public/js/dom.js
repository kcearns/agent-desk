// Small DOM and formatting helpers. Agent-supplied text only ever goes in through textContent.

export const $ = (sel, root = document) => root.querySelector(sel);

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children) if (c != null && c !== false) node.append(c);
  return node;
}

const SVG_NS = "http://www.w3.org/2000/svg";
export function svg(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null) continue;
    if (k === "text") node.textContent = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children) if (c != null) node.append(c);
  return node;
}

export function ago(iso) {
  if (!iso) return "";
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function money(usd, { precise = false } = {}) {
  if (usd == null) return "–";
  if (usd === 0) return "$0";
  if (usd < 0.01) return `$${usd.toFixed(precise ? 4 : 3)}`;
  if (usd < 100) return `$${usd.toFixed(2)}`;
  return `$${Math.round(usd).toLocaleString()}`;
}

/** 1,284 / 12.9K / 4.2M */
export function compact(n) {
  if (n == null) return "–";
  const a = Math.abs(n);
  if (a < 10_000) return Math.round(n).toLocaleString();
  if (a < 1_000_000) return `${(n / 1000).toFixed(a < 100_000 ? 1 : 0)}K`;
  if (a < 1_000_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  return `${(n / 1_000_000_000).toFixed(1)}B`;
}

export function minutes(m) {
  if (m == null) return "–";
  if (m < 1) return `${Math.round(m * 60)}s`;
  if (m < 90) return `${Math.round(m)}m`;
  return `${(m / 60).toFixed(1)}h`;
}

export function pct(n, d) {
  return d ? `${Math.round((n / d) * 100)}%` : "–";
}

export function safeHref(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}

export async function api(path, body) {
  const res = await fetch(
    path,
    body
      ? { method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Desk": "1" }, body: JSON.stringify(body) }
      : {},
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

/** A small status chip: a coloured dot plus a text label, so colour never carries meaning alone. */
export function chip(label, tone = "neutral") {
  return el("span", { class: `chip tone-${tone}` }, el("span", { class: "dot", "aria-hidden": "true" }), label);
}

export const PRIORITY = { 1: ["urgent", "critical"], 2: ["blocking", "serious"], 3: ["normal", "neutral"], 4: ["later", "muted"] };

export const STATUS_TONE = {
  planning: "info", running: "info", working: "info", review: "info",
  needs_you: "warning", blocked: "warning",
  done: "good", idle: "neutral",
  stopped: "muted", failed: "critical", error: "critical",
  todo: "muted", starting: "muted",
};

export const PROJECT_STATUS = { planning: "Planning", running: "Running", needs_you: "Needs you", done: "Done", stopped: "Stopped" };

/**
 * A small markdown subset for agent-written text: paragraphs, headings, bullet and numbered lists,
 * **bold**, `code`, [links](https://…). Built from DOM nodes with textContent, never innerHTML.
 */
export function markdown(text) {
  const root = el("div", { class: "md" });
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    if (line.startsWith("```")) {
      const code = [];
      i++;
      while (i < lines.length && !lines[i].startsWith("```")) code.push(lines[i++]);
      i++;
      root.append(el("pre", {}, el("code", { text: code.join("\n") })));
      continue;
    }
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      root.append(el(h[1].length <= 2 ? "h3" : "h4", {}, ...inline(h[2])));
      i++;
      continue;
    }
    if (/^\s*([-*]|\d+[.)])\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]\s+/.test(line);
      const list = el(ordered ? "ol" : "ul");
      while (i < lines.length && /^\s*([-*]|\d+[.)])\s+/.test(lines[i])) {
        const m = lines[i].match(/^(\s*)([-*]|\d+[.)])\s+(.*)$/);
        const li = el("li", { class: m[1].length >= 2 ? "nested" : null }, ...inline(m[3]));
        i++;
        // Continuation lines indented under the item.
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*([-*]|\d+[.)])\s+/.test(lines[i])) li.append(" ", ...inline(lines[i++].trim()));
        list.append(li);
      }
      root.append(list);
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|```|\s*([-*]|\d+[.)])\s+)/.test(lines[i])) para.push(lines[i++]);
    const p = el("p");
    para.forEach((l, n) => {
      if (n) p.append(el("br"));
      p.append(...inline(l));
    });
    root.append(p);
  }
  return root;
}

function inline(s) {
  const out = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)\s]+\))/g;
  let last = 0;
  for (const m of s.matchAll(re)) {
    if (m.index > last) out.push(document.createTextNode(s.slice(last, m.index)));
    const t = m[0];
    if (t.startsWith("**")) out.push(el("strong", { text: t.slice(2, -2) }));
    else if (t.startsWith("`")) out.push(el("code", { text: t.slice(1, -1) }));
    else {
      const [, label, url] = t.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/);
      const href = safeHref(url);
      out.push(href ? el("a", { href, target: "_blank", rel: "noopener noreferrer", text: label }) : document.createTextNode(label));
    }
    last = m.index + t.length;
  }
  if (last < s.length) out.push(document.createTextNode(s.slice(last)));
  return out;
}
