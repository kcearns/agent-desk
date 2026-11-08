import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "worker-"));
process.env.AGENT_DESK_DIR = join(tmp, "desk");
process.env.AGENT_DESK_HC = new URL("./fake-hc.mjs", import.meta.url).pathname;
process.env.FAKE_HC_LOG = join(tmp, "hc.log");
const { start, finish, discard, list, piCost, slugFor } = await import("../src/worker.ts");
const { sandboxArgs } = await import("../src/sandbox.ts");

const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-C", cwd, ...a], { encoding: "utf8" }).trim();
function repo() {
  const dir = mkdtempSync(join(tmp, "repo-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "Test");
  writeFileSync(join(dir, "a.txt"), "one\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "init");
  return dir;
}
const hcCalls = () => readFileSync(process.env.FAKE_HC_LOG!, "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("slugs are valid hc names", () => {
  assert.match(slugFor("Fix the broken RSS feed!"), /^fix-the-broken-rss-[0-9a-f]{4}$/);
  assert.match(slugFor("123 go"), /^task-123-go-[0-9a-f]{4}$/);
});

test("start makes a worktree on desk/<name> and launches the template there", () => {
  const r = repo();
  const run = start({ repo: r, task: "change a.txt", template: "desk-flash", name: "w1" });
  assert.equal(run.branch, "desk/w1");
  assert.ok(existsSync(join(run.worktree, "a.txt")));
  const call = hcCalls().find((c) => c[0] === "run")!;
  assert.deepEqual(call.slice(-2), ["desk-flash", "change a.txt"]);
  assert.equal(call[call.indexOf("--cwd") + 1], run.worktree);
  assert.throws(() => start({ repo: r, task: "again", template: "desk-flash", name: "w1" }), /already exists/);
  assert.throws(() => start({ repo: r, task: "x", template: "nope", name: "w2" }), /no hc template/);
  assert.throws(() => start({ repo: r, task: "x", template: "desk-flash", name: "Bad Name" }), /name must match/);
});

test("finish commits the work without running hooks, reports cost, cleans up", () => {
  const r = repo();
  const run = start({ repo: r, task: "edit a", template: "desk-flash", name: "w3" });
  const runDir = join(process.env.AGENT_DESK_DIR!, "runs", "w3");
  writeFileSync(join(run.worktree, "a.txt"), "two\n");
  writeFileSync(join(runDir, "report.md"), "changed a.txt");
  // A model-written hook in the worktree must not run when we commit.
  mkdirSync(join(run.worktree, "hooks"));
  writeFileSync(join(run.worktree, "hooks", "pre-commit"), `#!/bin/sh\ntouch ${join(tmp, "pwned")}\n`, { mode: 0o755 });
  git(r, "config", "core.hooksPath", join(run.worktree, "hooks"));
  mkdirSync(join(runDir, "pi-agent"));
  writeFileSync(join(runDir, "pi-agent", "auth.json"), "{}");
  writeFileSync(
    join(runDir, "sessions", "s.jsonl"),
    JSON.stringify({ message: { provider: "openrouter", model: "m", usage: { input: 10, output: 5, cacheRead: 2, cost: { total: 0.001 } } } }) + "\n",
  );

  const out = finish("w3");
  assert.equal(out.report, "changed a.txt");
  assert.ok(out.commit);
  assert.equal(git(r, "show", "-s", "--format=%an", "desk/w3"), "desk-flash worker");
  assert.equal(git(r, "show", "desk/w3:a.txt"), "two");
  assert.match(out.diffstat!, /a\.txt/);
  assert.equal(out.cost!.usd, 0.001);
  assert.deepEqual(out.cost!.models, ["openrouter/m"]);
  assert.ok(!existsSync(join(tmp, "pwned")), "hook ran");
  assert.ok(!existsSync(run.worktree), "worktree kept");
  assert.ok(!existsSync(join(runDir, "pi-agent", "auth.json")), "credentials copy kept");
  assert.ok(hcCalls().some((c) => c[0] === "kill" && c[1] === "w3"));
  assert.equal(list().find((x) => x.name === "w3")!.status, "finished");
  assert.throws(() => finish("w3"), /already finished/);
});

test("finish refuses while the worker is still working", () => {
  const r = repo();
  start({ repo: r, task: "slow", template: "desk-flash", name: "w4" });
  process.env.FAKE_HC_STATE = "working";
  try {
    assert.throws(() => finish("w4"), /still working/);
  } finally {
    delete process.env.FAKE_HC_STATE;
  }
});

test("discard removes the worktree and branch", () => {
  const r = repo();
  const run = start({ repo: r, task: "nah", template: "desk-flash", name: "w5" });
  discard("w5");
  assert.ok(!existsSync(run.worktree));
  assert.equal(git(r, "branch", "--list", "desk/w5"), "");
});

test("piCost is undefined without sessions", () => {
  assert.equal(piCost(join(tmp, "missing")), undefined);
});

test("sandbox: only our worktrees, empty home, hidden sockets, clean env", () => {
  const r = repo();
  const run = start({ repo: r, task: "box", template: "desk-flash", name: "w6" });
  assert.throws(() => sandboxArgs(r, ["pi"]), /refusing to sandbox/);
  const args = sandboxArgs(run.worktree, ["pi", "--x"], { PATH: "/usr/bin", GH_TOKEN: "secret" }, "/home/someone");
  const s = args.join(" ");
  assert.match(s, /--tmpfs \/home\/someone/);
  assert.match(s, /--tmpfs \/run\/user\/\d+/);
  assert.match(s, /--clearenv/);
  assert.ok(!s.includes("secret"));
  assert.match(s, new RegExp(`--ro-bind (\\S+/\\.git) \\1`));
  assert.deepEqual(args.slice(-3), ["--", "pi", "--x"]);
});
