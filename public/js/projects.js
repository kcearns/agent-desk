// Projects: the index, the new-project form, and a project's board.

import { segmented } from "./charts.js";
import { ago, api, chip, compact, el, markdown, money, PROJECT_STATUS, STATUS_TONE } from "./dom.js";

const COLUMNS = [
  ["todo", "To do"],
  ["running", "Working"],
  ["review", "In review"],
  ["done", "Done"],
  ["stuck", "Failed / blocked"],
];
const openCards = new Set();
let showAllActivity = false;
let renderedKey = "";

// ---------- Index

export async function renderProjects(root) {
  const list = await api("/api/projects");
  const key = `index:${JSON.stringify(list)}`;
  if (key === renderedKey && root.childElementCount) return;
  renderedKey = key;
  const head = el(
    "header",
    { class: "page-head" },
    el("div", {}, el("h1", { text: "Projects" }), el("p", { class: "sub", text: "Hand over a project; a manager plans it, workers build it, reviewers check it." })),
    el("a", { class: "btn primary", href: "#/projects/new", text: "+ New project" }),
  );
  if (!list.length) {
    root.replaceChildren(
      el(
        "div",
        { class: "page" },
        head,
        el(
          "div",
          { class: "card empty-state" },
          el("h2", { text: "No projects yet" }),
          el("p", { class: "sub", text: "Describe something you want built. You'll get decisions and a final review on your queue." }),
          el("a", { class: "btn primary", href: "#/projects/new", text: "Start your first project" }),
        ),
      ),
    );
    return;
  }
  root.replaceChildren(el("div", { class: "page" }, head, el("div", { class: "project-grid" }, ...list.map(projectCard))));
}

function projectCard(p) {
  const c = p.tasks || {};
  const total = Object.values(c).reduce((a, b) => a + b, 0);
  const done = c.done ?? 0;
  const progress = el("div", { class: "progress", role: "img", "aria-label": `${done} of ${total} tasks done` });
  const fill = el("span", { class: "progress-fill" });
  fill.style.width = total ? `${(done / total) * 100}%` : "0%";
  progress.append(fill);
  const mgr = p.manager;
  return el(
    "a",
    { class: "card project-card", href: `#/projects/${p.id}` },
    el("div", { class: "row1" }, chip(PROJECT_STATUS[p.status], STATUS_TONE[p.status]), mgr?.state === "live" ? chip(`manager ${mgr.status ?? "starting"}`, STATUS_TONE[mgr.status] ?? "muted") : null),
    el("h2", { text: p.title }),
    el("p", { class: "sub clamp", text: p.brief }),
    progress,
    el("div", { class: "meta", text: `${total ? `${done}/${total} tasks` : "No plan yet"} · ${money(p.costUsd)} · updated ${ago(p.updatedAt)}` }),
  );
}

// ---------- New project

export function renderNewProject(root) {
  renderedKey = "new";
  const title = el("input", { type: "text", id: "np-title", maxlength: "120", placeholder: "e.g. Portfolio site for a photographer" });
  const brief = el("textarea", {
    id: "np-brief",
    placeholder:
      "What should exist when it's done? Who is it for, what pages or features, any constraints (stack, hosting, style)? The manager will ask about anything important you leave out.",
  });
  const repo = el("input", { type: "text", id: "np-repo", placeholder: "Leave empty for a new folder in ~/repos/desk-projects" });
  const err = el("div", { class: "error" });
  const submit = el("button", { type: "submit", class: "btn primary", text: "Start project" });
  const form = el(
    "form",
    { class: "card form" },
    el("label", { for: "np-title", text: "Title" }),
    title,
    el("label", { for: "np-brief", text: "What do you want?" }),
    brief,
    el("label", { for: "np-repo" }, "Existing repo ", el("span", { class: "hint", text: "optional: the work happens on a branch of it" })),
    repo,
    el("div", { class: "actions" }, submit, el("a", { class: "btn", href: "#/projects", text: "Cancel" })),
    err,
  );
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    submit.disabled = true;
    err.textContent = "";
    try {
      const d = await api("/api/projects", { title: title.value, brief: brief.value, repo: repo.value });
      document.activeElement?.blur();
      location.hash = `#/projects/${d.project.id}`;
    } catch (x) {
      err.textContent = x.message;
      submit.disabled = false;
    }
  });
  const how = el(
    "aside",
    { class: "card how" },
    el("h2", { text: "What happens next" }),
    el(
      "ol",
      {},
      el("li", { text: "A manager (Claude Opus) reads your brief and asks about anything important that's missing." }),
      el("li", { text: "It plans the work into tasks on a board you can watch." }),
      el("li", { text: "Cheap pi workers build each task in a sandbox; a reviewer on a different model checks it." }),
      el("li", { text: "The manager merges, verifies, captures screenshots and a video, and files one final review on your queue." }),
    ),
  );
  root.replaceChildren(
    el(
      "div",
      { class: "page" },
      el("header", { class: "page-head" }, el("div", {}, el("a", { class: "back", href: "#/projects", text: "← Projects" }), el("h1", { text: "New project" }))),
      el("div", { class: "form-layout" }, form, how),
    ),
  );
  title.focus();
}

// ---------- One project

export async function renderProject(root, id) {
  let d;
  try {
    d = await api(`/api/projects/${id}`);
  } catch (e) {
    if (!/no such project/.test(e.message)) throw e;
    renderedKey = `missing:${id}`;
    root.replaceChildren(
      el(
        "div",
        { class: "page" },
        el("a", { class: "back", href: "#/projects", text: "← Projects" }),
        el("div", { class: "card empty-state" }, el("h2", { text: "Project not found" }), el("p", { class: "sub", text: `There's no project #${id} on this desk.` })),
      ),
    );
    return;
  }
  const live = await api(`/api/projects/${id}/live`).catch(() => null);
  // The page only redraws when the project changed; the manager's live cards update in place.
  const key = `p:${JSON.stringify({ ...d, manager: d.manager?.state ?? null })}`;
  if (key !== renderedKey || !root.childElementCount) {
    renderedKey = key;
    const scroll = root.scrollTop;
    root.replaceChildren(projectView(d, root));
    root.scrollTop = scroll;
  }
  if (live) updateLive(root, d.project, live);
}

const ACTION_KIND = { command: "Ran", file: "File", board: "Board", queue: "Asked", says: "Said", you: "You", other: "Tool" };

function duration(sec) {
  if (sec == null) return "–";
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** Fill the two manager cards from /live. Touches only their own containers. */
function updateLive(root, p, live) {
  // Native replaceChildren() would print null as text; drop empties first.
  const box = (id) => {
    const node = root.querySelector(`#${id}`);
    return node && { replaceChildren: (...kids) => node.replaceChildren(...kids.filter((k) => k != null && k !== false)), node };
  };
  if (!box("live-status")) return;
  const m = live.manager;
  const isLive = m?.state === "live";
  const status = !m ? "not running" : !isLive ? "exited" : m.status ?? "starting";
  const blocked = isLive && m.status === "blocked";
  const silent = isLive && !m.status && (m.uptimeSeconds ?? 0) > 45;

  box("live-status").replaceChildren(
    chip(status, STATUS_TONE[status] ?? "muted"),
    isLive && m.uptimeSeconds != null ? el("span", { class: "meta", text: `up ${duration(m.uptimeSeconds)}` }) : null,
  );
  box("live-now").replaceChildren(
    isLive && m.status === "working" ? el("span", { class: "pulse", "aria-hidden": "true" }) : null,
    el("span", {
      text: isLive
        ? m.message || (m.status === "idle" || m.status === "done" ? "Waiting for its next instruction." : "Working…")
        : p.status === "done"
          ? "Finished. Restart the manager for follow-ups."
          : "Not running.",
    }),
  );
  root.querySelector(".live-card")?.classList.toggle("attention", blocked || silent);
  box("live-notice").replaceChildren(
    blocked || silent
      ? el("p", { class: "notice", text: `${blocked ? "It's waiting on a dialog." : "It hasn't reported in yet; it may be waiting on a dialog such as folder trust."} Answer it in a terminal: hc attach pm-${p.id} (Ctrl+\\ to detach).` })
      : null,
  );

  box("live-agents").replaceChildren(
    ...(live.agents.length
      ? live.agents.map((a) =>
          el(
            "li",
            {},
            el("div", { class: "live-main" }, el("span", {}, el("strong", { text: a.kind === "reviewer" ? "Reviewer" : "Worker" }), a.task ? ` · task ${a.task.seq}: ${a.task.title}` : ""), chip(a.status ?? "starting", STATUS_TONE[a.status] ?? "muted")),
            el("div", { class: "meta" }, el("code", { text: a.name }), a.template ? ` · ${a.template}` : ""),
          ),
        )
      : [el("li", { class: "empty", text: isLive ? "No sub-agents running right now." : "None." })]),
  );

  const feed = box("live-feed").node;
  const wasAtTop = feed.scrollTop < 8;
  box("live-feed").replaceChildren(
    ...(live.actions.length
      ? live.actions.map((a) =>
          el("li", { class: `act act-${a.kind}` }, el("span", { class: "act-kind", text: ACTION_KIND[a.kind] ?? "Tool" }), el("span", { class: "act-text", text: a.kind === "says" ? a.text.replace(/\*\*|`/g, "") : a.text }), el("span", { class: "act-at", text: ago(a.at) })),
        )
      : [el("li", { class: "empty", text: "No actions yet." })]),
  );
  if (wasAtTop) feed.scrollTop = 0;

  const s = live.stats;
  const fact = (label, value, sub) => el("div", {}, el("dt", { text: label }), el("dd", { text: value }), sub ? el("div", { class: "meta", text: sub }) : null);
  box("live-stats").replaceChildren(
    fact("Manager running", isLive && m.uptimeSeconds != null ? duration(m.uptimeSeconds) : "stopped", `${duration(s.managerSeconds)} at work over ${s.sessions} session${s.sessions === 1 ? "" : "s"}`),
    fact("Project age", duration(s.projectSeconds), p.status === "done" ? "start to finish" : "since you started it"),
    fact("Sub-agents now", String(s.workersActive + s.reviewersActive), `${s.workersActive} worker${s.workersActive === 1 ? "" : "s"} · ${s.reviewersActive} reviewer${s.reviewersActive === 1 ? "" : "s"}`),
    fact("Worker runs", String(s.workerRuns), `${s.runsFinished} finished · ${s.runsDiscarded} discarded`),
    fact("Reviews", String(s.reviews), s.reviews ? `${s.reviewsAccepted} accepted · ${s.reviews - s.reviewsAccepted} sent back` : "none yet"),
    fact("Tool calls", compact(s.toolCalls), "by the manager"),
    fact("Claude tokens", compact(s.claudeTokens), `${compact(s.claudeOutput)} output · Claude plan`),
    fact("Worker spend", money(s.workerSpend), "OpenRouter"),
    fact("Questions to you", String(s.questionsAsked), s.questionsWaiting ? `${s.questionsWaiting} waiting` : "none waiting"),
    fact("Your messages", String(s.yourMessages), "from this page"),
  );
}

function projectView({ project: p, tasks, events, items, manager }, root) {
  const live = manager?.state === "live";
  const done = tasks.filter((t) => t.status === "done").length;
  const refresh = () => {
    renderedKey = "";
    renderProject(root, p.id);
  };

  const head = el(
    "header",
    { class: "page-head" },
    el(
      "div",
      {},
      el("a", { class: "back", href: "#/projects", text: "← Projects" }),
      el("h1", { text: p.title }),
      el("div", { class: "row1" }, chip(PROJECT_STATUS[p.status], STATUS_TONE[p.status]), el("span", { class: "meta", text: `#${p.id} · started ${ago(p.createdAt)} · updated ${ago(p.updatedAt)}` })),
    ),
  );

  // Manager controls
  const err = el("div", { class: "error" });
  const act = async (path, confirmText) => {
    if (confirmText && !confirm(confirmText)) return;
    err.textContent = "";
    try {
      await api(`/api/projects/${p.id}/${path}`, {});
      refresh();
    } catch (x) {
      err.textContent = x.message;
    }
  };
  const controls = el(
    "div",
    { class: "actions" },
    !live ? el("button", { type: "button", class: "btn", text: "Restart manager", onclick: () => act("restart") }) : null,
    p.status !== "stopped" && p.status !== "done" ? el("button", { type: "button", class: "btn danger", text: "Stop project", onclick: () => act("stop", "Stop the manager and its workers?") }) : null,
  );

  // Message composer
  let composer = null;
  if (live) {
    const msg = el("textarea", { id: "pm-message", rows: "2", placeholder: "Message the manager: change the plan, answer a question, add something…" });
    const send = el("button", { type: "button", class: "btn primary", text: "Send" });
    const merr = el("div", { class: "error" });
    send.addEventListener("click", async () => {
      if (!msg.value.trim()) return;
      send.disabled = true;
      try {
        await api(`/api/projects/${p.id}/message`, { text: msg.value });
        msg.value = "";
        msg.blur();
        refresh();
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
    composer = el("div", { class: "composer" }, msg, el("div", { class: "actions" }, send, el("span", { class: "meta", text: "Ctrl+Enter" })), merr);
  }

  const liveCard = el(
    "section",
    { class: "card live-card" },
    el("div", { class: "card-head" }, el("div", { class: "row1" }, el("h2", { text: "Manager" }), el("code", { class: "meta", text: `pm-${p.id}` })), el("div", { class: "row1", id: "live-status" })),
    el("p", { class: "live-now", id: "live-now" }),
    el("div", { id: "live-notice" }),
    el("div", { class: "live-cols" },
      el("div", {}, el("h3", { class: "eyebrow", text: "Sub-agents" }), el("ul", { class: "live", id: "live-agents" })),
      el("div", {}, el("h3", { class: "eyebrow", text: "Recent actions" }), el("ol", { class: "actions-feed", id: "live-feed", "aria-live": "polite" })),
    ),
    composer,
    controls,
    err,
  );
  const statsCard = el("section", { class: "card" }, el("h2", { text: "Stats" }), el("dl", { class: "facts two-col", id: "live-stats" }));

  // Facts
  const facts = el(
    "section",
    { class: "card" },
    el("h2", { text: "Details" }),
    el(
      "dl",
      { class: "facts one-col" },
      el("div", {}, el("dt", { text: "Worker spend" }), el("dd", { text: money(p.costUsd) })),
      el("div", {}, el("dt", { text: "Tasks" }), el("dd", { text: `${done} of ${tasks.length} done` })),
      el("div", {}, el("dt", { text: "Folder" }), el("dd", {}, el("code", { text: p.workdir }))),
      el("div", {}, el("dt", { text: "Branch" }), el("dd", {}, el("code", { text: p.branch }))),
    ),
  );

  // Queue items from this project
  const pending = items.filter((i) => i.status === "pending");
  const queue = items.length
    ? el(
        "section",
        { class: "card" },
        el("h2", { text: pending.length ? `On your queue · ${pending.length} waiting` : "On your queue" }),
        el(
          "ul",
          { class: "plain" },
          ...items.slice(0, 8).map((i) =>
            el(
              "li",
              {},
              el("a", { href: i.status === "pending" ? `#/queue/${i.id}` : `#/history/${i.id}`, text: i.title }),
              el("span", { class: "meta", text: ` · ${i.kind} · ${i.status === "pending" ? "waiting for you" : i.action || i.status}` }),
            ),
          ),
        ),
      )
    : null;

  // Board
  const byCol = (col) => tasks.filter((t) => (col === "stuck" ? ["failed", "blocked"].includes(t.status) : t.status === col));
  const board = el(
    "section",
    { class: "card wide" },
    el("div", { class: "card-head" }, el("h2", { text: "Plan" }), el("span", { class: "meta", text: tasks.length ? `${done}/${tasks.length} done` : "" })),
    tasks.length
      ? segmented(
          [
            { label: "Done", value: done, tone: "good" },
            { label: "In progress", value: byCol("running").length + byCol("review").length, tone: "info" },
            { label: "To do", value: byCol("todo").length, tone: "muted" },
            { label: "Failed or blocked", value: byCol("stuck").length, tone: "critical" },
          ],
          { format: String },
        )
      : null,
    tasks.length
      ? el("div", { class: "board" }, ...COLUMNS.map(([col, label]) => el("div", { class: "col" }, el("h3", {}, label, el("span", { class: "count", text: String(byCol(col).length) })), ...byCol(col).map(taskCard))))
      : el("p", { class: "empty", text: "No plan yet. The manager is reading the brief." }),
  );

  const shown = showAllActivity ? events : events.slice(0, 12);
  const activity = el(
    "section",
    { class: "card" },
    el("div", { class: "card-head" }, el("h2", { text: "Activity" }), el("span", { class: "meta", text: `${events.length} entries` })),
    el(
      "ol",
      { class: "feed" },
      ...shown.map((ev) => {
        const task = ev.taskId ? tasks.find((t) => t.id === ev.taskId) : null;
        return el("li", {}, el("div", { class: "feed-meta", text: `${ev.actor} · ${ago(ev.at)}${task ? ` · task ${task.seq}` : ""}` }), el("div", { class: "feed-text", text: ev.text }));
      }),
    ),
    events.length > 12
      ? el("button", {
          type: "button",
          class: "btn more",
          text: showAllActivity ? "Show recent only" : `Show all ${events.length}`,
          onclick: () => {
            showAllActivity = !showAllActivity;
            refresh();
          },
        })
      : null,
  );
  const brief = el("section", { class: "card" }, el("h2", { text: "Brief" }), markdown(p.brief));

  return el(
    "div",
    { class: "page" },
    head,
    el("div", { class: "manager-row" }, liveCard, statsCard),
    board,
    el("div", { class: "project-layout" }, el("div", { class: "stack" }, activity, brief), el("div", { class: "stack" }, queue, facts)),
  );
}

function taskCard(t) {
  const d = el(
    "details",
    {},
    el("summary", {}, el("span", { class: "seq", text: String(t.seq) }), el("span", { text: t.title })),
    el("div", { class: "label", text: "Brief" }),
    el("pre", { text: t.brief }),
    el("div", { class: "label", text: "Verify" }),
    el("pre", { text: t.verify }),
    t.dependsOn.length ? el("div", { class: "meta", text: `Needs task ${t.dependsOn.join(", ")}` }) : null,
    t.runs.length ? el("div", { class: "meta", text: `Runs: ${t.runs.join(", ")}` }) : null,
  );
  if (openCards.has(t.id)) d.open = true;
  d.addEventListener("toggle", () => (d.open ? openCards.add(t.id) : openCards.delete(t.id)));
  const bits = [t.template?.replace("desk-", ""), t.attempts > 1 ? `${t.attempts} runs` : null, t.costUsd ? money(t.costUsd) : null].filter(Boolean);
  return el("div", { class: `task tone-edge-${STATUS_TONE[t.status] ?? "muted"}` }, d, bits.length ? el("div", { class: "meta", text: bits.join(" · ") }) : null, t.note ? el("div", { class: "note", text: t.note }) : null);
}

export function resetProjects() {
  renderedKey = "";
  showAllActivity = false;
}
