// App shell: hash routing, sidebar, theme, polling, global keys.

import { renderDashboard } from "./dashboard.js";
import { $, api } from "./dom.js";
import { renderNewProject, renderProject, renderProjects, resetProjects } from "./projects.js";
import { commentKey, queueKey, renderQueue } from "./queue.js";

const view = $("#view");
let route = { name: "", arg: null };

function parse(hash) {
  // Old links: #project-3
  const legacy = hash.match(/^#project-(\d+)$/);
  if (legacy) return { name: "project", arg: Number(legacy[1]) };
  const [, a = "dashboard", b] = hash.replace(/^#\/?/, "").match(/^([^/]*)\/?(.*)$/) ?? [];
  if (a === "queue" || a === "history") return { name: a, arg: b ? Number(b) : null };
  if (a === "projects" && b === "new") return { name: "new-project", arg: null };
  if (a === "projects" && b) return { name: "project", arg: Number(b) };
  if (a === "projects") return { name: "projects", arg: null };
  return { name: "dashboard", arg: null };
}

const NAV = { dashboard: "dashboard", queue: "queue", history: "history", projects: "projects", project: "projects", "new-project": "projects" };

async function render({ fresh = false } = {}) {
  try {
    if (route.name === "dashboard") await renderDashboard(view, { force: fresh });
    else if (route.name === "queue" || route.name === "history") await renderQueue(view, route.name, fresh ? route.arg : null, fresh);
    else if (route.name === "projects") await renderProjects(view);
    else if (route.name === "new-project") fresh && renderNewProject(view);
    else if (route.name === "project") await renderProject(view, route.arg);
    $("#offline").hidden = true;
  } catch (e) {
    $("#offline").hidden = false;
    $("#offline").textContent = `Can't reach the desk: ${e.message}`;
  }
}

async function go() {
  const next = parse(location.hash);
  const changed = next.name !== route.name || next.arg !== route.arg;
  route = next;
  for (const a of document.querySelectorAll(".nav a")) a.classList.toggle("active", a.dataset.nav === NAV[route.name]);
  if (changed) {
    resetProjects();
    view.replaceChildren();
    view.scrollTop = 0;
  }
  await render({ fresh: changed });
  closeNav();
}

async function badges() {
  try {
    const s = await api("/api/stats");
    const b = $("#queue-badge");
    b.textContent = String(s.pending);
    b.hidden = !s.pending;
    document.title = s.pending ? `(${s.pending}) Agent Desk` : "Agent Desk";
  } catch {}
}

// ---------- Theme: system by default, or a stored choice.
const THEMES = ["system", "light", "dark"];
function applyTheme(t) {
  if (t === "system") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.dataset.theme = t;
  $("#theme .lbl").textContent = `Theme: ${t}`;
  $("#theme").title = `Theme: ${t}`;
}
let theme = "system";
try {
  theme = localStorage.getItem("desk.theme") || "system";
} catch {}
applyTheme(theme);
$("#theme").addEventListener("click", () => {
  theme = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length];
  try {
    localStorage.setItem("desk.theme", theme);
  } catch {}
  applyTheme(theme);
});

// ---------- Collapsible sidebar (desktop): icons only, remembered per browser.
function setCollapsed(on) {
  document.body.classList.toggle("collapsed", on);
  const b = $("#collapse");
  b.setAttribute("aria-expanded", String(!on));
  b.title = on ? "Expand sidebar ([)" : "Collapse sidebar ([)";
  b.querySelector(".lbl").firstChild.textContent = on ? "Expand " : "Collapse ";
  try {
    localStorage.setItem("desk.collapsed", on ? "1" : "0");
  } catch {}
}
let collapsed = false;
try {
  collapsed = localStorage.getItem("desk.collapsed") === "1";
} catch {}
setCollapsed(collapsed);
$("#collapse").addEventListener("click", () => setCollapsed(!document.body.classList.contains("collapsed")));

// ---------- Mobile nav
function closeNav() {
  document.body.classList.remove("nav-open");
  $("#menu").setAttribute("aria-expanded", "false");
}
$("#menu").addEventListener("click", () => {
  const open = document.body.classList.toggle("nav-open");
  $("#menu").setAttribute("aria-expanded", String(open));
});

// ---------- Keys
document.addEventListener("keydown", (e) => {
  const t = e.target;
  const typing = t instanceof HTMLTextAreaElement || t instanceof HTMLInputElement || t instanceof HTMLSelectElement;
  if (typing) {
    if (commentKey(e)) return;
    if (e.key === "Escape") t.blur();
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey || document.querySelector("dialog[open]")) return;
  if (e.key === "?") {
    e.preventDefault();
    $("#help").showModal();
    return;
  }
  if (e.key === "[") {
    e.preventDefault();
    setCollapsed(!document.body.classList.contains("collapsed"));
    return;
  }
  if (e.key === "g") {
    // g then d/p/q/h: go to a page.
    const once = (ev) => {
      const dest = { d: "#/dashboard", p: "#/projects", q: "#/queue", h: "#/history" }[ev.key];
      if (dest) {
        ev.preventDefault();
        location.hash = dest;
      }
    };
    document.addEventListener("keydown", once, { once: true });
    return;
  }
  if ((route.name === "queue" || route.name === "history") && queueKey(e)) e.preventDefault();
});
$("#help-btn").addEventListener("click", () => $("#help").showModal());

document.addEventListener("desk:changed", () => {
  badges();
});
window.addEventListener("hashchange", go);

go();
badges();
setInterval(() => {
  badges();
  const a = document.activeElement;
  // Don't redraw under someone typing, or with a video playing.
  if (a instanceof HTMLTextAreaElement || a instanceof HTMLInputElement) return;
  if ([...document.querySelectorAll("video")].some((v) => !v.paused)) return;
  render();
}, 4000);
