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

// Projects view state.
const proj = {
  list: [],
  selectedId: null, // a project id, or "new"
  detail: null,
  renderedKey: "",
  openCards: new Set(),
};
const COLUMNS = [
  ["todo", "To do"],
  ["running", "Working"],
  ["review", "In review"],
  ["done", "Done"],
  ["stuck", "Failed / blocked"],
];
const PROJECT_STATUS = { planning: "planning", running: "running", needs_you: "needs you", done: "done", stopped: "stopped" };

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
  if (state.view === "projects") return refreshProjects();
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
  state.renderedKey = "";
  for (const v of ["queue", "history", "projects"]) $(`#tab-${v}`).classList.toggle("active", view === v);
  $("#queue-main").hidden = view === "projects";
  $("#projects-main").hidden = view !== "projects";
  refresh();
}

document.addEventListener("keydown", (e) => {
  if (state.view === "projects") return;
  const inText = e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLInputElement;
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
$("#tab-projects").addEventListener("click", () => setView("projects"));
$("#new-project").addEventListener("click", () => {
  proj.selectedId = "new";
  proj.renderedKey = "";
  renderProjectList();
  renderNewProject();
});
$("#help-btn").addEventListener("click", () => $("#help").showModal());

// Open a project straight from a link like /#project-3.
const hashProject = location.hash.match(/^#project-(\d+)$/);
if (hashProject) {
  proj.selectedId = Number(hashProject[1]);
  setView("projects");
} else refresh();
setInterval(() => {
  // Don't yank the page around while you're typing.
  const a = document.activeElement;
  if (a instanceof HTMLTextAreaElement || a instanceof HTMLInputElement) return;
  refresh();
}, 4000);

// ---- Projects ----

function money(usd) {
  return usd ? `$${usd < 0.1 ? usd.toFixed(4) : usd.toFixed(2)}` : "$0";
}

async function refreshProjects() {
  try {
    const [list, stats] = await Promise.all([api("/api/projects"), api("/api/stats")]);
    proj.list = list;
    renderStats(stats);
    if (proj.selectedId == null) proj.selectedId = list[0]?.id ?? "new";
    renderProjectList();
    if (proj.selectedId === "new") {
      if (proj.renderedKey !== "new") renderNewProject();
      return;
    }
    const detail = await api(`/api/projects/${proj.selectedId}`);
    const key = JSON.stringify(detail);
    if (key !== proj.renderedKey) {
      proj.detail = detail;
      proj.renderedKey = key;
      renderProject();
    }
  } catch (e) {
    $("#stats").textContent = `offline: ${e.message}`;
  }
}

function managerLabel(m) {
  if (!m) return "not running";
  if (m.state !== "live") return "exited";
  return m.status || "starting";
}

function renderProjectList() {
  $("#plist").replaceChildren(
    ...proj.list.map((p) => {
      const counts = p.tasks || {};
      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      return el(
        "li",
        {
          class: p.id === proj.selectedId ? "selected" : "",
          onclick: () => {
            proj.selectedId = p.id;
            proj.renderedKey = "";
            history.replaceState(null, "", `#project-${p.id}`);
            refreshProjects();
          },
        },
        el("div", { class: "title", text: p.title }),
        el("div", {
          class: "meta",
          text: `${PROJECT_STATUS[p.status]} · ${total ? `${counts.done || 0}/${total} tasks` : "no plan yet"} · ${money(p.costUsd)}`,
        }),
      );
    }),
  );
}

function renderNewProject() {
  proj.renderedKey = "new";
  const title = el("input", { type: "text", id: "np-title", maxlength: "120", placeholder: "e.g. Portfolio site for a photographer" });
  const brief = el("textarea", {
    id: "np-brief",
    placeholder:
      "What should exist when it's done? Who is it for, what pages or features, any constraints (stack, hosting, style)? " +
      "The manager will ask about anything important you leave out.",
  });
  const repo = el("input", { type: "text", id: "np-repo", placeholder: "leave empty for a new folder in ~/repos/desk-projects" });
  const err = el("div", { class: "error" });
  const submitBtn = el("button", { type: "submit", class: "primary", text: "Start project" });
  const form = el(
    "form",
    { class: "newp" },
    el("h2", { text: "New project" }),
    el("p", {
      class: "meta",
      text: "A manager agent (Claude Opus) plans it, hands tasks to cheap pi workers, has each result reviewed by a different model, and brings you decisions and the final review.",
    }),
    el("label", { for: "np-title", text: "Title" }),
    title,
    el("label", { for: "np-brief", text: "What do you want?" }),
    brief,
    el("label", { for: "np-repo" }, "Existing repo ", el("span", { class: "hint", text: "(optional: work on a branch of it)" })),
    repo,
    el("div", { class: "row mt" }, submitBtn),
    err,
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    submitBtn.disabled = true;
    err.textContent = "";
    try {
      const d = await api("/api/projects", { title: title.value, brief: brief.value, repo: repo.value });
      proj.selectedId = d.project.id;
      proj.renderedKey = "";
      history.replaceState(null, "", `#project-${d.project.id}`);
      document.activeElement?.blur();
      refreshProjects();
    } catch (x) {
      err.textContent = x.message;
      submitBtn.disabled = false;
    }
  });
  $("#pdetail").replaceChildren(form);
  title.focus();
}

function renderProject() {
  const { project: p, tasks, events, items, manager } = proj.detail;
  const live = manager?.state === "live";
  const blocked = live && manager.status === "blocked";
  const parts = [
    el("span", { class: `pill st-${p.status}`, text: PROJECT_STATUS[p.status] }),
    el("h2", { text: p.title }),
    el("div", { class: "meta" }, `#${p.id} · ${money(p.costUsd)} so far · `, el("code", { text: p.workdir }), ` (${p.branch})`),
  ];

  const mgr = el(
    "div",
    { class: `manager${blocked ? " blocked" : ""}` },
    el("strong", { text: "Manager: " }),
    managerLabel(manager),
    manager?.message ? ` · ${manager.message}` : "",
  );
  const silent = live && !manager.status && manager.ageSeconds > 45;
  if (silent) {
    mgr.classList.add("blocked");
    mgr.append(
      el("div", {
        class: "meta",
        text: `It hasn't reported in yet, so it may be waiting on a dialog (such as folder trust). Check with: hc attach pm-${p.id} (Ctrl+\\ to detach).`,
      }),
    );
  }
  if (blocked) {
    mgr.append(el("div", { class: "meta", text: `It's waiting on a dialog. Answer it in a terminal: hc attach pm-${p.id} (Ctrl+\\ to detach).` }));
  }
  const err = el("div", { class: "error" });
  const act = async (path) => {
    err.textContent = "";
    try {
      proj.detail = await api(`/api/projects/${p.id}/${path}`, {});
      proj.renderedKey = "";
      refreshProjects();
    } catch (x) {
      err.textContent = x.message;
    }
  };
  const buttons = el("div", { class: "row mt" });
  if (!live) buttons.append(el("button", { type: "button", text: "Restart manager", onclick: () => act("restart") }));
  if (p.status !== "stopped" && p.status !== "done") {
    buttons.append(
      el("button", {
        type: "button",
        class: "danger",
        text: "Stop project",
        onclick: () => confirm("Stop the manager and its workers?") && act("stop"),
      }),
    );
  }
  mgr.append(buttons, err);
  parts.push(mgr);

  // Message the manager.
  if (live) {
    const msg = el("textarea", { placeholder: "Message the manager: change the plan, answer a question, add something…" });
    const send = el("button", { type: "button", text: "Send", class: "primary" });
    const merr = el("div", { class: "error" });
    send.addEventListener("click", async () => {
      if (!msg.value.trim()) return;
      send.disabled = true;
      try {
        await api(`/api/projects/${p.id}/message`, { text: msg.value });
        msg.value = "";
        msg.blur();
        proj.renderedKey = "";
        refreshProjects();
      } catch (x) {
        merr.textContent = x.message;
      } finally {
        send.disabled = false;
      }
    });
    msg.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) send.click();
      if (e.key === "Escape") msg.blur();
    });
    parts.push(msg, el("div", { class: "row" }, send, el("span", { class: "meta", text: "Ctrl+Enter" })), merr);
  }

  // Queue items from this project.
  const pending = items.filter((i) => i.status === "pending");
  if (items.length) {
    parts.push(el("h3", { text: `On your queue${pending.length ? ` (${pending.length} waiting)` : ""}` }));
    parts.push(
      el(
        "ul",
        { class: "pitems" },
        ...items.slice(0, 10).map((i) =>
          el(
            "li",
            {},
            el("a", {
              text: `#${i.id} ${i.kind}: ${i.title}`,
              onclick: () => {
                setView(i.status === "pending" ? "queue" : "history");
                state.selectedId = i.id;
              },
            }),
            el("span", { class: "meta", text: i.status === "pending" ? " · waiting for you" : ` · ${i.action || i.status}` }),
          ),
        ),
      ),
    );
  }

  // The board.
  parts.push(el("h3", { text: `Plan (${tasks.filter((t) => t.status === "done").length}/${tasks.length} done)` }));
  if (!tasks.length) {
    parts.push(el("p", { class: "empty", text: "No plan yet. The manager is reading the brief." }));
  } else {
    const byCol = (col) => tasks.filter((t) => (col === "stuck" ? ["failed", "blocked"].includes(t.status) : t.status === col));
    parts.push(
      el(
        "div",
        { class: "board" },
        ...COLUMNS.map(([col, label]) =>
          el("div", { class: "col" }, el("h4", { text: `${label} · ${byCol(col).length}` }), ...byCol(col).map(taskCard)),
        ),
      ),
    );
  }

  parts.push(el("h3", { text: "Activity" }));
  parts.push(
    el(
      "ol",
      { class: "log" },
      ...events.map((ev) => {
        const task = ev.taskId ? tasks.find((t) => t.id === ev.taskId) : null;
        return el(
          "li",
          {},
          el("span", { class: "who", text: ago(ev.at) }),
          el("span", { class: "who", text: ev.actor }),
          el("span", { class: "txt", text: `${task ? `[${task.seq}] ` : ""}${ev.text}` }),
        );
      }),
    ),
  );

  parts.push(el("h3", { text: "Brief" }), el("p", { class: "summary", text: p.brief }));
  const scroll = $("#pdetail").scrollTop;
  $("#pdetail").replaceChildren(...parts);
  $("#pdetail").scrollTop = scroll;
}

function taskCard(t) {
  const d = el(
    "details",
    {},
    el("summary", { text: `${t.seq}. ${t.title}` }),
    el("div", { class: "meta", text: `brief:` }),
    el("pre", { text: t.brief }),
    el("div", { class: "meta", text: `verify:` }),
    el("pre", { text: t.verify }),
    t.dependsOn.length ? el("div", { class: "meta", text: `needs: ${t.dependsOn.join(", ")}` }) : null,
    t.runs.length ? el("div", { class: "meta", text: `runs: ${t.runs.join(", ")}` }) : null,
  );
  if (proj.openCards.has(t.id)) d.open = true;
  d.addEventListener("toggle", () => (d.open ? proj.openCards.add(t.id) : proj.openCards.delete(t.id)));
  const bits = [t.template?.replace("desk-", ""), t.attempts > 1 ? `${t.attempts} tries` : null, t.costUsd ? money(t.costUsd) : null].filter(Boolean);
  return el(
    "div",
    { class: "card" },
    d,
    bits.length ? el("div", { class: "meta", text: bits.join(" · ") }) : null,
    t.note ? el("div", { class: "meta", text: t.note }) : null,
  );
}
