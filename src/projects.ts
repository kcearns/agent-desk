import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { Desk } from "./db.ts";

/**
 * Projects: a task you hand over ("build me X"), a manager agent that plans it into tasks,
 * workers that do the tasks, reviewers that check them, and a board that shows all of it.
 */

export const PROJECT_STATUSES = ["planning", "running", "needs_you", "done", "stopped"] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

export const TASK_STATUSES = ["todo", "running", "review", "done", "failed", "blocked"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export interface Project {
  id: number;
  title: string;
  brief: string;
  /** Where the manager works: a new repo, or a worktree of an existing one. */
  workdir: string;
  /** The existing repo this project branches from, if any. */
  sourceRepo: string | null;
  branch: string;
  status: ProjectStatus;
  costUsd: number;
  createdAt: string;
  updatedAt: string;
}

export interface Task {
  id: number;
  projectId: number;
  seq: number;
  title: string;
  brief: string;
  verify: string;
  dependsOn: number[];
  template: string | null;
  status: TaskStatus;
  runs: string[];
  attempts: number;
  note: string | null;
  costUsd: number;
  updatedAt: string;
}

export interface ProjectEvent {
  id: number;
  projectId: number;
  taskId: number | null;
  actor: string;
  text: string;
  at: string;
}

export interface NewTask {
  title: string;
  brief: string;
  verify: string;
  /** Sequence numbers (1-based, within the project) of tasks this one needs first. */
  dependsOn?: number[];
  template?: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  title       TEXT NOT NULL,
  brief       TEXT NOT NULL,
  workdir     TEXT NOT NULL,
  source_repo TEXT,
  branch      TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'planning',
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS tasks (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id  INTEGER NOT NULL REFERENCES projects(id),
  seq         INTEGER NOT NULL,
  title       TEXT NOT NULL,
  brief       TEXT NOT NULL,
  verify      TEXT NOT NULL,
  depends_on  TEXT NOT NULL DEFAULT '[]',
  template    TEXT,
  status      TEXT NOT NULL DEFAULT 'todo',
  runs        TEXT NOT NULL DEFAULT '[]',
  attempts    INTEGER NOT NULL DEFAULT 0,
  note        TEXT,
  cost_usd    REAL NOT NULL DEFAULT 0,
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (project_id, seq)
);
CREATE TABLE IF NOT EXISTS events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id  INTEGER NOT NULL REFERENCES projects(id),
  task_id     INTEGER,
  actor       TEXT NOT NULL,
  text        TEXT NOT NULL,
  at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS events_project ON events (project_id, id);
`;

type Row = Record<string, string | number | null>;
const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";

export const projectLead = (id: number) => `project-${id}`;
export const managerName = (id: number) => `pm-${id}`;

export function projectsRoot(): string {
  return process.env.AGENT_DESK_PROJECTS ?? join(homedir(), "repos", "desk-projects");
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "project";
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export class Projects {
  readonly desk: Desk;

  constructor(desk: Desk) {
    this.desk = desk;
    desk.db.exec(SCHEMA);
  }

  private get db() {
    return this.desk.db;
  }

  /** Create the project and its working directory. A new folder unless `repo` names an existing one. */
  create(input: { title: string; brief: string; repo?: string }): Project {
    const title = input.title.trim();
    const brief = input.brief.trim();
    if (title.length < 3 || title.length > 120) throw new Error("title must be 3–120 characters");
    if (brief.length < 10 || brief.length > 20000) throw new Error("describe the project in 10–20000 characters");

    const { id } = this.db
      .prepare("INSERT INTO projects (title, brief, workdir, branch) VALUES (?, ?, '', '') RETURNING id")
      .get(title, brief) as { id: number };
    try {
      let workdir: string;
      let branch: string;
      let source: string | null = null;
      if (input.repo?.trim()) {
        source = git(resolve(input.repo.trim().replace(/^~(?=\/|$)/, homedir())), "rev-parse", "--show-toplevel");
        branch = `project/${id}-${slug(title)}`;
        workdir = join(this.desk.dir, "projects", String(id), "wt");
        mkdirSync(join(this.desk.dir, "projects", String(id)), { recursive: true });
        git(source, "worktree", "add", "-b", branch, workdir, "HEAD");
      } else {
        workdir = join(projectsRoot(), `${id}-${slug(title)}`);
        if (existsSync(workdir)) throw new Error(`${workdir} already exists`);
        mkdirSync(workdir, { recursive: true });
        branch = "main";
        git(workdir, "init", "-q", "-b", "main");
        // Worktrees need a commit to branch from.
        git(workdir, "-c", "user.name=agent-desk", "-c", "user.email=agent-desk@invalid", "commit", "-q", "--allow-empty", "-m", `Start: ${title}`);
      }
      this.db.prepare("UPDATE projects SET workdir = ?, branch = ?, source_repo = ? WHERE id = ?").run(workdir, branch, source, id);
    } catch (e) {
      this.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
      throw e;
    }
    this.log(id, null, "you", `Started the project: ${title}`);
    return this.get(id)!;
  }

  get(id: number): Project | null {
    const r = this.db
      .prepare(
        `SELECT p.*, COALESCE((SELECT SUM(cost_usd) FROM tasks t WHERE t.project_id = p.id), 0) AS cost
         FROM projects p WHERE id = ?`,
      )
      .get(id) as Row | undefined;
    return r ? toProject(r) : null;
  }

  list(): Project[] {
    return (
      this.db
        .prepare(
          `SELECT p.*, COALESCE((SELECT SUM(cost_usd) FROM tasks t WHERE t.project_id = p.id), 0) AS cost
           FROM projects p ORDER BY (status IN ('done','stopped')), updated_at DESC`,
        )
        .all() as Row[]
    ).map(toProject);
  }

  setStatus(id: number, status: ProjectStatus) {
    if (!PROJECT_STATUSES.includes(status)) throw new Error(`unknown status ${status}`);
    this.db.prepare(`UPDATE projects SET status = ?, updated_at = ${NOW} WHERE id = ?`).run(status, id);
  }

  tasks(projectId: number): Task[] {
    return (this.db.prepare("SELECT * FROM tasks WHERE project_id = ? ORDER BY seq").all(projectId) as Row[]).map(toTask);
  }

  task(projectId: number, seq: number): Task {
    const r = this.db.prepare("SELECT * FROM tasks WHERE project_id = ? AND seq = ?").get(projectId, seq) as Row | undefined;
    if (!r) throw new Error(`project ${projectId} has no task ${seq}`);
    return toTask(r);
  }

  /** Append tasks to the plan. Returns them with their sequence numbers. */
  addTasks(projectId: number, input: NewTask[]): Task[] {
    if (!this.get(projectId)) throw new Error(`no project ${projectId}`);
    const start = (this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM tasks WHERE project_id = ?").get(projectId) as Row).n as number;
    const stmt = this.db.prepare(
      "INSERT INTO tasks (project_id, seq, title, brief, verify, depends_on, template) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    this.db.exec("BEGIN");
    try {
      input.forEach((t, i) => {
        const seq = start + i + 1;
        for (const d of t.dependsOn ?? []) {
          if (d < 1 || d >= seq) throw new Error(`task ${seq} can only depend on earlier tasks (got ${d})`);
        }
        stmt.run(projectId, seq, t.title, t.brief, t.verify, JSON.stringify(t.dependsOn ?? []), t.template ?? null);
      });
      this.db.prepare(`UPDATE projects SET updated_at = ${NOW} WHERE id = ?`).run(projectId);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return this.tasks(projectId).filter((t) => t.seq > start);
  }

  updateTask(projectId: number, seq: number, u: { status?: TaskStatus; note?: string; run?: string; template?: string }): Task {
    const t = this.task(projectId, seq);
    if (u.status && !TASK_STATUSES.includes(u.status)) throw new Error(`unknown task status ${u.status}`);
    const runs = u.run && !t.runs.includes(u.run) ? [...t.runs, u.run] : t.runs;
    this.db
      .prepare(
        `UPDATE tasks SET status = ?, note = ?, runs = ?, template = ?, attempts = ?, updated_at = ${NOW} WHERE id = ?`,
      )
      .run(
        u.status ?? t.status,
        u.note ?? t.note,
        JSON.stringify(runs),
        u.template ?? t.template,
        t.attempts + (u.run && !t.runs.includes(u.run) ? 1 : 0),
        t.id,
      );
    this.db.prepare(`UPDATE projects SET updated_at = ${NOW} WHERE id = ?`).run(projectId);
    return this.task(projectId, seq);
  }

  addCost(projectId: number, seq: number, usd: number) {
    this.db.prepare("UPDATE tasks SET cost_usd = cost_usd + ? WHERE project_id = ? AND seq = ?").run(usd, projectId, seq);
  }

  log(projectId: number, taskSeq: number | null, actor: string, text: string) {
    const taskId = taskSeq ? this.task(projectId, taskSeq).id : null;
    this.db.prepare("INSERT INTO events (project_id, task_id, actor, text) VALUES (?, ?, ?, ?)").run(projectId, taskId, actor, text.slice(0, 4000));
    this.db.prepare(`UPDATE projects SET updated_at = ${NOW} WHERE id = ?`).run(projectId);
  }

  events(projectId: number, limit = 200): ProjectEvent[] {
    return (
      this.db.prepare("SELECT * FROM events WHERE project_id = ? ORDER BY id DESC LIMIT ?").all(projectId, limit) as Row[]
    ).map((r) => ({
      id: r.id as number,
      projectId: r.project_id as number,
      taskId: r.task_id as number | null,
      actor: r.actor as string,
      text: r.text as string,
      at: r.at as string,
    }));
  }
}

function toProject(r: Row): Project {
  return {
    id: r.id as number,
    title: r.title as string,
    brief: r.brief as string,
    workdir: r.workdir as string,
    sourceRepo: r.source_repo as string | null,
    branch: r.branch as string,
    status: r.status as ProjectStatus,
    costUsd: Math.round(((r.cost as number) ?? 0) * 1e5) / 1e5,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

function toTask(r: Row): Task {
  return {
    id: r.id as number,
    projectId: r.project_id as number,
    seq: r.seq as number,
    title: r.title as string,
    brief: r.brief as string,
    verify: r.verify as string,
    dependsOn: JSON.parse(r.depends_on as string),
    template: r.template as string | null,
    status: r.status as TaskStatus,
    runs: JSON.parse(r.runs as string),
    attempts: r.attempts as number,
    note: r.note as string | null,
    costUsd: Math.round((r.cost_usd as number) * 1e5) / 1e5,
    updatedAt: r.updated_at as string,
  };
}
