import { barList, columnChart, segmented } from "./charts.js";
import { ago, api, chip, compact, el, minutes, money, pct, STATUS_TONE } from "./dom.js";

let days = 30;
try {
  days = Number(localStorage.getItem("desk.days")) || 30;
} catch {}
let lastKey = "";

export async function renderDashboard(root, { force = false } = {}) {
  const data = await api(`/api/dashboard?days=${days}`);
  // generatedAt changes every call; compare the rest so polling only redraws on real changes.
  const key = JSON.stringify({ ...data, generatedAt: 0 });
  if (!force && key === lastKey && root.childElementCount) return;
  lastKey = key;
  const scroll = root.scrollTop;
  root.replaceChildren(view(data, root));
  root.scrollTop = scroll;
}

function view(d, root) {
  const s = d.spend;
  const range = el(
    "div",
    { class: "seg-control", role: "group", "aria-label": "Range" },
    ...[7, 30, 90].map((n) =>
      el("button", {
        type: "button",
        class: n === d.days ? "active" : "",
        "aria-pressed": String(n === d.days),
        text: `${n} days`,
        onclick: () => {
          days = n;
          try {
            localStorage.setItem("desk.days", String(n));
          } catch {}
          renderDashboard(root, { force: true });
        },
      }),
    ),
  );

  const header = el(
    "header",
    { class: "page-head" },
    el("div", {}, el("h1", { text: "Dashboard" }), el("p", { class: "sub", text: `Updated ${ago(d.generatedAt)}` })),
    range,
  );

  // Hero: the one number the page leads with.
  const rangeSpend = d.days === 7 ? s.d7 : d.days === 30 ? s.d30 : s.daily.reduce((a, x) => a + x.usd, 0);
  const hero = el(
    "section",
    { class: "card hero" },
    el("div", { class: "label", text: `Worker spend, last ${d.days} days` }),
    el("div", { class: "hero-value", text: money(rangeSpend) }),
    el("div", { class: "sub", text: `${money(s.today)} today · ${money(s.total)} all time · OpenRouter, billed per token` }),
  );

  const q = d.queue;
  const t = d.tasks;
  const active = (d.projects.byStatus.running ?? 0) + (d.projects.byStatus.planning ?? 0) + (d.projects.byStatus.needs_you ?? 0);
  const tiles = el(
    "section",
    { class: "tiles" },
    tile("Waiting on you", String(q.pending), q.pending ? `${q.urgent} urgent · oldest ${ago(q.oldestPendingAt)}` : "Queue is clear", q.pending ? "#/queue" : null),
    tile("Active projects", String(active), `${d.projects.total} total · ${d.projects.byStatus.done ?? 0} done`, "#/projects"),
    tile("Agents running", String(d.live.length), d.live.length ? summarizeLive(d.live) : "All quiet"),
    tile("Accepted on first review", pct(t.firstPassAccepted, t.reviewed), t.reviewed ? `${t.firstPassAccepted} of ${t.reviewed} worker runs` : "No reviews yet"),
    tile("Agents predicted you", pct(q.predictions.matched, q.predictions.total), q.predictions.total ? `${q.predictions.matched} of ${q.predictions.total} recent answers` : "No predictions yet"),
    tile("Tasks done", String(t.byStatus.done ?? 0), `of ${t.total} · ${(t.byStatus.failed ?? 0) + (t.byStatus.blocked ?? 0)} failed or blocked`),
  );

  const daily = d.spend.daily.map((x) => {
    const dt = new Date(`${x.day}T12:00:00`);
    return {
      label: dt.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }),
      short: dt.toLocaleDateString(undefined, { month: "short", day: "numeric" }),
      value: x.usd,
    };
  });

  const spendChart = card(
    "Spend per day",
    "OpenRouter cost of workers and reviewers, by the day the tokens were used.",
    columnChart(daily, { format: (v) => money(v), title: `Spend per day, last ${d.days} days` }),
    "wide",
  );

  const byModel = card(
    "By model",
    "Worker and reviewer spend",
    barList(
      s.byModel.map((m) => ({ label: m.model.replace(/^[^/]+\//, ""), value: m.usd, sub: `${m.model.split("/")[0]} · ${compact(m.tokens)} tokens` })),
      { format: (v) => money(v), empty: "No spend in this range." },
    ),
  );
  const byTemplate = card(
    "By worker template",
    "Includes the reviews of that worker's runs",
    barList(
      s.byTemplate.map((x) => ({ label: x.template, value: x.usd, sub: `${x.runs} run${x.runs === 1 ? "" : "s"} · ${money(x.usd / x.runs)} each` })),
      { format: (v) => money(v), empty: "No runs in this range." },
    ),
  );
  const byProject = card(
    "By project",
    "Worker and reviewer spend",
    barList(
      s.byProject.map((p) => ({ label: p.title, value: p.usd })),
      { format: (v) => money(v), empty: "No project spend in this range." },
    ),
  );

  const c = d.claude;
  const claude = card(
    "Claude usage",
    "Managers and Opus workers. Runs on your Claude plan, not billed per token.",
    el(
      "div",
      { class: "mini-tiles" },
      mini("Tokens, 7 days", compact(c.d7.total)),
      mini("Tokens, 30 days", compact(c.d30.total)),
      mini("Output, 30 days", compact(c.d30.output)),
      mini("Read from cache", pct(c.d30.cacheRead, c.d30.total)),
    ),
    barList(
      [
        ...c.byProject.map((p) => ({ label: `${p.title} (manager)`, value: p.tokens })),
        ...(c.opusWorkers ? [{ label: "Opus workers", value: c.opusWorkers }] : []),
      ],
      { format: (v) => `${compact(v)} tokens`, empty: "No Claude usage in this range." },
    ),
  );

  const delivery = card(
    "Delivery",
    "Across all projects",
    segmented(
      [
        { label: "Done", value: t.byStatus.done ?? 0, tone: "good" },
        { label: "In progress", value: (t.byStatus.running ?? 0) + (t.byStatus.review ?? 0), tone: "info" },
        { label: "To do", value: t.byStatus.todo ?? 0, tone: "muted" },
        { label: "Failed or blocked", value: (t.byStatus.failed ?? 0) + (t.byStatus.blocked ?? 0), tone: "critical" },
      ],
      { format: String },
    ),
    el(
      "dl",
      { class: "facts" },
      fact("Tasks", String(t.total)),
      fact("Worker runs", String(t.runs)),
      fact("Runs per finished task", t.avgAttempts ?? "–"),
      fact("Review rounds per run", t.avgReviewRounds ?? "–"),
      fact("Median worker run", minutes(t.medianRunMinutes)),
      fact("Your median response", minutes(q.medianResponseMinutes)),
    ),
  );

  const live = card(
    "Running now",
    "Agents in hc terminals",
    d.live.length
      ? el(
          "ul",
          { class: "live" },
          ...d.live.map((a) =>
            el(
              "li",
              {},
              el("div", { class: "live-main" }, el("code", { text: a.name }), chip(a.status ?? "starting", STATUS_TONE[a.status] ?? "muted")),
              el("div", { class: "sub" }, `${a.kind}${a.template ? ` · ${a.template}` : ""}`, a.project ? " · " : "", a.project ? el("a", { href: `#/projects/${a.project.id}`, text: a.project.title }) : null),
            ),
          ),
        )
      : el("p", { class: "empty", text: "Nothing running. Nothing is spending." }),
  );

  const activity = card(
    "Recent activity",
    "Across projects",
    d.activity.length
      ? el(
          "ol",
          { class: "feed" },
          ...d.activity.map((e) =>
            el(
              "li",
              {},
              el("div", { class: "feed-meta" }, el("a", { href: `#/projects/${e.projectId}`, text: e.project }), ` · ${e.actor} · ${ago(e.at)}`),
              el("div", { class: "feed-text", text: e.text }),
            ),
          ),
        )
      : el("p", { class: "empty", text: "No activity yet." }),
  );

  return el(
    "div",
    { class: "page dashboard" },
    header,
    el("div", { class: "top-row" }, hero, tiles),
    spendChart,
    el("div", { class: "grid-3" }, byModel, byTemplate, byProject),
    el("div", { class: "grid-2" }, delivery, claude),
    el("div", { class: "grid-2 align-start" }, live, activity),
  );
}

function card(title, sub, ...body) {
  const wide = body.at(-1) === "wide";
  if (wide) body.pop();
  return el("section", { class: `card${wide ? " wide" : ""}` }, el("h2", { text: title }), sub ? el("p", { class: "sub", text: sub }) : null, ...body);
}

function tile(label, value, sub, href) {
  const inner = [el("div", { class: "label", text: label }), el("div", { class: "tile-value", text: value }), el("div", { class: "sub", text: sub })];
  return href ? el("a", { class: "card tile link", href }, ...inner) : el("div", { class: "card tile" }, ...inner);
}

function mini(label, value) {
  return el("div", { class: "mini" }, el("div", { class: "label", text: label }), el("div", { class: "mini-value", text: value }));
}

function fact(label, value) {
  return el("div", {}, el("dt", { text: label }), el("dd", { text: String(value) }));
}

function summarizeLive(live) {
  const n = (k) => live.filter((a) => a.kind === k).length;
  return [["manager", n("manager")], ["worker", n("worker")], ["reviewer", n("reviewer")], ["lead", n("lead")]]
    .filter(([, c]) => c)
    .map(([k, c]) => `${c} ${k}${c === 1 ? "" : "s"}`)
    .join(" · ");
}
