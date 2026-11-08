import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Desk } from "./db.ts";
import type { Projects } from "./projects.ts";

/**
 * Dashboard metrics, computed from what's already on disk:
 * - OpenRouter spend: pi session logs in runs/<name>/sessions (every assistant message has usage and cost).
 * - Claude tokens: Claude Code transcripts in ~/.claude/projects for managers and desk-opus workers.
 * - Projects, tasks, review verdicts, queue: desk.db.
 * - What's running: hc ls.
 */

export interface UsageRow {
  /** Local calendar day, YYYY-MM-DD. */
  day: string;
  usd: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  model: string;
}

const DAY_MS = 86_400_000;

export function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// Parsed files, keyed by path, reused while size and mtime are unchanged.
const cache = new Map<string, { key: string; rows: UsageRow[] }>();

function cached(file: string, parse: (text: string) => UsageRow[]): UsageRow[] {
  const st = statSync(file);
  const key = `${st.size}:${st.mtimeMs}`;
  const hit = cache.get(file);
  if (hit?.key === key) return hit.rows;
  const rows = parse(readFileSync(file, "utf8"));
  cache.set(file, { key, rows });
  return rows;
}

function jsonl(text: string): any[] {
  const out: any[] = [];
  for (const line of text.split("\n")) {
    if (!line.includes('"usage"')) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // a line still being written
    }
  }
  return out;
}

/** Usage from one pi session file. */
export function piUsage(file: string): UsageRow[] {
  return cached(file, (text) =>
    jsonl(text)
      .filter((e) => e.message?.usage && e.message.role === "assistant")
      .map((e) => {
        const u = e.message.usage;
        const ms = typeof e.message.timestamp === "number" ? e.message.timestamp : Date.parse(e.timestamp);
        return {
          day: localDay(ms),
          usd: u.cost?.total ?? 0,
          input: u.input ?? 0,
          output: u.output ?? 0,
          cacheRead: u.cacheRead ?? 0,
          cacheWrite: u.cacheWrite ?? 0,
          model: String(e.message.model ?? "unknown"),
        };
      }),
  );
}

/**
 * Usage from one Claude Code transcript. A response split over several lines repeats the same
 * usage, so each message id counts once. There's no price here: it runs on the Claude plan.
 */
export function claudeUsage(file: string): UsageRow[] {
  return cached(file, (text) => {
    const seen = new Set<string>();
    const rows: UsageRow[] = [];
    for (const e of jsonl(text)) {
      const m = e.message;
      if (e.type !== "assistant" || !m?.usage) continue;
      const id = m.id ?? e.uuid;
      if (seen.has(id)) continue;
      seen.add(id);
      rows.push({
        day: localDay(Date.parse(e.timestamp)),
        usd: 0,
        input: m.usage.input_tokens ?? 0,
        output: m.usage.output_tokens ?? 0,
        cacheRead: m.usage.cache_read_input_tokens ?? 0,
        cacheWrite: m.usage.cache_creation_input_tokens ?? 0,
        model: String(m.model ?? "claude"),
      });
    }
    return rows;
  });
}

/** Claude Code names a transcript folder after the cwd, with every non-alphanumeric character as "-". */
export function claudeProjectDir(cwd: string, claudeHome = join(homedir(), ".claude")): string {
  return join(claudeHome, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
}

export function files(dir: string, ext = ".jsonl"): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(ext))
    .map((f) => join(dir, f));
}

const sum = (rows: UsageRow[], f: (r: UsageRow) => number) => rows.reduce((a, r) => a + f(r), 0);
const tokens = (r: UsageRow) => r.input + r.output + r.cacheRead + r.cacheWrite;
const round = (n: number, d = 4) => Math.round(n * 10 ** d) / 10 ** d;

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

interface RunInfo {
  name: string;
  template: string;
  project?: number;
  status: string;
  startedAt: string;
  finishedAt?: string;
}

function liveTerminals(): any[] {
  try {
    const out = execFileSync(process.env.AGENT_DESK_HC ?? "hc", ["ls", "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return JSON.parse(out).terminals ?? [];
  } catch {
    return [];
  }
}

export function dashboard(desk: Desk, projects: Projects, opts: { now?: number; days?: number; claudeHome?: string } = {}) {
  const now = opts.now ?? Date.now();
  const days = opts.days ?? 30;
  const today = localDay(now);
  const since = (n: number) => localDay(now - (n - 1) * DAY_MS);

  // --- OpenRouter spend, per run
  const runsDir = join(desk.dir, "runs");
  const runs: (RunInfo & { usage: UsageRow[] })[] = [];
  for (const name of existsSync(runsDir) ? readdirSync(runsDir) : []) {
    const file = join(runsDir, name, "run.json");
    if (!existsSync(file)) continue;
    try {
      const r = JSON.parse(readFileSync(file, "utf8"));
      const usage = files(join(runsDir, name, "sessions")).flatMap(piUsage);
      runs.push({ name, template: r.template, project: r.project, status: r.status, startedAt: r.startedAt, finishedAt: r.finishedAt, usage });
    } catch {
      // half-written run.json
    }
  }
  const all = runs.flatMap((r) => r.usage);
  const inRange = (rows: UsageRow[], n: number) => rows.filter((r) => r.day >= since(n));

  const daily: { day: string; usd: number }[] = [];
  for (let i = days - 1; i >= 0; i--) {
    const day = localDay(now - i * DAY_MS);
    daily.push({ day, usd: round(sum(all.filter((r) => r.day === day), (r) => r.usd)) });
  }

  const group = <K extends string | number>(rows: { key: K; usd: number; tokens: number }[]) => {
    const m = new Map<K, { usd: number; tokens: number; count: number }>();
    for (const r of rows) {
      const g = m.get(r.key) ?? { usd: 0, tokens: 0, count: 0 };
      g.usd += r.usd;
      g.tokens += r.tokens;
      g.count++;
      m.set(r.key, g);
    }
    return [...m.entries()].map(([key, g]) => ({ key, usd: round(g.usd), tokens: g.tokens, count: g.count })).sort((a, b) => b.usd - a.usd);
  };
  const recent = runs.map((r) => ({ ...r, usage: inRange(r.usage, days) }));
  const byModel = group(recent.flatMap((r) => r.usage.map((u) => ({ key: u.model, usd: u.usd, tokens: tokens(u) }))));
  const byTemplate = group(recent.filter((r) => r.usage.length).map((r) => ({ key: r.template, usd: sum(r.usage, (u) => u.usd), tokens: sum(r.usage, tokens) })));
  const titles = new Map(projects.list().map((p) => [p.id, p.title]));
  const byProject = group(
    recent.filter((r) => r.usage.length).map((r) => ({ key: r.project ?? 0, usd: sum(r.usage, (u) => u.usd), tokens: sum(r.usage, tokens) })),
  ).map((g) => ({ ...g, title: g.key ? (titles.get(g.key as number) ?? `Project ${g.key}`) : "Not in a project" }));

  // --- Claude tokens: managers (projects/<id>) and desk-opus workers (runs/<name>/wt)
  const claudeHome = opts.claudeHome ?? join(homedir(), ".claude");
  const managerRows = projects.list().map((p) => ({
    id: p.id,
    title: p.title,
    rows: files(claudeProjectDir(join(desk.dir, "projects", String(p.id)), claudeHome)).flatMap(claudeUsage),
  }));
  const opusRows = runs
    .filter((r) => r.template === "desk-opus")
    .flatMap((r) => files(claudeProjectDir(join(runsDir, r.name, "wt"), claudeHome)).flatMap(claudeUsage));
  const claudeAll = [...managerRows.flatMap((m) => m.rows), ...opusRows];
  const claudeTokens = (rows: UsageRow[]) => ({
    input: sum(rows, (r) => r.input),
    output: sum(rows, (r) => r.output),
    cacheRead: sum(rows, (r) => r.cacheRead),
    cacheWrite: sum(rows, (r) => r.cacheWrite),
    total: sum(rows, tokens),
  });

  // --- Projects and tasks
  const plist = projects.list();
  const byStatus = (xs: { status: string }[]) => xs.reduce<Record<string, number>>((a, x) => ((a[x.status] = (a[x.status] ?? 0) + 1), a), {});
  const allTasks = plist.flatMap((p) => projects.tasks(p.id));
  const doneTasks = allTasks.filter((t) => t.status === "done");

  // First review verdict of each run, from the events worker.ts writes: "review 1 of <name>: ACCEPT".
  const verdicts = desk.db
    .prepare("SELECT text FROM events WHERE actor = 'reviewer' AND text LIKE 'review % of %: %'")
    .all() as { text: string }[];
  const firstVerdicts = new Map<string, string>();
  const reviewRounds = new Map<string, number>();
  for (const { text } of verdicts) {
    const m = text.match(/^review (\d+) of (\S+): (ACCEPT|CHANGES|UNCLEAR)$/);
    if (!m) continue;
    const [, round, name, verdict] = m;
    if (round === "1") firstVerdicts.set(name, verdict);
    reviewRounds.set(name, Math.max(reviewRounds.get(name) ?? 0, Number(round)));
  }
  const reviewed = [...firstVerdicts.values()];

  const runMinutes = runs
    .filter((r) => r.finishedAt && r.status === "finished")
    .map((r) => (Date.parse(r.finishedAt!) - Date.parse(r.startedAt)) / 60_000);

  // --- Queue
  const q = (sql: string, ...args: (string | number)[]) => desk.db.prepare(sql).all(...args) as Record<string, any>[];
  const pending = q("SELECT kind, priority, created_at FROM items WHERE status = 'pending'");
  const answered = q(
    "SELECT created_at, answered_at FROM items WHERE status = 'answered' AND answered_at >= ?",
    new Date(now - days * DAY_MS).toISOString(),
  );
  const responseMinutes = answered.map((r) => (Date.parse(r.answered_at) - Date.parse(r.created_at)) / 60_000);
  const stats = desk.stats();

  // --- What's running
  const terms = liveTerminals().filter((t) => t.state === "live");
  const kindOf = (name: string) =>
    /^pm-\d+$/.test(name) ? "manager" : /-rv$/.test(name) ? "reviewer" : /^lead-/.test(name) ? "lead" : runs.some((r) => r.name === name) ? "worker" : "other";
  const live = terms
    .filter((t) => t.name)
    .map((t) => {
      const kind = kindOf(t.name);
      const runName = kind === "reviewer" ? t.name.replace(/-rv$/, "") : t.name;
      const run = runs.find((r) => r.name === runName);
      const pid = kind === "manager" ? Number(t.name.slice(3)) : run?.project;
      return {
        name: t.name as string,
        kind,
        status: (typeof t.status === "string" ? t.status : t.status?.state) ?? null,
        template: t.template ?? run?.template ?? null,
        project: pid ? { id: pid, title: titles.get(pid) ?? `Project ${pid}` } : null,
      };
    })
    .sort((a, b) => ["manager", "lead", "worker", "reviewer", "other"].indexOf(a.kind) - ["manager", "lead", "worker", "reviewer", "other"].indexOf(b.kind));

  const activity = (
    desk.db
      .prepare("SELECT e.project_id, e.actor, e.text, e.at, p.title FROM events e JOIN projects p ON p.id = e.project_id ORDER BY e.id DESC LIMIT 20")
      .all() as Record<string, any>[]
  ).map((e) => ({ projectId: e.project_id, project: e.title, actor: e.actor, text: e.text, at: e.at }));

  return {
    generatedAt: new Date(now).toISOString(),
    days,
    spend: {
      today: round(sum(all.filter((r) => r.day === today), (r) => r.usd)),
      d7: round(sum(inRange(all, 7), (r) => r.usd)),
      d30: round(sum(inRange(all, 30), (r) => r.usd)),
      total: round(sum(all, (r) => r.usd)),
      tokens30: sum(inRange(all, 30), tokens),
      daily,
      byModel: byModel.map((g) => ({ model: g.key, usd: g.usd, tokens: g.tokens })),
      byTemplate: byTemplate.map((g) => ({ template: g.key, usd: g.usd, runs: g.count })),
      byProject: byProject.map((g) => ({ id: g.key || null, title: g.title, usd: g.usd })),
    },
    claude: {
      d7: claudeTokens(inRange(claudeAll, 7)),
      d30: claudeTokens(inRange(claudeAll, 30)),
      byProject: managerRows
        .map((m) => ({ id: m.id, title: m.title, tokens: sum(inRange(m.rows, days), tokens) }))
        .filter((m) => m.tokens)
        .sort((a, b) => b.tokens - a.tokens),
      opusWorkers: sum(inRange(opusRows, days), tokens),
    },
    projects: { total: plist.length, byStatus: byStatus(plist) },
    tasks: {
      total: allTasks.length,
      byStatus: byStatus(allTasks),
      avgAttempts: doneTasks.length ? round(doneTasks.reduce((a, t) => a + Math.max(1, t.attempts), 0) / doneTasks.length, 2) : null,
      reviewed: reviewed.length,
      firstPassAccepted: reviewed.filter((v) => v === "ACCEPT").length,
      avgReviewRounds: reviewRounds.size ? round([...reviewRounds.values()].reduce((a, b) => a + b, 0) / reviewRounds.size, 2) : null,
      medianRunMinutes: median(runMinutes) === null ? null : round(median(runMinutes)!, 1),
      runs: runs.length,
    },
    queue: {
      pending: pending.length,
      byKind: byStatus(pending.map((p) => ({ status: p.kind }))),
      urgent: pending.filter((p) => p.priority <= 2).length,
      oldestPendingAt: pending.map((p) => p.created_at).sort()[0] ?? null,
      answered: answered.length,
      answeredToday: stats.answeredToday,
      medianResponseMinutes: median(responseMinutes) === null ? null : round(median(responseMinutes)!, 1),
      predictions: stats.predictions,
    },
    live,
    activity,
  };
}
