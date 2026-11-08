import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Desk } from "../src/db.ts";

const fresh = () => new Desk(mkdtempSync(join(tmpdir(), "desk-")));

test("queue orders by priority then age", () => {
  const d = fresh();
  d.add({ lead: "a", kind: "idea", title: "later", summary: "s".repeat(10), priority: 4 });
  d.add({ lead: "a", kind: "review", title: "normal", summary: "s".repeat(10) });
  d.add({ lead: "b", kind: "review", title: "urgent", summary: "s".repeat(10), priority: 1 });
  assert.deepEqual(d.pending().map((i) => i.title), ["urgent", "normal", "later"]);
});

test("decisions validate options and recommendation", () => {
  const d = fresh();
  assert.throws(() => d.add({ lead: "a", kind: "decision", title: "t", summary: "s", options: ["one"] }));
  assert.throws(() =>
    d.add({ lead: "a", kind: "decision", title: "t", summary: "s", options: ["x", "y"], recommendation: "z" }),
  );
  const i = d.add({ lead: "a", kind: "decision", title: "t", summary: "s", options: ["x", "y"], recommendation: "y" });
  assert.throws(() => d.answer(i.id, { action: "choose", choice: "nope" }));
  assert.throws(() => d.answer(i.id, { action: "approve" }) && d.answer(i.id, { action: "approve" }));
});

test("answers are logged with prediction match and collected once", () => {
  const d = fresh();
  const a = d.add({ lead: "web", kind: "decision", title: "t", summary: "s", options: ["x", "y"], recommendation: "y", confidence: 0.8 });
  const b = d.add({ lead: "web", kind: "review", title: "pr", summary: "s", recommendation: "approve" });
  d.answer(a.id, { action: "choose", choice: "x", comment: "prefer x" });
  d.answer(b.id, { action: "approve" });
  assert.deepEqual(d.stats().predictions, { total: 2, matched: 1 });
  const log = d.db.prepare("SELECT matched, comment FROM decisions ORDER BY id").all();
  assert.deepEqual(log.map((r) => ({ ...r })), [{ matched: 0, comment: "prefer x" }, { matched: 1, comment: null }]);
  assert.equal(d.collectAnswers("web").length, 2);
  assert.equal(d.collectAnswers("web").length, 0);
  assert.equal(d.collectAnswers("other").length, 0);
});

test("changes needs a comment; withdraw is limited to the owning lead", () => {
  const d = fresh();
  const i = d.add({ lead: "web", kind: "review", title: "pr", summary: "s" });
  assert.throws(() => d.answer(i.id, { action: "changes" }), /what to change/);
  assert.throws(() => d.withdraw(i.id, "infra", "x"));
  assert.equal(d.withdraw(i.id, "web", "superseded").status, "withdrawn");
  assert.throws(() => d.answer(i.id, { action: "approve" }), /withdrawn/);
});

test("artifacts are copied under generated names", () => {
  const d = fresh();
  const src = join(mkdtempSync(join(tmpdir(), "src-")), "evil name;'\"<x>.png");
  writeFileSync(src, "png");
  const i = d.add({ lead: "web", kind: "review", title: "ui", summary: "s", screenshots: [src] });
  assert.equal(i.artifacts.length, 1);
  assert.match(i.artifacts[0].name, /^00-[A-Za-z0-9_-]+\.png$/);
  assert.ok(existsSync(d.artifactPath(i.id, i.artifacts[0].name)));
});
