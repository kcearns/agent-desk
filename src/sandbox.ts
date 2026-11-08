import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

/**
 * Run an agent in a bubblewrap sandbox where the only writable places are its run directory
 * (worktree + report + sessions) and its own worktree git metadata.
 *
 *   node src/sandbox.ts -- pi --model openrouter/deepseek/deepseek-v4-flash
 *
 * The current directory must be a worktree that `agent-desk-worker start` created.
 *
 * What the agent can't do: write anywhere else, read your home directory (it's an empty tmpfs
 * apart from the toolchains below), reach the hc/ssh-agent/gpg/dbus sockets in /run/user, or see
 * your environment variables. What it can still do: use the network (it needs the model API),
 * read system files under / and read the repo's git objects.
 */

/** Read-only home paths the agent needs: the toolchains on PATH and git identity. */
const HOME_READONLY = [".local/share/mise", ".local/bin", ".config/mise", ".cargo/bin", ".gitconfig"];

const ENV_KEEP = ["PATH", "TERM", "COLORTERM", "LANG", "LC_ALL", "USER", "LOGNAME", "SHELL", "TZ"];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

/**
 * pi writes lock files into its config dir, so give it a private one in the run dir with copies of
 * your auth and model settings. No extensions or packages: the worker gets only built-in tools.
 */
export function preparePiDir(runDir: string, home = homedir()): string {
  const src = join(home, ".pi", "agent");
  const dest = join(runDir, "pi-agent");
  mkdirSync(dest, { recursive: true, mode: 0o700 });
  for (const f of ["auth.json", "models.json"]) {
    if (existsSync(join(src, f))) copyFileSync(join(src, f), join(dest, f));
  }
  const settings = existsSync(join(src, "settings.json")) ? JSON.parse(readFileSync(join(src, "settings.json"), "utf8")) : {};
  delete settings.packages;
  delete settings.extensions;
  writeFileSync(join(dest, "settings.json"), JSON.stringify(settings, null, 2), { mode: 0o600 });
  return dest;
}

export function sandboxArgs(
  cwd: string,
  command: string[],
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
  extraEnv: Record<string, string> = {},
): string[] {
  const work = realpathSync(cwd);
  const runDir = dirname(work);
  // Only sandbox worktrees worker.ts made: <desk>/runs/<name>/wt, next to its run.json. Checked from the
  // path rather than AGENT_DESK_DIR, because hc starts templates with its own environment.
  if (basename(dirname(runDir)) !== "runs" || basename(work) !== "wt" || !existsSync(join(runDir, "run.json"))) {
    throw new Error(`refusing to sandbox ${work}: run it from a worktree worker.ts created (<desk>/runs/<name>/wt)`);
  }
  const abs = (p: string) => (isAbsolute(p) ? p : resolve(work, p));
  const gitDir = realpathSync(abs(git(work, "rev-parse", "--git-dir")));
  const commonDir = realpathSync(abs(git(work, "rev-parse", "--git-common-dir")));

  const args = [
    "--die-with-parent",
    "--unshare-pid",
    "--unshare-ipc",
    "--ro-bind", "/", "/",
    "--dev", "/dev",
    "--proc", "/proc",
    "--tmpfs", "/tmp",
    // Hide hc, ssh-agent, gpg-agent and the session bus: the hc socket alone would be an escape.
    "--tmpfs", `/run/user/${process.getuid?.() ?? 1000}`,
    // An empty, writable home: caches work, nothing of yours is visible.
    "--tmpfs", home,
  ];
  for (const p of HOME_READONLY) {
    const full = join(home, p);
    if (existsSync(full)) args.push("--ro-bind", full, full);
  }
  // Git objects and refs read-only (no hooks or config to plant), this worktree's own index rw.
  args.push("--ro-bind", commonDir, commonDir, "--bind", gitDir, gitDir);
  args.push("--bind", runDir, runDir, "--chdir", work);

  args.push("--clearenv", "--setenv", "HOME", home);
  for (const k of ENV_KEEP) if (env[k]) args.push("--setenv", k, env[k]!);
  for (const [k, v] of Object.entries(extraEnv)) args.push("--setenv", k, v);
  return [...args, "--", ...command];
}

if (import.meta.main) {
  const sep = process.argv.indexOf("--");
  const command = sep >= 0 ? process.argv.slice(sep + 1) : [];
  if (!command.length) {
    console.error("usage: node src/sandbox.ts -- <command> [args...]");
    process.exit(2);
  }
  let args: string[];
  try {
    const extra: Record<string, string> = {};
    if (command[0] === "pi") extra.PI_CODING_AGENT_DIR = preparePiDir(dirname(realpathSync(process.cwd())));
    args = sandboxArgs(process.cwd(), command, process.env, homedir(), extra);
  } catch (e) {
    console.error(`agent-desk sandbox: ${(e as Error).message}`);
    process.exit(2);
  }
  const child = spawn("bwrap", args, { stdio: "inherit" });
  // Ctrl+C reaches the agent through the terminal; don't let it kill the wrapper first.
  process.on("SIGINT", () => {});
  for (const sig of ["SIGTERM", "SIGHUP"] as const) process.on(sig, () => child.kill(sig));
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 128 : 1)));
}
