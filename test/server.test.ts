import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { Desk } from "../src/db.ts";
import { startServer } from "../src/server.ts";

const desk = new Desk(mkdtempSync(join(tmpdir(), "desk-")));
const port = 47000 + Math.floor(Math.random() * 1000);
const server = startServer(desk, port);
after(() => server.close());

function call(method: string, path: string, opts: { host?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  return new Promise<{ status: number; body: string; headers: Record<string, unknown> }>((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port, method, path, headers: { host: opts.host ?? `localhost:${port}`, ...opts.headers } },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode!, body, headers: res.headers }));
      },
    );
    req.on("error", reject);
    if (opts.body) req.end(JSON.stringify(opts.body));
    else req.end();
  });
}
const post = (path: string, body: unknown, headers: Record<string, string> = { "x-agent-desk": "1", "content-type": "application/json" }) =>
  call("POST", path, { body, headers });

test("serves the page with a CSP", async () => {
  const r = await call("GET", "/");
  assert.equal(r.status, 200);
  assert.match(String(r.headers["content-security-policy"]), /default-src 'none'/);
});

test("serves UI modules from public/js only", async () => {
  const ok = await call("GET", "/js/main.js");
  assert.equal(ok.status, 200);
  assert.match(String(ok.headers["content-type"]), /javascript/);
  assert.equal((await call("GET", "/js/../src/db.ts")).status, 404);
  assert.equal((await call("GET", "/js/%2e%2e%2fpackage.json")).status, 404);
  assert.equal((await call("GET", "/js/Main.js")).status, 404);
});

test("rejects foreign Host headers (DNS rebinding)", async () => {
  assert.equal((await call("GET", "/api/items", { host: `evil.example:${port}` })).status, 421);
});

test("answers need the custom header and JSON", async () => {
  const i = desk.add({ lead: "web", kind: "review", title: "pr", summary: "summary text" });
  assert.equal((await post(`/api/items/${i.id}/answer`, { action: "approve" }, { "content-type": "application/json" })).status, 403);
  assert.equal((await post(`/api/items/${i.id}/answer`, { action: "approve" }, { "x-agent-desk": "1", "content-type": "text/plain" })).status, 415);
  const ok = await post(`/api/items/${i.id}/answer`, { action: "approve", comment: "ship it" });
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(ok.body).answer.comment, "ship it");
  assert.equal((await post(`/api/items/${i.id}/answer`, { action: "approve" })).status, 400);
});

test("artifacts: only recorded names are served", async () => {
  const src = join(mkdtempSync(join(tmpdir(), "a-")), "shot.png");
  writeFileSync(src, "fakepng");
  const i = desk.add({ lead: "web", kind: "review", title: "ui", summary: "summary text", screenshots: [src] });
  const r = await call("GET", `/artifacts/${i.id}/${i.artifacts[0].name}`);
  assert.equal(r.status, 200);
  assert.equal(r.headers["content-type"], "image/png");
  assert.equal((await call("GET", `/artifacts/${i.id}/..%2Fdesk.db`)).status, 404);
  assert.equal((await call("GET", `/artifacts/${i.id}/other.png`)).status, 404);
});

test("LAN mode: other machines need the token, then the cookie", async () => {
  const lanPort = port + 1;
  const ip = (await import("../src/server.ts")).lanAddresses()[0];
  if (!ip) return; // no network interface in this environment
  const lan = startServer(desk, lanPort, "0.0.0.0", "s3cret-token");
  try {
    const get = (path: string, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; headers: Record<string, unknown> }>((resolve, reject) => {
        const r = request({ host: ip, port: lanPort, path, headers: { host: `${ip}:${lanPort}`, ...headers } }, (res) => {
          res.resume();
          res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers }));
        });
        r.on("error", reject);
        r.end();
      });
    assert.equal((await get("/api/items")).status, 401);
    assert.equal((await get("/?token=wrong")).status, 401);
    const login = await get("/?token=s3cret-token");
    assert.equal(login.status, 303);
    assert.equal(login.headers.location, "/");
    const cookie = String((login.headers["set-cookie"] as string[])[0]).split(";")[0];
    assert.equal((await get("/api/items", { cookie })).status, 200);
    assert.equal((await get("/api/items", { cookie, host: `evil.example:${lanPort}` })).status, 421);
  } finally {
    lan.close();
  }
});

test("refuses to listen beyond localhost without a token", () => {
  assert.throws(() => startServer(desk, port + 2, "0.0.0.0"));
});
