import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Delegate tasks to worker agents running in hc terminals, each in its own git worktree.
 *
 *   node src/worker.ts start --repo ~/repos/site --template desk-flash "Fix the broken link in …"
 *   hc wait <name>                      # until the worker stops working
 *   node src/worker.ts finish <name>    # commit its work to desk/<name>, report, diff, cost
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
}

export interface Cost {
  usd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  models: string[];
}

const NAME = /^[a-z][a-z0-9_-]{0,31}$/;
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

export function slugFor(task: string): string {
  const words = task.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").slice(0, 4).join("-");
  const base = (/^[a-z]/.test(words) ? words : `task-${words}`).slice(0, 26).replace(/-+$/, "");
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

export function start(opts: { repo: string; task: string; template: string; base?: string; name?: string }): Run & { worktree: string; firstMessageSent: boolean } {
  const name = opts.name ?? slugFor(opts.task);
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

  const launched = hc("run", "--bg", "--name", name, "--cwd", worktree, "--label", `desk-run=${name}`, opts.template, opts.task);
  const run: Run = {
    name,
    repo,
    branch,
    base,
    template: opts.template,
    task: opts.task,
    terminal: launched.address,
    status: "running",
    startedAt: new Date().toISOString(),
  };
  saveRun(run);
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
            "If it's a folder-trust or permission dialog, ask Kevin; don't accept it yourself.",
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
  Object.assign(run, { status: "discarded", finishedAt: new Date().toISOString() });
  saveRun(run);
  return run;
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
  const written: string[] = [];
  for (const f of readdirSync(src).filter((f) => f.endsWith(".md") && !f.startsWith("_"))) {
    const text = readFileSync(join(src, f), "utf8").replaceAll("{{AGENT_DESK}}", root).replace("{{WORKER_RULES}}", body);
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
      out = start({ repo: str("repo") ?? process.cwd(), task, template: str("template") ?? "desk-flash", base: str("base"), name: str("name") });
    } else if (cmd === "finish") out = finish(rest[0], { force: !!flags.force, keepWorktree: !!flags["keep-worktree"] });
    else if (cmd === "discard") out = discard(rest[0]);
    else if (cmd === "ls") out = list();
    else if (cmd === "install-templates") out = installTemplates();
    else throw new Error("commands: start, finish, discard, ls, install-templates");
    console.log(JSON.stringify(out, null, 2));
  } catch (e) {
    const err = e as Error & { stderr?: string };
    console.error(JSON.stringify({ error: (err.stderr || err.message).trim() }));
    process.exit(1);
  }
}
