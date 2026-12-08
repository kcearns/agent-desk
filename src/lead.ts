import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { deskDir } from "./worker.ts";

/**
 * Run a lead: a long-lived Claude Code session in an hc terminal, on /loop, with the agent-desk MCP
 * server, its charter as extra system prompt, and a fixed tool allowlist.
 *
 *   node src/lead.ts start example-website   # hc terminal "lead-example-website"
 *   node src/lead.ts stop example-website
 *   node src/lead.ts status
 *
 * Config lives in leads/<name>/ (lead.json + charter.md). Lead state lives in ~/.agent-desk/leads/<name>/.
 */

interface LeadConfig {
  repo: string;
  model: string;
  interval: string;
  allowedTools: string[];
  disallowedTools: string[];
}

const root = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const HC = process.env.AGENT_DESK_HC ?? "hc";
const home = (p: string) => p.replace(/^~(?=\/|$)/, homedir());
const hc = (...args: string[]) => JSON.parse(execFileSync(HC, [...args, "--json"], { encoding: "utf8" }) || "null");

export function leadArgv(name: string) {
  const dir = join(root, "leads", name);
  if (!/^[a-z][a-z0-9-]{0,20}$/.test(name) || !existsSync(join(dir, "lead.json"))) throw new Error(`no lead ${name} in ${root}/leads`);
  // {{AGENT_DESK}} in lead.json, the charter and lead-instructions.md is this checkout's path.
  const fill = (t: string) => t.replaceAll("{{AGENT_DESK}}", root);
  const raw: LeadConfig = JSON.parse(readFileSync(join(dir, "lead.json"), "utf8"));
  const cfg: LeadConfig = {
    ...raw,
    repo: fill(raw.repo),
    allowedTools: raw.allowedTools.map(fill),
    disallowedTools: raw.disallowedTools.map(fill),
  };
  const state = join(deskDir(), "leads", name);
  mkdirSync(state, { recursive: true });

  const notes = join(state, "notes.md");
  if (!existsSync(notes)) writeFileSync(notes, `# ${name} lead notes\n\nNothing yet.\n`);
  const prompt = join(state, "system-prompt.md");
  writeFileSync(prompt, fill([readFileSync(join(dir, "charter.md"), "utf8"), readFileSync(join(root, "docs", "lead-instructions.md"), "utf8")].join("\n\n")));
  const mcp = join(state, "mcp.json");
  writeFileSync(
    mcp,
    JSON.stringify({
      mcpServers: { "agent-desk": { command: "node", args: [join(root, "src", "mcp.ts")], env: { AGENT_DESK_LEAD: name } } },
    }),
  );

  const argv = [
    join(root, "bin", "clean-env"),
    "claude",
    "--model", cfg.model,
    "--name", `lead-${name}`,
    "--permission-mode", "auto",
    "--mcp-config", mcp,
    "--append-system-prompt-file", prompt,
    "--add-dir", state,
    "--allowedTools", ...cfg.allowedTools,
    "--disallowedTools", ...cfg.disallowedTools,
    "--",
    `/loop ${cfg.interval} Run one ${name} lead work cycle, following your charter.`,
  ];
  return { argv, cwd: home(cfg.repo) };
}

if (import.meta.main) {
  const [cmd, name] = process.argv.slice(2);
  try {
    let out: unknown;
    if (cmd === "start") {
      const { argv, cwd } = leadArgv(name);
      out = hc("run", "--bg", "--name", `lead-${name}`, "--cwd", cwd, "--label", `desk-lead=${name}`, "--", ...argv);
    } else if (cmd === "stop") {
      hc("kill", `lead-${name}`);
      out = hc("rm", `lead-${name}`);
    } else if (cmd === "status") {
      out = hc("ls").terminals.filter((t: any) => String(t.name ?? "").startsWith("lead-"));
    } else throw new Error("commands: start <lead>, stop <lead>, status");
    console.log(JSON.stringify(out, null, 2));
  } catch (e) {
    const err = e as Error & { stderr?: string };
    console.error(JSON.stringify({ error: (err.stderr?.toString() || err.message).trim() }));
    process.exit(1);
  }
}
