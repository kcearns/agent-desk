import { DatabaseSync } from "node:sqlite";
import { copyFileSync, mkdirSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { homedir } from "node:os";

export const KINDS = ["review", "decision", "idea"] as const;
export type Kind = (typeof KINDS)[number];

export const ACTIONS = ["approve", "reject", "changes", "choose", "dismiss"] as const;
export type Action = (typeof ACTIONS)[number];

export type Status = "pending" | "answered" | "withdrawn";

export interface Link {
  label: string;
  url: string;
}

export interface Artifact {
  type: "image" | "video" | "file";
  /** File name inside the item's artifact directory. */
  name: string;
}

export interface Item {
  id: number;
  lead: string;
  kind: Kind;
  /** 1 = urgent … 4 = whenever. */
  priority: number;
  title: string;
  summary: string;
  options: string[];
  recommendation: string | null;
  confidence: number | null;
  links: Link[];
  artifacts: Artifact[];
  status: Status;
  createdAt: string;
  answeredAt: string | null;
  answer: { action: Action; choice: string | null; comment: string | null } | null;
  acknowledgedAt: string | null;
}

export interface NewItem {
  lead: string;
  kind: Kind;
  priority?: number;
  title: string;
  summary: string;
  options?: string[];
  recommendation?: string;
  confidence?: number;
  links?: Link[];
  /** Local file paths. They are copied into the desk's own artifact store. */
  screenshots?: string[];
  video?: string;
  files?: string[];
}

export interface Answer {
  action: Action;
  choice?: string;
  comment?: string;
}

export function dataDir(): string {
  return process.env.AGENT_DESK_DIR ?? join(homedir(), ".agent-desk");
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS items (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  lead            TEXT    NOT NULL,
  kind            TEXT    NOT NULL CHECK (kind IN ('review','decision','idea')),
  priority        INTEGER NOT NULL DEFAULT 3 CHECK (priority BETWEEN 1 AND 4),
  title           TEXT    NOT NULL,
  summary         TEXT    NOT NULL,
  options         TEXT    NOT NULL DEFAULT '[]',
  recommendation  TEXT,
  confidence      REAL,
  links           TEXT    NOT NULL DEFAULT '[]',
  artifacts       TEXT    NOT NULL DEFAULT '[]',
  status          TEXT    NOT NULL DEFAULT 'pending',
  created_at      TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  answered_at     TEXT,
  answer_action   TEXT,
  answer_choice   TEXT,
  answer_comment  TEXT,
  acknowledged_at TEXT
);
CREATE INDEX IF NOT EXISTS items_queue ON items (status, priority, created_at);
CREATE INDEX IF NOT EXISTS items_lead  ON items (lead, status);

-- Append-only log of every answer: the raw material the "brain" learns from.
CREATE TABLE IF NOT EXISTS decisions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id        INTEGER NOT NULL REFERENCES items(id),
  lead           TEXT    NOT NULL,
  kind           TEXT    NOT NULL,
  title          TEXT    NOT NULL,
  summary        TEXT    NOT NULL,
  action         TEXT    NOT NULL,
  choice         TEXT,
  comment        TEXT,
  recommendation TEXT,
  confidence     REAL,
  matched        INTEGER,            -- 1/0 when the agent made a recommendation, else NULL
  created_at     TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
`;

type Row = Record<string, string | number | null>;

function toItem(r: Row): Item {
  return {
    id: r.id as number,
    lead: r.lead as string,
    kind: r.kind as Kind,
    priority: r.priority as number,
    title: r.title as string,
    summary: r.summary as string,
    options: JSON.parse(r.options as string),
    recommendation: r.recommendation as string | null,
    confidence: r.confidence as number | null,
    links: JSON.parse(r.links as string),
    artifacts: JSON.parse(r.artifacts as string),
    status: r.status as Status,
    createdAt: r.created_at as string,
    answeredAt: r.answered_at as string | null,
    answer: r.answer_action
      ? {
          action: r.answer_action as Action,
          choice: r.answer_choice as string | null,
          comment: r.answer_comment as string | null,
        }
      : null,
    acknowledgedAt: r.acknowledged_at as string | null,
  };
}

const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const VIDEO_EXT = new Set([".webm", ".mp4", ".mov"]);
const MAX_ARTIFACT_BYTES = 200 * 1024 * 1024;

/** Artifact names are generated here, never taken from callers, so they are safe to serve. */
function safeName(index: number, src: string): string {
  const ext = extname(src).toLowerCase().replace(/[^a-z0-9.]/g, "").slice(0, 8);
  const stem = basename(src, extname(src)).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40) || "file";
  return `${String(index).padStart(2, "0")}-${stem}${ext}`;
}

export class Desk {
  readonly db: DatabaseSync;
  readonly dir: string;

  constructor(dir = dataDir()) {
    this.dir = dir;
    mkdirSync(join(dir, "artifacts"), { recursive: true });
    this.db = new DatabaseSync(join(dir, "desk.db"));
    // The MCP server (one per agent) and the web server share this file.
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA);
  }

  artifactPath(itemId: number, name: string): string {
    return join(this.dir, "artifacts", String(itemId), name);
  }

  add(input: NewItem): Item {
    if (!KINDS.includes(input.kind)) throw new Error(`unknown kind: ${input.kind}`);
    if (input.kind === "decision" && (input.options?.length ?? 0) < 2) {
      throw new Error("a decision needs at least two options");
    }
    if (input.recommendation && input.kind === "decision" && !input.options!.includes(input.recommendation)) {
      throw new Error("recommendation must be one of the options");
    }
    const stmt = this.db.prepare(
      `INSERT INTO items (lead, kind, priority, title, summary, options, recommendation, confidence, links)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    );
    const { id } = stmt.get(
      input.lead,
      input.kind,
      Math.min(4, Math.max(1, Math.round(input.priority ?? 3))),
      input.title,
      input.summary,
      JSON.stringify(input.options ?? []),
      input.recommendation ?? null,
      input.confidence ?? null,
      JSON.stringify(input.links ?? []),
    ) as { id: number };

    const sources: { path: string; type?: Artifact["type"] }[] = [
      ...(input.screenshots ?? []).map((path) => ({ path, type: "image" as const })),
      ...(input.video ? [{ path: input.video, type: "video" as const }] : []),
      ...(input.files ?? []).map((path) => ({ path })),
    ];
    if (sources.length) {
      const artifacts: Artifact[] = [];
      mkdirSync(join(this.dir, "artifacts", String(id)), { recursive: true });
      sources.forEach((s, i) => {
        if (statSync(s.path).size > MAX_ARTIFACT_BYTES) throw new Error(`artifact too large: ${s.path}`);
        const name = safeName(i, s.path);
        copyFileSync(s.path, this.artifactPath(id, name));
        const ext = extname(name);
        const type = s.type ?? (IMAGE_EXT.has(ext) ? "image" : VIDEO_EXT.has(ext) ? "video" : "file");
        artifacts.push({ type, name });
      });
      this.db.prepare("UPDATE items SET artifacts = ? WHERE id = ?").run(JSON.stringify(artifacts), id);
    }
    return this.get(id)!;
  }

  get(id: number): Item | null {
    const r = this.db.prepare("SELECT * FROM items WHERE id = ?").get(id) as Row | undefined;
    return r ? toItem(r) : null;
  }

  /** The queue: most urgent first, then oldest first. */
  pending(): Item[] {
    return (
      this.db
        .prepare("SELECT * FROM items WHERE status = 'pending' ORDER BY priority, created_at, id")
        .all() as Row[]
    ).map(toItem);
  }

  recent(limit = 50): Item[] {
    return (
      this.db
        .prepare("SELECT * FROM items WHERE status != 'pending' ORDER BY COALESCE(answered_at, created_at) DESC LIMIT ?")
        .all(limit) as Row[]
    ).map(toItem);
  }

  answer(id: number, a: Answer): Item {
    const item = this.get(id);
    if (!item) throw new Error(`no item ${id}`);
    if (item.status !== "pending") throw new Error(`item ${id} is already ${item.status}`);
    if (!ACTIONS.includes(a.action)) throw new Error(`unknown action: ${a.action}`);
    if (a.action === "choose") {
      if (item.kind !== "decision") throw new Error("only decisions take a choice");
      if (!a.choice || !item.options.includes(a.choice)) throw new Error("choice must be one of the options");
    }
    if (a.action === "changes" && !a.comment?.trim()) throw new Error("say what to change");

    const choice = a.action === "choose" ? a.choice! : null;
    const comment = a.comment?.trim() || null;
    // Did the agent predict this? Decisions compare the option; reviews compare approve/reject.
    const outcome = item.kind === "decision" ? choice : a.action;
    const matched =
      item.recommendation && a.action !== "dismiss" ? Number(outcome === item.recommendation) : null;

    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          `UPDATE items SET status = 'answered', answered_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
             answer_action = ?, answer_choice = ?, answer_comment = ? WHERE id = ?`,
        )
        .run(a.action, choice, comment, id);
      this.db
        .prepare(
          `INSERT INTO decisions (item_id, lead, kind, title, summary, action, choice, comment, recommendation, confidence, matched)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, item.lead, item.kind, item.title, item.summary, a.action, choice, comment,
             item.recommendation, item.confidence, matched);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return this.get(id)!;
  }

  withdraw(id: number, lead: string, reason: string): Item {
    const item = this.get(id);
    if (!item || item.lead !== lead) throw new Error(`no item ${id} for lead ${lead}`);
    if (item.status !== "pending") throw new Error(`item ${id} is already ${item.status}`);
    this.db
      .prepare(
        `UPDATE items SET status = 'withdrawn', answered_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
           answer_comment = ? WHERE id = ?`,
      )
      .run(`withdrawn: ${reason}`, id);
    return this.get(id)!;
  }

  /** Answers a lead hasn't picked up yet. Marks them picked up. */
  collectAnswers(lead: string): Item[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM items WHERE lead = ? AND status = 'answered' AND acknowledged_at IS NULL ORDER BY answered_at",
      )
      .all(lead) as Row[];
    if (rows.length) {
      this.db
        .prepare(
          `UPDATE items SET acknowledged_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
           WHERE lead = ? AND status = 'answered' AND acknowledged_at IS NULL`,
        )
        .run(lead);
    }
    return rows.map(toItem);
  }

  stats() {
    const q = (sql: string) => this.db.prepare(sql).get() as Row;
    const pending = q("SELECT COUNT(*) AS n FROM items WHERE status = 'pending'").n as number;
    const today = q(
      "SELECT COUNT(*) AS n FROM decisions WHERE created_at >= strftime('%Y-%m-%dT00:00:00Z','now')",
    ).n as number;
    const pred = q(
      `SELECT COUNT(matched) AS total, COALESCE(SUM(matched),0) AS hits FROM
         (SELECT matched FROM decisions WHERE matched IS NOT NULL ORDER BY id DESC LIMIT 100)`,
    );
    return {
      pending,
      answeredToday: today,
      predictions: { total: pred.total as number, matched: pred.hits as number },
    };
  }
}
