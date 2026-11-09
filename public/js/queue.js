// The queue (pending items) and history (answered ones). Keyboard-first.

import { $, ago, api, chip, el, markdown, PRIORITY, safeHref } from "./dom.js";

const state = { mode: "queue", items: [], selectedId: null, comment: "", busy: false, renderedKey: "", root: null };
const KIND = { review: "Review", decision: "Decision", idea: "Idea" };

export async function renderQueue(root, mode, selectId, rebuild = false) {
  // Rebuild whenever the view was cleared (navigating away and back), not just on the first visit.
  const fresh = rebuild || state.root !== root || state.mode !== mode || !$("#q-list", root);
  state.root = root;
  state.mode = mode;
  if (fresh) {
    state.renderedKey = "";
    state.selectedId = selectId ?? null;
    root.replaceChildren(shell());
  } else if (selectId != null) state.selectedId = selectId;
  state.items = await api(mode === "queue" ? "/api/items" : "/api/history");
  if (!state.items.some((i) => i.id === state.selectedId)) {
    state.selectedId = state.items[0]?.id ?? null;
    state.comment = "";
  }
  renderList();
  const sel = current();
  const key = sel ? `${mode}:${sel.id}:${sel.status}` : `${mode}:none`;
  if (key !== state.renderedKey) renderDetail();
}

function shell() {
  const title = state.mode === "queue" ? "Queue" : "History";
  const sub = state.mode === "queue" ? "Decisions and reviews waiting on you. Press ? for shortcuts." : "Everything you've answered, newest first.";
  return el(
    "div",
    { class: "page split-page" },
    el("header", { class: "page-head" }, el("div", {}, el("h1", { text: title }), el("p", { class: "sub", text: sub }))),
    el("div", { class: "split" }, el("ol", { class: "list", id: "q-list", "aria-label": title }), el("section", { class: "detail card", id: "q-detail", "aria-live": "polite" })),
  );
}

const current = () => state.items.find((i) => i.id === state.selectedId) ?? null;

function renderList() {
  const list = $("#q-list", state.root);
  if (!list) return;
  if (!state.items.length) {
    list.replaceChildren(el("li", { class: "list-empty", text: state.mode === "queue" ? "Nothing waiting." : "No history yet." }));
    return;
  }
  list.replaceChildren(
    ...state.items.map((i) => {
      const [plabel, ptone] = PRIORITY[i.priority];
      return el(
        "li",
        { class: i.id === state.selectedId ? "selected" : "", onclick: () => select(i.id) },
        el("div", { class: "row1" }, el("span", { class: "kind", text: KIND[i.kind] }), state.mode === "queue" ? chip(plabel, ptone) : chip(i.answer?.action ?? i.status, "muted")),
        el("div", { class: "title", text: i.title }),
        el("div", { class: "meta", text: `${i.lead} · ${ago(i.createdAt)}` }),
      );
    }),
  );
  $(".selected", list)?.scrollIntoView({ block: "nearest" });
}

function renderDetail() {
  const detail = $("#q-detail", state.root);
  if (!detail) return;
  const i = current();
  state.renderedKey = i ? `${state.mode}:${i.id}:${i.status}` : `${state.mode}:none`;
  if (!i) {
    detail.replaceChildren(
      el("div", { class: "empty-state" }, el("h2", { text: state.mode === "queue" ? "All clear" : "No history yet" }), el("p", { class: "sub", text: state.mode === "queue" ? "Nothing needs you right now. New decisions and reviews show up here." : "Answered items will be listed here." })),
    );
    return;
  }
  const pending = i.status === "pending";
  const [plabel, ptone] = PRIORITY[i.priority];
  const parts = [
    el("div", { class: "row1" }, el("span", { class: "kind", text: KIND[i.kind] }), chip(plabel, ptone)),
    el("h2", { class: "detail-title", text: i.title }),
    el("div", { class: "meta", text: `from ${i.lead} · ${ago(i.createdAt)} · #${i.id}` }),
  ];
  const projectMatch = i.lead.match(/^project-(\d+)$/);
  if (projectMatch) parts.push(el("a", { class: "meta-link", href: `#/projects/${projectMatch[1]}`, text: "Open the project board →" }));

  if (i.answer || i.status === "withdrawn") {
    const a = i.answer;
    parts.push(el("div", { class: "answer", text: a ? `You: ${a.action}${a.choice ? ` → ${a.choice}` : ""}${a.comment ? `\n${a.comment}` : ""}` : "Withdrawn by the agent." }));
  }
  parts.push(markdown(i.summary));
  if (i.recommendation) {
    const conf = i.confidence != null ? ` · ${Math.round(i.confidence * 100)}% sure` : "";
    parts.push(el("div", { class: "rec" }, el("span", { class: "label", text: "Agent recommends" }), el("strong", { text: i.recommendation }), el("span", { class: "sub", text: conf })));
  }
  const links = i.links.map((l) => {
    const href = safeHref(l.url);
    return href ? el("a", { href, target: "_blank", rel: "noopener noreferrer", text: l.label }) : el("span", { text: `${l.label} (blocked link)` });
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
            el("button", { type: "button", class: o === i.recommendation ? "option recommended" : "option", onclick: () => submit("choose", o) }, el("kbd", { text: String(n + 1) }), el("span", { text: o })),
          ),
        ),
      );
    }
    const ta = el("textarea", { id: "comment", placeholder: "Comment (c). Sent with your next action. Ctrl+Enter requests changes." });
    ta.value = state.comment;
    ta.addEventListener("input", () => (state.comment = ta.value));
    parts.push(ta);
    const btn = (cls, label, key, action) => el("button", { type: "button", class: `btn ${cls}`, onclick: () => submit(action) }, el("kbd", { text: key }), ` ${label}`);
    const actions = el("div", { class: "actions" });
    if (i.kind !== "decision") actions.append(btn("approve", "Approve", "a", "approve"), btn("reject", "Reject", "r", "reject"));
    actions.append(btn("changes", "Request changes", "x", "changes"), btn("", "Dismiss", "d", "dismiss"));
    parts.push(actions, el("div", { class: "error", id: "q-error" }));
  }
  detail.replaceChildren(...parts);
  detail.scrollTop = 0;
}

function select(id) {
  if (id === state.selectedId) return;
  state.selectedId = id;
  state.comment = "";
  history.replaceState(null, "", `#/${state.mode}/${id}`);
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
    $("#q-error").textContent = "Write what to change first.";
    return;
  }
  state.busy = true;
  try {
    await api(`/api/items/${i.id}/answer`, { action, choice, comment: comment || undefined });
    const idx = state.items.findIndex((x) => x.id === i.id);
    state.items.splice(idx, 1);
    state.selectedId = (state.items[idx] ?? state.items[idx - 1])?.id ?? null;
    state.comment = "";
    renderList();
    renderDetail();
    document.dispatchEvent(new CustomEvent("desk:changed"));
  } catch (e) {
    const err = $("#q-error");
    if (err) err.textContent = e.message;
  } finally {
    state.busy = false;
  }
}

/** Keyboard shortcuts for the queue and history views. Returns true if handled. */
export function queueKey(e) {
  if (state.mode !== "queue" && state.mode !== "history") return false;
  const i = current();
  if (/^[1-6]$/.test(e.key) && i?.kind === "decision" && state.mode === "queue") {
    const opt = i.options[Number(e.key) - 1];
    if (opt) submit("choose", opt);
    return true;
  }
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
  };
  const fn = keys[e.key];
  if (!fn) return false;
  fn();
  return true;
}

/** Ctrl+Enter in the comment box requests changes. */
export function commentKey(e) {
  if (e.target.id === "comment" && e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    submit("changes");
    return true;
  }
  return false;
}
