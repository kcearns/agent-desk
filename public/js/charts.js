// Hand-built charts (no libraries, no inline styles: the page CSP forbids them).
// Marks follow the house spec: one series colour, bars <= 24px with a 4px rounded data end,
// hairline grid, labels in text colours, hover/focus tooltip on every mark, and a table view.

import { el, svg } from "./dom.js";

let tip;
function tooltip() {
  if (!tip) {
    tip = el("div", { class: "viz-tip", role: "tooltip", hidden: true });
    document.body.append(tip);
  }
  return tip;
}
function showTip(target, title, value) {
  const t = tooltip();
  t.replaceChildren(el("div", { class: "viz-tip-title", text: title }), el("div", { class: "viz-tip-value", text: value }));
  t.hidden = false;
  const r = target.getBoundingClientRect();
  const w = t.offsetWidth;
  t.style.left = `${Math.min(window.innerWidth - w - 8, Math.max(8, r.left + r.width / 2 - w / 2))}px`;
  t.style.top = `${Math.max(8, r.top - t.offsetHeight - 8)}px`;
}
function hideTip() {
  if (tip) tip.hidden = true;
}

/** Round the axis max up to a clean 1/2/2.5/5 × 10^n. */
function niceMax(v) {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

/** A path for a column with a 4px rounded top and a square base. */
function columnPath(x, y, w, h, r = 4) {
  if (h <= 0) return "";
  const rr = Math.min(r, w / 2, h);
  return `M${x},${y + h}V${y + rr}Q${x},${y} ${x + rr},${y}H${x + w - rr}Q${x + w},${y} ${x + w},${y + rr}V${y + h}Z`;
}

/**
 * Columns over time. data: [{ label, short, value }]. format: value -> string.
 */
export function columnChart(data, opts = {}) {
  const wrap = el("div", { class: "viz" });
  const plot = el("div", { class: "viz-plot" });
  wrap.append(plot, tableView(data.map((d) => [d.label, (opts.format ?? String)(d.value)]), ["Day", "Spend"]));
  // Draw at the container's real width so text stays its real size; redraw on resize.
  let lastW = 0;
  const draw = () => {
    const w = Math.round(plot.clientWidth);
    if (!w || w === lastW) return;
    lastW = w;
    plot.replaceChildren(columnSvg(data, { ...opts, width: w }));
  };
  new ResizeObserver(draw).observe(plot);
  return wrap;
}

function columnSvg(data, { format = String, height = 220, title = "", width }) {
  const pad = { top: 12, right: 4, bottom: 26, left: 52 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const max = niceMax(Math.max(0, ...data.map((d) => d.value)));
  const band = plotW / Math.max(1, data.length);
  const barW = Math.min(24, Math.max(3, band - 2));
  const ticks = [0, max / 2, max];

  const root = svg("svg", { viewBox: `0 0 ${width} ${height}`, class: "viz-svg", role: "img", "aria-label": title });
  for (const t of ticks) {
    const y = pad.top + plotH - (t / max) * plotH;
    root.append(
      svg("line", { x1: pad.left, x2: width - pad.right, y1: y, y2: y, class: t === 0 ? "viz-axis" : "viz-grid" }),
      svg("text", { x: pad.left - 8, y: y + 4, class: "viz-tick", "text-anchor": "end", text: format(t) }),
    );
  }
  data.forEach((d, i) => {
    const x = pad.left + i * band + (band - barW) / 2;
    const h = (d.value / max) * plotH;
    const y = pad.top + plotH - h;
    const g = svg("g", {
      class: "viz-hit",
      tabindex: "0",
      role: "img",
      "aria-label": `${d.label}: ${format(d.value)}`,
    });
    // Hit target: the whole band, not just the painted column.
    g.append(svg("rect", { x: pad.left + i * band, y: pad.top, width: band, height: plotH, class: "viz-hitbox" }));
    if (h > 0) g.append(svg("path", { d: columnPath(x, y, barW, Math.max(h, 1.5)), class: "viz-mark" }));
    const show = () => showTip(g, d.label, format(d.value));
    g.addEventListener("pointerenter", show);
    g.addEventListener("focus", show);
    g.addEventListener("pointerleave", hideTip);
    g.addEventListener("blur", hideTip);
    root.append(g);
  });
  // Sparse x labels: first, middle, last.
  const idx = [...new Set([0, Math.floor((data.length - 1) / 2), data.length - 1])];
  for (const i of idx) {
    if (!data[i]) continue;
    const x = pad.left + i * band + band / 2;
    root.append(svg("text", { x, y: height - 6, class: "viz-tick", "text-anchor": i === 0 ? "start" : i === data.length - 1 ? "end" : "middle", text: data[i].short ?? data[i].label }));
  }
  return root;
}

/**
 * Ranked horizontal bars, one colour. rows: [{ label, value, sub? }].
 */
export function barList(rows, { format = String, empty = "Nothing yet." } = {}) {
  if (!rows.length) return el("p", { class: "empty", text: empty });
  const max = Math.max(...rows.map((r) => r.value)) || 1;
  const list = el("ol", { class: "bars" });
  for (const r of rows) {
    const fill = el("span", { class: "bar-fill" });
    fill.style.width = `${Math.max(1, (r.value / max) * 100)}%`;
    const item = el(
      "li",
      { tabindex: "0", "aria-label": `${r.label}: ${format(r.value)}${r.sub ? `, ${r.sub}` : ""}` },
      el("div", { class: "bar-head" }, el("span", { class: "bar-label", text: r.label }), el("span", { class: "bar-value", text: format(r.value) })),
      el("div", { class: "bar-track" }, fill),
      r.sub ? el("div", { class: "bar-sub", text: r.sub }) : null,
    );
    list.append(item);
  }
  return list;
}

/** Thin segmented bar for part-to-whole (<= 6 parts), with a legend. parts: [{ label, value, tone }]. */
export function segmented(parts, { format = String } = {}) {
  const total = parts.reduce((a, p) => a + p.value, 0);
  const wrap = el("div", { class: "seg" });
  const bar = el("div", { class: "seg-bar", role: "img", "aria-label": parts.map((p) => `${p.label} ${format(p.value)}`).join(", ") });
  for (const p of parts) {
    if (!p.value) continue;
    const s = el("span", { class: `seg-part tone-${p.tone}` });
    s.style.flexGrow = String(p.value);
    s.addEventListener("pointerenter", () => showTip(s, p.label, `${format(p.value)} of ${format(total)}`));
    s.addEventListener("pointerleave", hideTip);
    bar.append(s);
  }
  const legend = el(
    "ul",
    { class: "legend" },
    ...parts.map((p) => el("li", {}, el("span", { class: `swatch tone-${p.tone}`, "aria-hidden": "true" }), `${p.label} `, el("strong", { text: format(p.value) }))),
  );
  wrap.append(total ? bar : el("div", { class: "seg-bar seg-empty" }), legend);
  return wrap;
}

function tableView(rows, head) {
  return el(
    "details",
    { class: "viz-table" },
    el("summary", { text: "Show as table" }),
    el(
      "table",
      {},
      el("thead", {}, el("tr", {}, ...head.map((h) => el("th", { text: h })))),
      el("tbody", {}, ...rows.map((r) => el("tr", {}, ...r.map((c) => el("td", { text: c }))))),
    ),
  );
}
