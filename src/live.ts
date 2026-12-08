import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { Desk } from "./db.ts";
import { managerName, type Projects } from "./projects.ts";
import { claudeProjectDir, claudeUsage, files, piUsage } from "./metrics.ts";

/**
 * The project page's live view of its manager: what it's doing right now (its recent actions, from its
 * Claude Code transcript), the sub-agents it has running (from hc), and running stats.
 */

export interface Action {
  at: string;
  kind: "command" | "file" | "board" | "queue" | "says" | "you" | "other";
  text: string;
}

const MAX_ACTIONS = 25;
/** The tag manager.ts puts on board messages. Any name before the comma, so older transcripts still match. */
const FROM_DESK = /^\[[^\]\n]{1,40}, via Agent Desk\]\s*/;
const cache = new Map<string, { key: string; actions: Action[]; toolCalls: number; activeSeconds: number }>();

const clip = (s: string, n = 160) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** One line per tool call, phrased for a person watching. */
export function describeTool(name: string, input: Record<string, any> = {}): Pick<Action, "kind" | "text"> {
  const file = (p?: string) => (p ? basename(p) : "a file");
  if (name === "Bash") return { kind: "command", text: clip(input.description || input.command || "ran a command") };
  if (name === "Read") return { kind: "file", text: `Read ${file(input.file_path)}` };
  if (name === "Edit" || name === "MultiEdit") return { kind: "file", text: `Edited ${file(input.file_path)}` };
  if (name === "Write") return { kind: "file", text: `Wrote ${file(input.file_path)}` };
  if (name === "Glob" || name === "Grep") return { kind: "file", text: `Searched for ${clip(input.pattern ?? "", 60)}` };
  const mcp = name.match(/^mcp__agent-desk__(.+)$/);
  if (mcp) {
    const t = mcp[1];
    if (t === "add_tasks") return { kind: "board", text: `Planned ${input.tasks?.length ?? "some"} task${input.tasks?.length === 1 ? "" : "s"}` };
    if (t === "update_task") return { kind: "board", text: `Task ${input.task}${input.status ? ` → ${input.status}` : ""}${input.note ? `: ${clip(input.note, 120)}` : ""}` };
    if (t === "log") return { kind: "board", text: `Logged: ${clip(input.text ?? "", 140)}` };
    if (t === "set_project_status") return { kind: "board", text: `Project → ${input.status}` };
    if (t === "get_project") return { kind: "board", text: "Read the board" };
    if (t === "get_answers") return { kind: "queue", text: "Collected your answers" };
    if (t === "request_review") return { kind: "queue", text: `Asked you to review: ${clip(input.title ?? "", 120)}` };
    if (t === "request_decision") return { kind: "queue", text: `Asked you to decide: ${clip(input.title ?? "", 120)}` };
    if (t === "share_idea") return { kind: "queue", text: `Shared an idea: ${clip(input.title ?? "", 120)}` };
    return { kind: "board", text: t.replace(/_/g, " ") };
  }
  if (name === "ToolSearch") return { kind: "other", text: "Loaded tools" };
  return { kind: "other", text: name };
}

/** Recent actions and the tool-call count from one Claude Code transcript (cached by size+mtime). */
export function transcriptActions(file: string): { actions: Action[]; toolCalls: number; activeSeconds: number } {
  const st = statSync(file);
  const key = `${st.size}:${st.mtimeMs}`;
  const hit = cache.get(file);
  if (hit?.key === key) return hit;
  const actions: Action[] = [];
  let toolCalls = 0;
  let first = Infinity;
  let last = -Infinity;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    const at = e.timestamp;
    const ms = Date.parse(at);
    if (ms) {
      first = Math.min(first, ms);
      last = Math.max(last, ms);
    }
    if (e.type === "assistant" && Array.isArray(e.message?.content)) {
      for (const c of e.message.content) {
        if (c.type === "tool_use") {
          toolCalls++;
          actions.push({ at, ...describeTool(c.name, c.input) });
        } else if (c.type === "text" && c.text?.trim()) {
          actions.push({ at, kind: "says", text: clip(c.text, 220) });
        }
      }
    } else if (e.type === "user" && typeof e.message?.content === "string" && FROM_DESK.test(e.message.content)) {
      actions.push({ at, kind: "you", text: clip(e.message.content.replace(FROM_DESK, ""), 200) });
    }
  }
  const activeSeconds = last > first ? Math.round((last - first) / 1000) : 0;
  const result = { key, actions: actions.slice(-MAX_ACTIONS).reverse(), toolCalls, activeSeconds };
  cache.set(file, result);
  return result;
}

function hc(...args: string[]): any {
  try {
    const out = execFileSync(process.env.AGENT_DESK_HC ?? "hc", [...args, "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return out.trim() ? JSON.parse(out) : null;
  } catch {
    return null;
  }
}

export function projectLive(desk: Desk, projects: Projects, id: number, opts: { now?: number; claudeHome?: string } = {}) {
  const now = opts.now ?? Date.now();
  const p = projects.get(id);
  if (!p) return null;
  const tasks = projects.tasks(id);

  // Manager: hc status plus its transcripts (one per session; restarts start a new one).
  const term = hc("get", managerName(id));
  const tdir = claudeProjectDir(join(desk.dir, "projects", String(id)), opts.claudeHome);
  const transcripts = files(tdir).sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs);
  const parsed = transcripts.map(transcriptActions);
  const latest = parsed.at(-1);
  const usage = transcripts.flatMap(claudeUsage);
  const sum = (f: (r: (typeof usage)[number]) => number) => usage.reduce((a, r) => a + f(r), 0);

  // Runs that belong to this project, and which of them have a live terminal.
  const runsDir = join(desk.dir, "runs");
  const runs = (existsSync(runsDir) ? readdirSync(runsDir) : [])
    .map((name) => {
      try {
        return JSON.parse(readFileSync(join(runsDir, name, "run.json"), "utf8"));
      } catch {
        return null;
      }
    })
    .filter((r) => r && r.project === id);
  const live = (hc("ls")?.terminals ?? []).filter((t: any) => t.state === "live");
  const statusOf = (t: any) => (typeof t.status === "string" ? t.status : t.status?.state) ?? null;
  const agents: { name: string; kind: string; status: string | null; template: string | null; task: { seq: number; title: string } | null }[] = [];
  for (const r of runs) {
    const task = tasks.find((t) => t.seq === r.taskSeq);
    const taskRef = task ? { seq: task.seq, title: task.title } : null;
    const w = live.find((t: any) => t.name === r.name);
    if (w) agents.push({ name: r.name, kind: "worker", status: statusOf(w), template: r.template, task: taskRef });
    const rv = live.find((t: any) => t.name === `${r.name}-rv`);
    if (rv) agents.push({ name: rv.name, kind: "reviewer", status: statusOf(rv), template: rv.template ?? null, task: taskRef });
  }

  const reviews = desk.db
    .prepare("SELECT text FROM events WHERE project_id = ? AND actor = 'reviewer' AND text LIKE 'review % of %: %'")
    .all(id) as { text: string }[];
  const verdicts = reviews.map((r) => r.text.match(/: (ACCEPT|CHANGES|UNCLEAR)$/)?.[1]).filter(Boolean);
  const items = desk.db.prepare("SELECT status FROM items WHERE lead = ?").all(`project-${id}`) as { status: string }[];
  // Messages you typed, not the entries the desk logs in your name for start/stop/restart.
  const yourMessages = (
    desk.db
      .prepare(
        `SELECT COUNT(*) AS n FROM events WHERE project_id = ? AND actor = 'you'
           AND text NOT LIKE 'Started the project:%' AND text NOT IN ('Stopped the project', 'Restarted the manager')`,
      )
      .get(id) as { n: number }
  ).n;
  const cost = runs.reduce((a, r) => a + files(join(runsDir, r.name, "sessions")).flatMap(piUsage).reduce((b, u) => b + u.usd, 0), 0);
  const end = p.status === "done" || p.status === "stopped" ? Date.parse(p.updatedAt) : now;

  return {
    manager: term
      ? {
          state: term.state as string,
          status: statusOf(term) as string | null,
          message: (term.status?.msg as string) ?? null,
          startedAt: term.created_ms ? new Date(term.created_ms).toISOString() : null,
          uptimeSeconds: term.state === "live" && term.created_ms ? Math.round((now - term.created_ms) / 1000) : null,
        }
      : null,
    // Newest first, across this session and the previous one, so a restart doesn't blank the feed.
    actions: [...(latest?.actions ?? []), ...(parsed.at(-2)?.actions ?? [])].slice(0, MAX_ACTIONS),
    agents,
    stats: {
      projectSeconds: Math.round((end - Date.parse(p.createdAt)) / 1000),
      sessions: transcripts.length,
      // Wall-clock span of each manager session, summed: how long it has actually been at work.
      managerSeconds: parsed.reduce((a, t) => a + t.activeSeconds, 0),
      toolCalls: parsed.reduce((a, t) => a + t.toolCalls, 0),
      claudeTokens: sum((r) => r.input + r.output + r.cacheRead + r.cacheWrite),
      claudeOutput: sum((r) => r.output),
      workerRuns: runs.length,
      workersActive: agents.filter((a) => a.kind === "worker").length,
      reviewersActive: agents.filter((a) => a.kind === "reviewer").length,
      runsFinished: runs.filter((r) => r.status === "finished").length,
      runsDiscarded: runs.filter((r) => r.status === "discarded").length,
      reviews: verdicts.length,
      reviewsAccepted: verdicts.filter((v) => v === "ACCEPT").length,
      workerSpend: Math.round(cost * 1e4) / 1e4,
      questionsAsked: items.length,
      questionsWaiting: items.filter((i) => i.status === "pending").length,
      yourMessages,
    },
  };
}

const RUN_NAME = /^[a-z][a-z0-9_-]{0,27}$/;
const MAX_DOC = 40_000;

function readDoc(file: string): string | null {
  if (!existsSync(file)) return null;
  const text = readFileSync(file, "utf8");
  return text.length > MAX_DOC ? `${text.slice(0, MAX_DOC)}\n\n… (truncated)` : text;
}

/**
 * One task's detail window: the task, its activity, and each of its worker runs with the worker's
 * report and the reviewer's review. Only runs the task lists, whose run.json names this project and
 * task, are read.
 */
export function taskDetail(desk: Desk, projects: Projects, id: number, seq: number) {
  if (!projects.get(id)) return null;
  let task;
  try {
    task = projects.task(id, seq);
  } catch {
    return null;
  }
  const runsDir = join(desk.dir, "runs");
  const runs = task.runs
    .filter((name) => RUN_NAME.test(name))
    .flatMap((name) => {
      const dir = join(runsDir, name);
      let run;
      try {
        run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
      } catch {
        return [];
      }
      if (run.project !== id || run.taskSeq !== seq) return [];
      const usd = run.cost?.usd ?? (run.status === "running" ? files(join(dir, "sessions")).flatMap(piUsage).reduce((s, u) => s + u.usd, 0) : null);
      return [
        {
          name,
          template: run.template,
          status: run.status,
          startedAt: run.startedAt,
          finishedAt: run.finishedAt ?? null,
          reviews: run.reviews ?? 0,
          costUsd: usd,
          diffstat: run.diffstat ?? null,
          report: readDoc(join(dir, "report.md")),
          review: readDoc(join(dir, "review.md")),
        },
      ];
    });
  const events = projects.events(id, 1000).filter((e) => e.taskId === task.id);
  return { task, runs, events };
}
