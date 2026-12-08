import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Desk } from "./db.ts";
import { managerName, projectLead, type Project } from "./projects.ts";

/**
 * The project manager: a Claude Code session (Opus) in an hc terminal, one per project. It plans the
 * project into tasks, delegates them to workers, has every result reviewed, integrates, and only
 * comes to the user through the queue.
 */

const root = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const HC = () => process.env.AGENT_DESK_HC ?? "hc";

function hc(...args: string[]): any {
  const out = execFileSync(HC(), [...args, "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  return out ? JSON.parse(out) : null;
}

const ALLOWED = [
  "mcp__agent-desk",
  `Bash(node ${root}/src/worker.ts *)`,
  `Bash(node ${root}/src/capture.ts *)`,
  "Bash(hc wait *)", "Bash(hc read *)", "Bash(hc send *)", "Bash(hc get *)", "Bash(hc ls)", "Bash(hc run --bg *)",
  "Bash(git *)", "Bash(npm *)", "Bash(npx *)", "Bash(ls *)", "Bash(cat *)",
  "Read", "Edit", "Write", "Glob", "Grep",
];
const DENIED = [
  "Bash(git push*)", "Bash(npm publish*)", "Bash(*wrangler deploy*)", "Bash(*vercel*)", "Bash(*netlify deploy*)",
  "Bash(hc server *)", "Bash(rm -rf /*)", "Bash(rm -rf ~*)",
];

export function managerArgv(desk: Desk, p: Project, kickoff: string) {
  const state = join(desk.dir, "projects", String(p.id));
  mkdirSync(state, { recursive: true });
  const prompt = join(state, "manager-prompt.md");
  const charter = readFileSync(join(root, "manager", "charter.md"), "utf8")
    .replaceAll("{{AGENT_DESK}}", root)
    .replaceAll("{{PROJECT_ID}}", String(p.id))
    .replaceAll("{{WORKDIR}}", p.workdir)
    .replaceAll("{{BRANCH}}", p.branch)
    .replaceAll("{{STATE}}", state);
  writeFileSync(prompt, charter);
  const mcp = join(state, "mcp.json");
  writeFileSync(
    mcp,
    JSON.stringify({
      mcpServers: {
        "agent-desk": {
          command: "node",
          args: [join(root, "src", "mcp.ts")],
          env: { AGENT_DESK_LEAD: projectLead(p.id), AGENT_DESK_PROJECT: String(p.id), AGENT_DESK_DIR: desk.dir },
        },
      },
    }),
  );
  return [
    // So worker.ts, run from the manager's shell, uses this same desk.
    join(root, "bin", "clean-env"),
    "env", `AGENT_DESK_DIR=${desk.dir}`,
    "claude",
    "--model", "opus",
    "--name", managerName(p.id),
    "--permission-mode", "auto",
    "--mcp-config", mcp,
    "--append-system-prompt-file", prompt,
    "--add-dir", p.workdir,
    "--allowedTools", ...ALLOWED,
    "--disallowedTools", ...DENIED,
    "--",
    kickoff,
  ];
}

export function startManager(desk: Desk, p: Project, resume = false) {
  const kickoff = resume
    ? `You are the manager for project #${p.id}: "${p.title}", restarting after an interruption. Read your notes, ` +
      "call get_project and get_answers, check `worker.ts ls` for runs still in flight, then carry on from where the board says."
    : `You are the manager for project #${p.id}: "${p.title}". Call get_project for the brief, then plan it ` +
      "and run it to completion, following your instructions.";
  // The manager runs from its state folder, not the project repo: Claude Code asks to trust every new
  // git repo, but trust on ~/.agent-desk covers every folder under it that isn't a repo.
  const state = join(desk.dir, "projects", String(p.id));
  mkdirSync(state, { recursive: true });
  return hc(
    "run", "--bg", "--no-parent", "--name", managerName(p.id), "--cwd", state,
    "--label", `desk-project=${p.id}`, "--", ...managerArgv(desk, p, kickoff),
  );
}

/** hc's view of the manager, or null if it isn't running. */
export function managerStatus(
  id: number,
): { state: string; status: string | null; message: string | null; ageSeconds: number } | null {
  try {
    const t = hc("get", managerName(id));
    const ageSeconds = Math.round((Date.now() - (t.created_ms ?? Date.now())) / 1000);
    return { state: t.state, status: t.status?.state ?? null, message: t.status?.msg ?? null, ageSeconds };
  } catch {
    return null;
  }
}

/** Type a message into the manager's session, tagged so it knows it's from the user via the desk. */
export function messageManager(id: number, text: string) {
  return hc("send", managerName(id), `[User, via Agent Desk] ${text}`);
}

export function stopManager(id: number) {
  const s = managerStatus(id);
  if (!s) return;
  if (s.state === "live") hc("kill", managerName(id));
  hc("rm", managerName(id));
}
