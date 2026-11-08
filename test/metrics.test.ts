import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "metrics-"));
process.env.AGENT_DESK_PROJECTS = join(tmp, "repos");
process.env.AGENT_DESK_HC = new URL("./fake-hc.mjs", import.meta.url).pathname;
process.env.FAKE_HC_LOG = join(tmp, "hc.log");
const { Desk } = await import("../src/db.ts");
const { Projects } = await import("../src/projects.ts");
const { claudeProjectDir, claudeUsage, dashboard, localDay, piUsage } = await import("../src/metrics.ts");

const DAY = 86_400_000;
const now = Date.parse("2026-11-08T15:00:00");

function piLine(ms: number, model: string, usd: number, tokens = 100) {
  return JSON.stringify({
    type: "message",
    timestamp: new Date(ms).toISOString(),
    message: { role: "assistant", model, timestamp: ms, usage: { input: tokens, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total: usd } } },
  });
}

test("pi usage is attributed to the day the tokens were used", () => {
  const f = join(tmp, "s.jsonl");
  writeFileSync(f, [piLine(now, "deepseek/flash", 0.01), piLine(now - DAY, "deepseek/flash", 0.02), '{"type":"session"}', "{broken"].join("\n"));
  const rows = piUsage(f);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].day, localDay(now));
  assert.equal(rows[1].day, localDay(now - DAY));
});

test("claude transcripts count each message once", () => {
  const f = join(tmp, "c.jsonl");
  const line = (id: string) =>
    JSON.stringify({ type: "assistant", timestamp: new Date(now).toISOString(), message: { id, model: "claude-opus", usage: { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 } } });
  writeFileSync(f, [line("m1"), line("m1"), line("m2")].join("\n"));
  const rows = claudeUsage(f);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].output, 7);
  assert.equal(claudeProjectDir("/home/k/.agent-desk/projects/3", "/c"), "/c/projects/-home-k--agent-desk-projects-3");
});

test("dashboard: spend by day, model, template and project; reviews; queue", () => {
  const desk = new Desk(join(tmp, "desk"));
  const projects = new Projects(desk);
  const p = projects.create({ title: "Shop", brief: "A small shop front." });
  projects.addTasks(p.id, [{ title: "Build it", brief: "Build the whole shop page.", verify: "npm test" }]);
  projects.updateTask(p.id, 1, { status: "done", run: "t1-build" });
  projects.log(p.id, 1, "reviewer", "review 1 of t1-build: CHANGES");
  projects.log(p.id, 1, "reviewer", "review 2 of t1-build: ACCEPT");

  const run = (name: string, template: string, lines: string[], project?: number) => {
    const dir = join(desk.dir, "runs", name);
    mkdirSync(join(dir, "sessions"), { recursive: true });
    writeFileSync(join(dir, "run.json"), JSON.stringify({ name, template, status: "finished", startedAt: new Date(now - 600_000).toISOString(), finishedAt: new Date(now).toISOString(), project, taskSeq: 1 }));
    writeFileSync(join(dir, "sessions", "a.jsonl"), lines.join("\n"));
  };
  run("t1-build", "desk-flash", [piLine(now, "deepseek/flash", 0.01), piLine(now, "qwen/coder", 0.03)], p.id);
  run("loose", "desk-pro", [piLine(now - 40 * DAY, "deepseek/pro", 1)]);

  const claudeHome = join(tmp, "claude");
  const cdir = claudeProjectDir(join(desk.dir, "projects", String(p.id)), claudeHome);
  mkdirSync(cdir, { recursive: true });
  writeFileSync(
    join(cdir, "x.jsonl"),
    JSON.stringify({ type: "assistant", timestamp: new Date(now).toISOString(), message: { id: "a", usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 } } }),
  );

  const item = desk.add({ lead: `project-${p.id}`, kind: "decision", title: "Pick", summary: "Pick one of these.", options: ["a", "b"], recommendation: "a" });
  desk.answer(item.id, { action: "choose", choice: "a" });
  desk.add({ lead: "x", kind: "review", title: "Look", summary: "Look at this one.", priority: 1 });

  const d = dashboard(desk, projects, { now, claudeHome });
  assert.equal(d.spend.today, 0.04);
  assert.equal(d.spend.d30, 0.04, "40-day-old spend is outside 30 days");
  assert.equal(d.spend.total, 1.04);
  assert.equal(d.spend.daily.length, 30);
  assert.equal(d.spend.daily.at(-1)!.usd, 0.04);
  assert.deepEqual(d.spend.byModel.map((m) => m.model), ["qwen/coder", "deepseek/flash"]);
  assert.deepEqual(d.spend.byTemplate, [{ template: "desk-flash", usd: 0.04, runs: 1 }]);
  assert.equal(d.spend.byProject[0].title, "Shop");
  assert.equal(d.claude.d30.total, 10);
  assert.equal(d.claude.byProject[0].tokens, 10);
  assert.equal(d.tasks.reviewed, 1);
  assert.equal(d.tasks.firstPassAccepted, 0);
  assert.equal(d.tasks.avgReviewRounds, 2);
  assert.equal(d.tasks.medianRunMinutes, 10);
  assert.equal(d.queue.pending, 1);
  assert.equal(d.queue.urgent, 1);
  assert.equal(d.queue.answered, 1);
  assert.equal(d.queue.predictions.matched, 1);
  assert.ok(d.activity.some((e) => e.text.includes("ACCEPT")));
});
