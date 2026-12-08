import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "live-"));
process.env.AGENT_DESK_PROJECTS = join(tmp, "repos");
process.env.AGENT_DESK_HC = new URL("./fake-hc.mjs", import.meta.url).pathname;
process.env.FAKE_HC_LOG = join(tmp, "hc.log");
const { Desk } = await import("../src/db.ts");
const { Projects } = await import("../src/projects.ts");
const { claudeProjectDir } = await import("../src/metrics.ts");
const { describeTool, projectLive, taskDetail, transcriptActions } = await import("../src/live.ts");

test("tool calls read as plain actions", () => {
  assert.deepEqual(describeTool("Bash", { command: "npm test", description: "Run the tests" }), { kind: "command", text: "Run the tests" });
  assert.deepEqual(describeTool("Edit", { file_path: "/a/b/site.css" }), { kind: "file", text: "Edited site.css" });
  assert.equal(describeTool("mcp__agent-desk__update_task", { task: 3, status: "done" }).text, "Task 3 → done");
  assert.equal(describeTool("mcp__agent-desk__request_decision", { title: "Which DB?" }).text, "Asked you to decide: Which DB?");
  assert.equal(describeTool("mcp__agent-desk__add_tasks", { tasks: [{}, {}] }).text, "Planned 2 tasks");
});

test("project live view: actions newest first, sub-agents, stats", () => {
  const desk = new Desk(join(tmp, "desk"));
  const projects = new Projects(desk);
  const p = projects.create({ title: "Site", brief: "A site with pages." });
  projects.addTasks(p.id, [{ title: "Build pages", brief: "Build all the pages please.", verify: "npm test" }]);
  projects.log(p.id, 1, "reviewer", "review 1 of t1-build: CHANGES");
  projects.log(p.id, 1, "reviewer", "review 2 of t1-build: ACCEPT");
  projects.log(p.id, null, "you", "Use SQLite");

  const run = join(desk.dir, "runs", "t1-build");
  mkdirSync(join(run, "sessions"), { recursive: true });
  writeFileSync(join(run, "run.json"), JSON.stringify({ name: "t1-build", template: "desk-flash", status: "running", project: p.id, taskSeq: 1 }));
  writeFileSync(
    join(run, "sessions", "s.jsonl"),
    JSON.stringify({ message: { role: "assistant", model: "m", timestamp: Date.now(), usage: { input: 1, output: 1, cost: { total: 0.02 } } } }),
  );

  const claudeHome = join(tmp, "claude");
  const tdir = claudeProjectDir(join(desk.dir, "projects", String(p.id)), claudeHome);
  mkdirSync(tdir, { recursive: true });
  const at = (s: number) => new Date(Date.parse("2026-11-08T10:00:00Z") + s * 1000).toISOString();
  writeFileSync(
    join(tdir, "t.jsonl"),
    [
      { type: "user", timestamp: at(0), message: { content: "[User, via Agent Desk] Use SQLite" } },
      { type: "assistant", timestamp: at(5), message: { id: "a", content: [{ type: "tool_use", name: "Bash", input: { description: "Install deps" } }], usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
      { type: "assistant", timestamp: at(65), message: { id: "b", content: [{ type: "text", text: "Starting task 1." }], usage: { input_tokens: 1, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
    ]
      .map((l) => JSON.stringify(l))
      .join("\n"),
  );

  process.env.FAKE_HC_LS = JSON.stringify([
    { name: "t1-build", state: "live", status: "working" },
    { name: "t1-build-rv", state: "live", status: "idle", template: "desk-review" },
    { name: "someone-else", state: "live", status: "working" },
  ]);
  try {
    const l = projectLive(desk, projects, p.id, { claudeHome })!;
    assert.deepEqual(l.actions.map((a) => a.kind), ["says", "command", "you"]);
    assert.equal(l.actions[1].text, "Install deps");
    assert.deepEqual(
      l.agents.map((a) => [a.kind, a.name, a.status, a.task?.seq]),
      [["worker", "t1-build", "working", 1], ["reviewer", "t1-build-rv", "idle", 1]],
    );
    assert.equal(l.stats.toolCalls, 1);
    assert.equal(l.stats.managerSeconds, 65);
    assert.equal(l.stats.claudeTokens, 7);
    assert.equal(l.stats.reviews, 2);
    assert.equal(l.stats.reviewsAccepted, 1);
    assert.equal(l.stats.workerSpend, 0.02);
    assert.equal(l.stats.workersActive, 1);
    assert.equal(l.stats.reviewersActive, 1);
    assert.equal(l.stats.yourMessages, 1, "only typed messages, not the start entry");
  } finally {
    delete process.env.FAKE_HC_LS;
  }
});

test("task detail: only the task's own runs, with report and review", () => {
  const desk = new Desk(join(tmp, "desk-task"));
  const projects = new Projects(desk);
  const p = projects.create({ title: "Shop", brief: "A small shop site." });
  projects.addTasks(p.id, [{ title: "Cart", brief: "Build the cart page.", verify: "npm test" }]);
  const mk = (name: string, json: object, files: Record<string, string> = {}) => {
    const dir = join(desk.dir, "runs", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "run.json"), JSON.stringify({ name, template: "desk-flash", status: "finished", ...json }));
    for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
  };
  mk("t1-cart", { project: p.id, taskSeq: 1, cost: { usd: 0.03 }, diffstat: " cart.ts | 4 ++++" }, { "report.md": "Built it.", "review.md": "VERDICT: ACCEPT" });
  mk("t9-other", { project: p.id + 1, taskSeq: 1 }, { "report.md": "not this project" });
  projects.updateTask(p.id, 1, { run: "t1-cart" });
  projects.updateTask(p.id, 1, { run: "t9-other" });
  projects.updateTask(p.id, 1, { run: "../escape" });
  projects.log(p.id, 1, "manager", "Merged task 1");
  projects.log(p.id, null, "manager", "Unrelated");

  const d = taskDetail(desk, projects, p.id, 1)!;
  assert.deepEqual(d.runs.map((r) => r.name), ["t1-cart"]);
  assert.equal(d.runs[0].report, "Built it.");
  assert.equal(d.runs[0].review, "VERDICT: ACCEPT");
  assert.equal(d.runs[0].costUsd, 0.03);
  assert.deepEqual(d.events.map((e) => e.text), ["Merged task 1"]);
  assert.equal(taskDetail(desk, projects, p.id, 5), null);
  assert.equal(taskDetail(desk, projects, 999, 1), null);
});

test("board messages are read under any sender tag, so older transcripts still show them", () => {
  const file = join(tmp, "tags.jsonl");
  writeFileSync(
    file,
    [
      { type: "user", timestamp: "2026-11-08T10:00:00Z", message: { content: "[User, via Agent Desk] Use SQLite" } },
      { type: "user", timestamp: "2026-11-08T10:01:00Z", message: { content: "[Sam, via Agent Desk] Add a footer" } },
      { type: "user", timestamp: "2026-11-08T10:02:00Z", message: { content: "Not from the board" } },
    ]
      .map((l) => JSON.stringify(l))
      .join("\n"),
  );
  assert.deepEqual(transcriptActions(file).actions.map((a) => a.text), ["Add a footer", "Use SQLite"]);
});
