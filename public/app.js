// Agent Desk queue UI. All agent-supplied text goes through textContent.

const $ = (sel) => document.querySelector(sel);
const listEl = $("#list");
const detailEl = $("#detail");

const state = {
  view: "queue", // or "history"
  items: [],
  selectedId: null,
  comment: "",
  busy: false,
  renderedKey: "",
};

const PRIORITY = { 1: "urgent", 2: "blocking", 3: "normal", 4: "later" };

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children) if (c != null) node.append(c);
  return node;
}

function ago(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function safeHref(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}

async function api(path, body) {
  const res = await fetch(path, body
    ? { method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Desk": "1" }, body: JSON.stringify(body) }
    : {});
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

async function refresh() {
  try {
    const [items, stats] = await Promise.all([
      api(state.view === "queue" ? "/api/items" : "/api/history"),
      api("/api/stats"),
    ]);
    state.items = items;
    if (!items.some((i) => i.id === state.selectedId)) {
      state.selectedId = items[0]?.id ?? null;
      state.comment = "";
    }
    renderStats(stats);
    renderList();
    // Only redraw the detail pane when the selection changes, so a playing video or scroll position survives polling.
    const sel = current();
    const key = sel ? `${state.view}:${sel.id}:${sel.status}` : `${state.view}:none`;
    if (key !== state.renderedKey) renderDetail();
    document.title = stats.pending ? `(${stats.pending}) Agent Desk` : "Agent Desk";
  } catch (e) {
    $("#stats").textContent = `offline: ${e.message}`;
  }
}

function renderStats(s) {
  const p = s.predictions;
  const pred = p.total ? ` · agents predicted ${p.matched}/${p.total} of your recent calls` : "";
  $("#stats").textContent = `${s.pending} waiting · ${s.answeredToday} answered today${pred}`;
}

function renderList() {
  listEl.replaceChildren(
    ...state.items.map((i) =>
      el(
        "li",
        {
          class: i.id === state.selectedId ? "selected" : "",
          onclick: () => select(i.id),
        },
        el(
          "div",
          { class: "row1" },
          el("span", { class: `pill p${i.priority}`, text: i.kind }),
          el("span", { class: "title", text: i.title }),
        ),
        el("div", {
          class: "meta",
          text: `${i.lead} · ${PRIORITY[i.priority]} · ${ago(i.createdAt)}${i.answer ? ` · ${i.answer.action}` : ""}`,
        }),
      ),
    ),
  );
  listEl.querySelector(".selected")?.scrollIntoView({ block: "nearest" });
}

function current() {
  return state.items.find((i) => i.id === state.selectedId) ?? null;
}

function renderDetail() {
  const i = current();
  state.renderedKey = i ? `${state.view}:${i.id}:${i.status}` : `${state.view}:none`;
  if (!i) {
    detailEl.replaceChildren(
      el("p", { class: "empty", text: state.view === "queue" ? "Nothing waiting. The leads are working." : "No history yet." }),
    );
    return;
  }
  const pending = i.status === "pending";
  const parts = [
    el("span", { class: `pill p${i.priority}`, text: `${i.kind} · ${PRIORITY[i.priority]}` }),
    el("h2", { text: i.title }),
    el("div", { class: "meta", text: `from ${i.lead} · ${ago(i.createdAt)} · #${i.id}` }),
  ];

  if (i.answer || i.status === "withdrawn") {
    const a = i.answer;
    const text = a
      ? `You: ${a.action}${a.choice ? ` → ${a.choice}` : ""}${a.comment ? `\n${a.comment}` : ""}`
      : "Withdrawn by the agent.";
    parts.push(el("div", { class: "answer summary", text }));
  }

  parts.push(el("p", { class: "summary", text: i.summary }));

  if (i.recommendation) {
    const conf = i.confidence != null ? ` (${Math.round(i.confidence * 100)}% sure)` : "";
    parts.push(el("div", { class: "rec", text: `Agent recommends: ${i.recommendation}${conf}` }));
  }

  const links = i.links.map((l) => {
    const href = safeHref(l.url);
    return href
      ? el("a", { href, target: "_blank", rel: "noopener noreferrer", text: l.label })
      : el("span", { text: `${l.label} (blocked link)` });
  });
  if (links.length) parts.push(el("div", { class: "links" }, ...links));

  const arts = i.artifacts.map((a) => {
    const src = `/artifacts/${i.id}/${encodeURIComponent(a.name)}`;
    if (a.type === "image") return el("a", { href: src, target: "_blank" }, el("img", { src, alt: a.name, loading: "lazy" }));
    if (a.type === "video") return el("video", { src, controls: "", preload: "metadata" });
    return el("a", { href: src, text: a.name });
  });
  if (arts.length) parts.push(el("div", { class: "artifacts" }, ...arts));

  if (pending) {
    if (i.kind === "decision") {
      parts.push(
        el(
          "div",
          { class: "options" },
          ...i.options.map((o, n) =>
            el(
              "button",
              {
                type: "button",
                class: o === i.recommendation ? "recommended" : "",
                onclick: () => submit("choose", o),
              },
              el("kbd", { text: String(n + 1) }),
              o,
            ),
          ),
        ),
      );
    }
    const ta = el("textarea", { id: "comment", placeholder: "Comment (c). Sent with your next action. Ctrl+Enter requests changes." });
    ta.value = state.comment;
    ta.addEventListener("input", () => (state.comment = ta.value));
    parts.push(ta);

    const btn = (cls, label, key, action) =>
      el("button", { type: "button", class: cls, onclick: () => submit(action) }, el("kbd", { text: key }), ` ${label}`);
    const actions = el("div", { class: "actions" });
    if (i.kind !== "decision") {
      actions.append(btn("approve", "Approve", "a", "approve"), btn("reject", "Reject", "r", "reject"));
    }
    actions.append(btn("changes", "Request changes", "x", "changes"), btn("", "Dismiss", "d", "dismiss"));
    parts.push(actions, el("div", { class: "error", id: "error" }));
  }
  detailEl.replaceChildren(...parts);
  detailEl.scrollTop = 0;
}

function select(id) {
  if (id === state.selectedId) return;
  state.selectedId = id;
  state.comment = "";
  renderList();
  renderDetail();
}

function move(delta) {
  const idx = state.items.findIndex((i) => i.id === state.selectedId);
  const next = state.items[Math.min(state.items.length - 1, Math.max(0, idx + delta))];
  if (next) select(next.id);
}

async function submit(action, choice) {
  const i = current();
  if (!i || i.status !== "pending" || state.busy) return;
  const comment = state.comment.trim();
  if (action === "changes" && !comment) {
    $("#comment")?.focus();
    $("#error").textContent = "Write what to change first.";
    return;
  }
  state.busy = true;
  try {
    await api(`/api/items/${i.id}/answer`, { action, choice, comment: comment || undefined });
    // Auto-advance to the next item so the queue clears in one pass.
    const idx = state.items.findIndex((x) => x.id === i.id);
    state.items.splice(idx, 1);
    state.selectedId = (state.items[idx] ?? state.items[idx - 1])?.id ?? null;
    state.comment = "";
    renderList();
    renderDetail();
    refresh();
  } catch (e) {
    const err = $("#error");
    if (err) err.textContent = e.message;
  } finally {
    state.busy = false;
  }
}

function setView(view) {
  state.view = view;
  state.selectedId = null;
  $("#tab-queue").classList.toggle("active", view === "queue");
  $("#tab-history").classList.toggle("active", view === "history");
  refresh();
}

document.addEventListener("keydown", (e) => {
  const inText = e.target instanceof HTMLTextAreaElement;
  if (inText) {
    if (e.key === "Escape") e.target.blur();
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      submit("changes");
    }
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey || $("#help").open) return;
  const i = current();
  const keys = {
    j: () => move(1),
    ArrowDown: () => move(1),
    k: () => move(-1),
    ArrowUp: () => move(-1),
    a: () => i?.kind !== "decision" && submit("approve"),
    r: () => i?.kind !== "decision" && submit("reject"),
    x: () => submit("changes"),
    d: () => submit("dismiss"),
    c: () => $("#comment")?.focus(),
    h: () => setView(state.view === "queue" ? "history" : "queue"),
    "?": () => $("#help").showModal(),
  };
  if (/^[1-6]$/.test(e.key) && i?.kind === "decision") {
    const opt = i.options[Number(e.key) - 1];
    if (opt) {
      e.preventDefault();
      submit("choose", opt);
    }
    return;
  }
  const fn = keys[e.key];
  if (fn) {
    e.preventDefault();
    fn();
  }
});

$("#tab-queue").addEventListener("click", () => setView("queue"));
$("#tab-history").addEventListener("click", () => setView("history"));
$("#help-btn").addEventListener("click", () => $("#help").showModal());

refresh();
setInterval(() => {
  // Don't yank the page around while you're typing a comment.
  if (document.activeElement?.id !== "comment") refresh();
}, 4000);
