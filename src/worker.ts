import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Desk } from "./db.ts";
import { Projects } from "./projects.ts";

/**
 * Delegate tasks to worker agents running in hc terminals, each in its own git worktree.
 *
 *   node src/worker.ts start --repo ~/repos/site --template desk-flash "Fix the broken link in …"
 *   hc wait <name>                      # until the worker stops working
 *   node src/worker.ts finish <name>    # commit its work to desk/<name>, report, diff, cost
 *   node src/worker.ts review <name>    # a different model reviews the work in place
 *   hc wait <name>-rv
 *   node src/worker.ts verdict <name>   # ACCEPT or CHANGES, with the review
 *   node src/worker.ts discard <name>   # throw it away
 *   node src/worker.ts ls
 *   node src/worker.ts install-templates
 *
 * Output is JSON, for the lead agent that calls it.
 */

export function deskDir(): string {
  return process.env.AGENT_DESK_DIR ?? join(homedir(), ".agent-desk");
}

export function runsDir(): string {
  const dir = join(deskDir(), "runs");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export interface Run {
  name: string;
  repo: string;
  branch: string;
  base: string;
  template: string;
  task: string;
  terminal: string;
  status: "running" | "finished" | "discarded";
  startedAt: string;
  finishedAt?: string;
  commit?: string | null;
  diffstat?: string;
  cost?: Cost;
  project?: number;
  taskSeq?: number;
  reviews?: number;
}

export interface Cost {
  usd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  models: string[];
}

// 28 so the reviewer's terminal, <name>-rv, still fits hc's 32-character limit.
const NAME = /^[a-z][a-z0-9_-]{0,27}$/;
const HC = process.env.AGENT_DESK_HC ?? "hc";

function sh(cmd: string, args: string[], cwd?: string): string {
  return execFileSync(cmd, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** git that never runs hooks or fsmonitor: the worktree's contents came from a model. */
function git(cwd: string, ...args: string[]): string {
  return sh("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", cwd, ...args]);
}

function hc(...args: string[]): any {
  const out = sh(HC, [...args, "--json"]);
  return out ? JSON.parse(out) : null;
}

/** hc's view of a terminal, or null once it's gone. */
function hcGet(name: string): any {
  try {
    return hc("get", name);
  } catch {
    return null;
  }
}

const runDir = (name: string) => join(runsDir(), name);
const runFile = (name: string) => join(runDir(name), "run.json");

export function loadRun(name: string): Run {
  if (!NAME.test(name) || !existsSync(runFile(name))) throw new Error(`no run named ${name}`);
  return JSON.parse(readFileSync(runFile(name), "utf8"));
}

function saveRun(run: Run) {
  writeFileSync(runFile(run.name), JSON.stringify(run, null, 2) + "\n");
}

export function slugFor(task: string, maxBase = 22): string {
  const words = task.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").slice(0, 4).join("-");
  const base = (/^[a-z]/.test(words) ? words : `task-${words}`).slice(0, maxBase).replace(/-+$/, "");
  return `${base}-${Math.random().toString(16).slice(2, 6)}`;
}

/** Sum token usage and cost from pi session files under the run's sessions dir. */
export function piCost(dir: string): Cost | undefined {
  if (!existsSync(dir)) return undefined;
  const cost: Cost = { usd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, models: [] };
  const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".jsonl"));
  for (const f of files) {
    for (const line of readFileSync(join(dir, f), "utf8").split("\n")) {
      if (!line.includes('"usage"')) continue;
      try {
        const m = JSON.parse(line).message;
        if (!m?.usage) continue;
        cost.usd += m.usage.cost?.total ?? 0;
        cost.inputTokens += m.usage.input ?? 0;
        cost.outputTokens += m.usage.output ?? 0;
        cost.cacheReadTokens += m.usage.cacheRead ?? 0;
        const model = `${m.provider}/${m.model}`;
        if (!cost.models.includes(model)) cost.models.push(model);
      } catch {
        // partial line while the agent is still writing
      }
    }
  }
  cost.usd = Math.round(cost.usd * 1e5) / 1e5;
  return files.length ? cost : undefined;
}

/** Board bookkeeping for runs that belong to a project task. Never fails the run itself. */
function onBoard(run: Run, fn: (p: Projects) => void) {
  if (!run.project || !run.taskSeq) return;
  try {
    fn(new Projects(new Desk(deskDir())));
  } catch (e) {
    console.error(`agent-desk: board update failed: ${(e as Error).message}`);
  }
}

export function start(opts: {
  repo: string;
  task: string;
  template: string;
  base?: string;
  name?: string;
  project?: number;
  taskSeq?: number;
}): Run & { worktree: string; firstMessageSent: boolean } {
  // Board tasks are named after their title: t3-build-the-ui-1a2b. Others after the task text.
  let boardTitle: string | undefined;
  if (opts.project && opts.taskSeq) boardTitle = new Projects(new Desk(deskDir())).task(opts.project, opts.taskSeq).title;
  const name = opts.name ?? (boardTitle ? `t${opts.taskSeq}-${slugFor(boardTitle, 22 - String(opts.taskSeq).length - 2)}` : slugFor(opts.task));
  if (!NAME.test(name)) throw new Error(`name must match ${NAME}`);
  if (existsSync(runDir(name))) throw new Error(`a run named ${name} already exists`);
  const templates: string[] = (hc("templates").templates ?? []).map((t: any) => t.name ?? t);
  if (!templates.includes(opts.template)) {
    throw new Error(`no hc template ${opts.template} (have: ${templates.join(", ") || "none"}). Run: node src/worker.ts install-templates`);
  }
  const repo = git(opts.repo, "rev-parse", "--show-toplevel");
  const base = git(repo, "rev-parse", "--verify", `${opts.base ?? "HEAD"}^{commit}`);
  const branch = `desk/${name}`;
  const dir = runDir(name);
  const worktree = join(dir, "wt");
  mkdirSync(join(dir, "sessions"), { recursive: true });
  git(repo, "worktree", "add", "-b", branch, worktree, base);

  const run: Run = {
    name,
    repo,
    branch,
    base,
    template: opts.template,
    task: opts.task,
    terminal: "",
    status: "running",
    startedAt: new Date().toISOString(),
    ...(opts.project && opts.taskSeq ? { project: opts.project, taskSeq: opts.taskSeq } : {}),
  };
  // Write run.json before launching: the sandbox checks for it.
  saveRun(run);
  const launched = hc("run", "--bg", "--name", name, "--cwd", worktree, "--label", `desk-run=${name}`, opts.template, opts.task);
  run.terminal = launched.address;
  saveRun(run);
  onBoard(run, (p) => {
    p.updateTask(run.project!, run.taskSeq!, { status: "running", run: name, template: opts.template });
    p.log(run.project!, run.taskSeq!, "worker", `${name} (${opts.template}) started`);
  });
  const sent = launched.first_message?.sent !== false;
  return {
    ...run,
    worktree,
    firstMessageSent: sent,
    ...(sent
      ? {}
      : {
          hint:
            `The task was not delivered (${launched.first_message?.reason ?? "unknown"}). Run hc read ${name}. ` +
            "If it's a folder-trust or permission dialog, ask the user; don't accept it yourself.",
        }),
  };
}

function stopTerminal(run: Run) {
  const t = hcGet(run.name);
  // Only touch the terminal this run started, not a later one that reused the name.
  if (!t || t.address !== run.terminal) return;
  if (t.state === "live") hc("kill", run.name);
  hc("rm", run.name);
}

export function finish(name: string, opts: { force?: boolean; keepWorktree?: boolean } = {}) {
  const run = loadRun(name);
  if (run.status !== "running") throw new Error(`${name} is already ${run.status}`);
  const t = hcGet(name);
  const state = t?.address === run.terminal ? t.status?.state : undefined;
  if (state === "working" && !opts.force) throw new Error(`${name} is still working. hc wait ${name}, or pass --force`);

  const dir = runDir(name);
  const worktree = join(dir, "wt");
  const reportFile = join(dir, "report.md");
  const report = existsSync(reportFile) ? readFileSync(reportFile, "utf8") : null;

  let commit: string | null = null;
  if (existsSync(worktree)) {
    git(worktree, "add", "-A");
    if (git(worktree, "status", "--porcelain")) {
      const subject = `${name}: ${run.task.split("\n")[0]}`.slice(0, 72);
      git(worktree, "commit", "--no-verify", "-q", "--author", `${run.template} worker <worker@agent-desk.invalid>`, "-m", subject, "-m", `Delegated task:\n${run.task}\n\nWorker: hc template ${run.template}`);
      commit = git(worktree, "rev-parse", "HEAD");
    }
  }
  const diffstat = git(run.repo, "diff", "--stat", `${run.base}..${run.branch}`);
  const cost = piCost(join(dir, "sessions"));

  stopTerminal(run);
  // The worker's copy of your pi credentials isn't needed any more.
  rmSync(join(dir, "pi-agent", "auth.json"), { force: true });
  if (!opts.keepWorktree && existsSync(worktree)) git(run.repo, "worktree", "remove", "--force", worktree);

  Object.assign(run, { status: "finished", finishedAt: new Date().toISOString(), commit, diffstat, cost });
  saveRun(run);
  onBoard(run, (p) => {
    if (cost) p.addCost(run.project!, run.taskSeq!, cost.usd);
    p.log(run.project!, run.taskSeq!, "worker", `${name} finished: ${commit ? `committed to ${run.branch}` : "no changes"}${cost ? `, $${cost.usd}` : ""}`);
  });
  return { ...run, report, worktree: opts.keepWorktree ? worktree : null, diff: `git -C ${run.repo} diff ${run.base}..${run.branch}` };
}

export function discard(name: string) {
  const run = loadRun(name);
  stopTerminal(run);
  rmSync(join(runDir(name), "pi-agent", "auth.json"), { force: true });
  const worktree = join(runDir(name), "wt");
  if (existsSync(worktree)) git(run.repo, "worktree", "remove", "--force", worktree);
  try {
    git(run.repo, "branch", "-D", run.branch);
  } catch {
    // already gone
  }
  const cost = piCost(join(runDir(name), "sessions"));
  Object.assign(run, { status: "discarded", finishedAt: new Date().toISOString(), cost });
  saveRun(run);
  onBoard(run, (p) => {
    if (cost) p.addCost(run.project!, run.taskSeq!, cost.usd);
    p.log(run.project!, run.taskSeq!, "worker", `${name} discarded`);
  });
  return run;
}

/** A reviewer from a different model family than the worker. */
export function reviewerFor(template: string): string {
  return template === "desk-qwen" ? "desk-review-ds" : "desk-review";
}

/** Start a reviewer in the worker's worktree. It writes ../review.md. */
export function review(name: string, opts: { template?: string } = {}) {
  const run = loadRun(name);
  if (run.status !== "running") throw new Error(`${name} is ${run.status}`);
  const dir = runDir(name);
  if (!existsSync(join(dir, "wt"))) throw new Error(`${name} has no worktree`);
  const t = hcGet(name);
  if (t?.address === run.terminal && t.status?.state === "working") throw new Error(`${name} is still working. hc wait ${name} first`);
  const reviewer = `${name}-rv`;
  const old = hcGet(reviewer);
  if (old) {
    if (old.state === "live") hc("kill", reviewer);
    hc("rm", reviewer);
  }
  rmSync(join(dir, "review.md"), { force: true });
  const template = opts.template ?? reviewerFor(run.template);
  const brief = [
    `The task the worker was given:\n\n${run.task}`,
    `The worker's report is in ../report.md. Its changes are uncommitted in this directory (git status, git diff).`,
  ].join("\n\n");
  const launched = hc("run", "--bg", "--name", reviewer, "--cwd", join(dir, "wt"), "--label", `desk-review=${name}`, template, brief);
  run.reviews = (run.reviews ?? 0) + 1;
  saveRun(run);
  onBoard(run, (p) => {
    p.updateTask(run.project!, run.taskSeq!, { status: "review" });
    p.log(run.project!, run.taskSeq!, "reviewer", `review ${run.reviews} of ${name} started (${template})`);
  });
  return { reviewer, template, round: run.reviews, firstMessageSent: launched.first_message?.sent !== false };
}

/** Read the reviewer's verdict and close its terminal. */
export function verdict(name: string) {
  const run = loadRun(name);
  const file = join(runDir(name), "review.md");
  const reviewer = `${name}-rv`;
  const t = hcGet(reviewer);
  if (t?.status?.state === "working") throw new Error(`the reviewer is still working. hc wait ${reviewer}`);
  if (!existsSync(file)) throw new Error(`no review yet: hc read ${reviewer} to see why`);
  const text = readFileSync(file, "utf8");
  const m = text.match(/VERDICT:\s*(ACCEPT|CHANGES)/i);
  const result = m ? (m[1].toUpperCase() as "ACCEPT" | "CHANGES") : "UNCLEAR";
  if (t) {
    if (t.state === "live") hc("kill", reviewer);
    hc("rm", reviewer);
  }
  onBoard(run, (p) => p.log(run.project!, run.taskSeq!, "reviewer", `review ${run.reviews ?? 1} of ${name}: ${result}`));
  return { name, verdict: result, round: run.reviews ?? 1, review: text };
}

export function list() {
  return readdirSync(runsDir())
    .filter((n) => existsSync(runFile(n)))
    .map((n) => {
      const run = loadRun(n);
      const t = run.status === "running" ? hcGet(n) : null;
      const live = t?.address === run.terminal;
      return {
        name: run.name,
        status: run.status,
        agent: live ? (t.status?.state ?? t.state) : run.status === "running" ? "gone" : undefined,
        template: run.template,
        repo: run.repo,
        branch: run.branch,
        startedAt: run.startedAt,
        reportReady: existsSync(join(runDir(n), "report.md")),
        costUsd: (run.cost ?? (run.status === "running" ? piCost(join(runDir(n), "sessions")) : undefined))?.usd,
      };
    })
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/** Copy templates/ into hc's template folder, pointing them at this checkout. */
export function installTemplates(): string[] {
  const root = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
  const src = join(root, "templates");
  const config = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  const dest = join(config, "herdr-core", "templates");
  mkdirSync(dest, { recursive: true });
  const body = readFileSync(join(src, "_worker-rules.md"), "utf8").trim();
  const reviewBody = readFileSync(join(src, "_review-rules.md"), "utf8").trim();
  const written: string[] = [];
  for (const f of readdirSync(src).filter((f) => f.endsWith(".md") && !f.startsWith("_"))) {
    const text = readFileSync(join(src, f), "utf8").replaceAll("{{AGENT_DESK}}", root).replace("{{WORKER_RULES}}", body).replace("{{REVIEW_RULES}}", reviewBody);
    writeFileSync(join(dest, f), text);
    written.push(join(dest, f));
  }
  return written;
}

function parseFlags(argv: string[]) {
  const flags: Record<string, string | true> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=", 2);
      if (v !== undefined) flags[k] = v;
      else if (["force", "keep-worktree"].includes(k)) flags[k] = true;
      else flags[k] = argv[++i];
    } else rest.push(a);
  }
  return { flags, rest };
}

if (import.meta.main) {
  const [cmd, ...argv] = process.argv.slice(2);
  const { flags, rest } = parseFlags(argv);
  const str = (k: string) => (typeof flags[k] === "string" ? (flags[k] as string) : undefined);
  try {
    let out: unknown;
    if (cmd === "start") {
      const task = rest.join(" ").trim();
      if (!task) throw new Error('usage: start [--repo DIR] [--template desk-flash] [--base REF] [--name NAME] "task"');
      out = start({
        repo: str("repo") ?? process.cwd(),
        task,
        template: str("template") ?? "desk-flash",
        base: str("base"),
        name: str("name"),
        project: str("project") ? Number(str("project")) : undefined,
        taskSeq: str("task") ? Number(str("task")) : undefined,
      });
    } else if (cmd === "finish") out = finish(rest[0], { force: !!flags.force, keepWorktree: !!flags["keep-worktree"] });
    else if (cmd === "discard") out = discard(rest[0]);
    else if (cmd === "review") out = review(rest[0], { template: str("template") });
    else if (cmd === "verdict") out = verdict(rest[0]);
    else if (cmd === "ls") out = list();
    else if (cmd === "install-templates") out = installTemplates();
    else throw new Error("commands: start, finish, review, verdict, discard, ls, install-templates");
    console.log(JSON.stringify(out, null, 2));
  } catch (e) {
    const err = e as Error & { stderr?: string };
    console.error(JSON.stringify({ error: (err.stderr || err.message).trim() }));
    process.exit(1);
  }
}
