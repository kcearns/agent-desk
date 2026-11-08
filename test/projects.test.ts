import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const tmp = mkdtempSync(join(tmpdir(), "proj-"));
process.env.AGENT_DESK_PROJECTS = join(tmp, "projects");
process.env.AGENT_DESK_HC = new URL("./fake-hc.mjs", import.meta.url).pathname;
process.env.FAKE_HC_LOG = join(tmp, "hc.log");
const { Desk } = await import("../src/db.ts");
const { Projects } = await import("../src/projects.ts");
const { startServer, stopFinishedManagers } = await import("../src/server.ts");

const desk = new Desk(join(tmp, "desk"));
const projects = new Projects(desk);
const hcCalls = () => readFileSync(process.env.FAKE_HC_LOG!, "utf8").trim().split("\n").map((l) => JSON.parse(l));

test("a new project gets its own git repo with a first commit", () => {
  const p = projects.create({ title: "Photo site", brief: "A portfolio for a photographer." });
  assert.equal(p.status, "planning");
  assert.equal(p.branch, "main");
  assert.match(p.workdir, /projects\/\d+-photo-site$/);
  assert.match(execFileSync("git", ["-C", p.workdir, "log", "--oneline"], { encoding: "utf8" }), /Start: Photo site/);
});

test("an existing repo gets a project branch in a worktree", () => {
  const repo = join(tmp, "existing");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"]);
  const p = projects.create({ title: "Add search", brief: "Add a search page to the site.", repo });
  assert.equal(p.sourceRepo, repo);
  assert.match(p.branch, /^project\/\d+-add-search$/);
  assert.ok(existsSync(join(p.workdir, ".git")));
  assert.throws(() => projects.create({ title: "Nope", brief: "Not a repo at all here.", repo: join(tmp, "missing") }));
});

test("plans: tasks only depend on earlier tasks; runs count attempts; costs add up", () => {
  const p = projects.create({ title: "Plan test", brief: "Something with a plan." });
  const brief = { brief: "Do the first thing properly.", verify: "npm test" };
  const [a, b] = projects.addTasks(p.id, [{ title: "First", ...brief }, { title: "Second", ...brief, dependsOn: [1] }]);
  assert.deepEqual([a.seq, b.seq], [1, 2]);
  assert.throws(() => projects.addTasks(p.id, [{ title: "Bad", ...brief, dependsOn: [3] }]), /earlier tasks/);
  assert.equal(projects.tasks(p.id).length, 2, "a failed batch adds nothing");
  projects.updateTask(p.id, 1, { status: "running", run: "first-1" });
  projects.updateTask(p.id, 1, { status: "running", run: "first-2" });
  projects.addCost(p.id, 1, 0.002);
  projects.addCost(p.id, 2, 0.003);
  const t = projects.task(p.id, 1);
  assert.equal(t.attempts, 2);
  assert.deepEqual(t.runs, ["first-1", "first-2"]);
  assert.equal(projects.get(p.id)!.costUsd, 0.005);
});

test("web: creating a project starts its manager; messages and stop go through hc", async () => {
  const port = 48000 + Math.floor(Math.random() * 1000);
  const server = startServer(desk, port);
  after(() => server.close());
  const post = (path: string, body: unknown) =>
    new Promise<{ status: number; body: any }>((resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port, method: "POST", path, headers: { host: `localhost:${port}`, "x-agent-desk": "1", "content-type": "application/json" } },
        (res) => {
          let s = "";
          res.on("data", (c) => (s += c));
          res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(s) }));
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });

  assert.equal((await post("/api/projects", { title: "x", brief: "too short" })).status, 400);
  const r = await post("/api/projects", { title: "Recipe app", brief: "A small app to keep my recipes in." });
  assert.equal(r.status, 200);
  const id = r.body.project.id;
  const run = hcCalls().find((c) => c[0] === "run" && c.includes(`pm-${id}`))!;
  assert.ok(run.includes("claude") && run.includes("--mcp-config"), "manager launched with its MCP config");
  // Runs from its state folder (covered by one folder-trust), with the project repo added.
  assert.equal(run[run.indexOf("--cwd") + 1], join(desk.dir, "projects", String(id)));
  assert.equal(run[run.indexOf("--add-dir") + 1], r.body.project.workdir);
  assert.equal(run[run.indexOf("env") + 1], `AGENT_DESK_DIR=${desk.dir}`);
  assert.ok(run[run.indexOf("--") + 1].endsWith("bin/clean-env"));
  const mcp = JSON.parse(readFileSync(run[run.indexOf("--mcp-config") + 1], "utf8"));
  assert.equal(mcp.mcpServers["agent-desk"].env.AGENT_DESK_PROJECT, String(id));

  assert.equal((await post(`/api/projects/${id}/message`, { text: "Use SQLite" })).status, 200);
  assert.ok(hcCalls().some((c) => c[0] === "send" && c[1] === `pm-${id}` && c[2].includes("Use SQLite")));

  // Answering a project's queue item nudges its manager.
  const item = desk.add({ lead: `project-${id}`, kind: "decision", title: "Stack?", summary: "Pick one of two.", options: ["a", "b"] });
  assert.equal((await post(`/api/items/${item.id}/answer`, { action: "choose", choice: "a" })).status, 200);
  assert.ok(hcCalls().some((c) => c[0] === "send" && c[2].includes(`queue item #${item.id}`)));

  const stopped = await post(`/api/projects/${id}/stop`, {});
  assert.equal(stopped.body.project.status, "stopped");
  assert.ok(hcCalls().some((c) => c[0] === "kill" && c[1] === `pm-${id}`));
});

test("mcp: a manager plans and updates its own project only", async () => {
  const p = projects.create({ title: "MCP plan", brief: "Plan via MCP tools." });
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [new URL("../src/mcp.ts", import.meta.url).pathname],
      env: { ...process.env, AGENT_DESK_DIR: desk.dir, AGENT_DESK_LEAD: `project-${p.id}`, AGENT_DESK_PROJECT: String(p.id) } as Record<string, string>,
    }),
  );
  try {
    const call = async (name: string, args: Record<string, unknown>) => {
      const r = await client.callTool({ name, arguments: args });
      const text = (r.content as { text: string }[])[0].text;
      return r.isError ? { error: text } : JSON.parse(text);
    };
    const added = await call("add_tasks", {
      tasks: [{ title: "Scaffold", brief: "Create the project skeleton with a test command.", verify: "npm test", template: "desk-flash" }],
    });
    assert.deepEqual(added, [{ task: 1, title: "Scaffold" }]);
    assert.deepEqual(await call("update_task", { task: 1, status: "done" }), { task: 1, status: "done" });
    await call("set_project_status", { status: "running" });
    const got = await call("get_project", {});
    assert.equal(got.project.status, "running");
    assert.equal(got.tasks[0].status, "done");
    assert.ok(got.recent.some((e: any) => e.text.includes("task 1 → done")));
    assert.ok((await call("update_task", { task: 9, status: "done" })).error);
  } finally {
    await client.close();
  }
});

test("managers of done projects are stopped once they're not mid-turn", () => {
  const p = projects.create({ title: "Finished one", brief: "Something already finished." });
  projects.setStatus(p.id, "done");
  process.env.FAKE_HC_STATE = "working";
  try {
    assert.ok(!stopFinishedManagers(projects).includes(p.id), "left alone while working");
  } finally {
    delete process.env.FAKE_HC_STATE;
  }
  assert.ok(stopFinishedManagers(projects).includes(p.id));
  assert.ok(hcCalls().some((c) => c[0] === "kill" && c[1] === `pm-${p.id}`));
  assert.match(projects.events(p.id)[0].text, /stopped the manager/);
});
