import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createReadStream, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { hostname, networkInterfaces } from "node:os";
import { extname, join } from "node:path";
import { Desk, type Answer } from "./db.ts";
import { managerStatus, messageManager, startManager, stopManager } from "./manager.ts";
import { projectLive, taskDetail } from "./live.ts";
import { dashboard } from "./metrics.ts";
import { projectLead, Projects } from "./projects.ts";

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".webm": "video/webm",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
};

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
};

const PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; media-src 'self'; " +
  "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const json = typeof body !== "string";
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": json ? "application/json" : "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(json ? JSON.stringify(body) : body);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) throw new Error("body too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/** This machine's IPv4 LAN addresses. */
export function lanAddresses(): string[] {
  return Object.values(networkInterfaces())
    .flat()
    .filter((a) => a && a.family === "IPv4" && !a.internal)
    .map((a) => a!.address);
}

/** Read the LAN access token from the desk dir, creating it (mode 0600) on first use. */
export function loadToken(dir: string): string {
  const file = join(dir, "token");
  if (existsSync(file)) return readFileSync(file, "utf8").trim();
  const token = randomBytes(24).toString("base64url");
  writeFileSync(file, token + "\n", { mode: 0o600 });
  return token;
}

function sameSecret(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
}

/**
 * host: interface to bind. Anything other than loopback also accepts this machine's LAN
 * addresses and hostname, and then `token` is required from every non-loopback client.
 */
/** Stop the manager of every done project that isn't in the middle of a turn. */
export function stopFinishedManagers(projects: Projects): number[] {
  const stopped: number[] = [];
  for (const p of projects.list()) {
    if (p.status !== "done") continue;
    const m = managerStatus(p.id);
    if (m?.state !== "live" || m.status === "working" || m.status === "blocked") continue;
    try {
      stopManager(p.id);
      projects.log(p.id, null, "desk", "Project done: stopped the manager. Restart it from here for follow-ups.");
      stopped.push(p.id);
    } catch {
      // try again on the next sweep
    }
  }
  return stopped;
}

export function startServer(desk: Desk, port: number, host = "127.0.0.1", token?: string) {
  const publicDir = new URL("../public/", import.meta.url).pathname;
  const projects = new Projects(desk);

  /** Tell a project's manager about an answer right away, instead of on its next look at the queue. */
  function nudgeManager(itemId: number) {
    const item = desk.get(itemId);
    const m = item?.lead.match(/^project-(\d+)$/);
    if (!item || !m) return;
    try {
      const a = item.answer!;
      messageManager(Number(m[1]), `I answered queue item #${item.id} ("${item.title}"): ${a.action}${a.choice ? ` → ${a.choice}` : ""}. Call get_answers.`);
    } catch {
      // Manager not running or busy with a dialog: it picks the answer up with get_answers later.
    }
  }

  function projectDetail(id: number) {
    const project = projects.get(id);
    if (!project) return null;
    const lead = projectLead(id);
    const items = desk.db
      .prepare("SELECT id, kind, title, status, answer_action AS action FROM items WHERE lead = ? ORDER BY id DESC LIMIT 50")
      .all(lead);
    return { project, tasks: projects.tasks(id), events: projects.events(id, 150), items, manager: managerStatus(id) };
  }
  const names = ["127.0.0.1", "localhost"];
  if (!LOOPBACK.has(host)) {
    if (!token) throw new Error("a token is required when listening beyond localhost");
    const h = hostname();
    names.push(h, `${h}.local`, ...lanAddresses());
    if (host !== "0.0.0.0") names.push(host);
  }
  const allowedHosts = new Set(names.map((n) => `${n}:${port}`));
  // Cookies aren't scoped by port, so two desks on one host need different cookie names.
  const COOKIE = `agent_desk_token_${port}`;

  const server = createServer(async (req, res) => {
    try {
      // Reject DNS-rebinding: only answer requests addressed to this machine by a known name.
      if (!allowedHosts.has(req.headers.host ?? "")) return send(res, 421, "wrong host");

      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
      const path = url.pathname;

      // Clients on other machines need the token: once via ?token=, then an HttpOnly cookie.
      if (token && !LOOPBACK.has(req.socket.remoteAddress ?? "")) {
        if (req.method === "GET" && sameSecret(url.searchParams.get("token") ?? undefined, token)) {
          res.writeHead(303, {
            ...SECURITY_HEADERS,
            "Set-Cookie": `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`,
            Location: path,
          });
          return res.end();
        }
        if (!sameSecret(cookieValue(req.headers.cookie, COOKIE), token)) {
          return send(res, 401, "Open the URL with ?token=… printed when the server started (also in ~/.agent-desk/token).");
        }
      }

      if (req.method === "POST") {
        // A custom header forces a CORS preflight, which we never approve,
        // so other sites open in your browser cannot answer items.
        if (req.headers["x-agent-desk"] !== "1") return send(res, 403, "missing X-Agent-Desk header");
        if (!req.headers["content-type"]?.startsWith("application/json")) return send(res, 415, "json only");
        const body = (await readJson(req)) as Record<string, unknown>;
        const str = (k: string) => (typeof body[k] === "string" ? (body[k] as string) : "");
        try {
          const m = path.match(/^\/api\/items\/(\d+)\/answer$/);
          if (m) {
            const item = desk.answer(Number(m[1]), body as unknown as Answer);
            nudgeManager(item.id);
            return send(res, 200, item);
          }
          if (path === "/api/projects") {
            const p = projects.create({ title: str("title"), brief: str("brief"), repo: str("repo") || undefined });
            try {
              startManager(desk, p);
              projects.log(p.id, null, "desk", "Manager started");
            } catch (e) {
              projects.log(p.id, null, "desk", `Manager failed to start: ${(e as Error).message}`);
            }
            return send(res, 200, projectDetail(p.id));
          }
          const pm = path.match(/^\/api\/projects\/(\d+)\/(message|stop|restart)$/);
          if (pm) {
            const id = Number(pm[1]);
            const p = projects.get(id);
            if (!p) return send(res, 404, { error: "no such project" });
            if (pm[2] === "message") {
              const text = str("text").trim();
              if (!text || text.length > 4000) return send(res, 400, { error: "write a message (up to 4000 characters)" });
              messageManager(id, text);
              projects.log(id, null, "you", text);
            } else if (pm[2] === "stop") {
              stopManager(id);
              projects.setStatus(id, "stopped");
              projects.log(id, null, "you", "Stopped the project");
            } else {
              if (managerStatus(id)?.state === "live") return send(res, 409, { error: "the manager is already running" });
              stopManager(id);
              startManager(desk, p, true);
              if (p.status === "stopped") projects.setStatus(id, "running");
              projects.log(id, null, "you", "Restarted the manager");
            }
            return send(res, 200, projectDetail(id));
          }
          return send(res, 404, "not found");
        } catch (e) {
          const err = e as Error & { stderr?: string };
          return send(res, 400, { error: (err.stderr?.toString() || err.message).trim() });
        }
      }

      if (req.method !== "GET") return send(res, 405, "method not allowed");

      if (path === "/favicon.ico") return send(res, 204, "");
      if (path === "/api/items") return send(res, 200, desk.pending());
      if (path === "/api/history") return send(res, 200, desk.recent());
      if (path === "/api/stats") return send(res, 200, desk.stats());
      if (path === "/api/dashboard") {
        const days = Math.min(90, Math.max(7, Number(url.searchParams.get("days")) || 30));
        return send(res, 200, dashboard(desk, projects, { days }));
      }
      if (path === "/api/projects") {
        return send(
          res,
          200,
          projects.list().map((p) => ({
            ...p,
            tasks: projects.tasks(p.id).reduce<Record<string, number>>((acc, t) => ((acc[t.status] = (acc[t.status] ?? 0) + 1), acc), {}),
            manager: ["done", "stopped"].includes(p.status) ? null : managerStatus(p.id),
          })),
        );
      }
      const pl = path.match(/^\/api\/projects\/(\d+)\/live$/);
      if (pl) {
        const d = projectLive(desk, projects, Number(pl[1]));
        return d ? send(res, 200, d) : send(res, 404, { error: "no such project" });
      }
      const pt = path.match(/^\/api\/projects\/(\d+)\/tasks\/(\d+)$/);
      if (pt) {
        const d = taskDetail(desk, projects, Number(pt[1]), Number(pt[2]));
        return d ? send(res, 200, d) : send(res, 404, { error: "no such task" });
      }
      const pd = path.match(/^\/api\/projects\/(\d+)$/);
      if (pd) {
        const d = projectDetail(Number(pd[1]));
        return d ? send(res, 200, d) : send(res, 404, { error: "no such project" });
      }

      const art = path.match(/^\/artifacts\/(\d+)\/([A-Za-z0-9_.-]+)$/);
      if (art) {
        const item = desk.get(Number(art[1]));
        // Only serve names the desk itself recorded for that item.
        if (!item?.artifacts.some((a) => a.name === art[2])) return send(res, 404, "not found");
        const file = desk.artifactPath(item.id, art[2]);
        const type = MIME[extname(file).toLowerCase()] ?? "application/octet-stream";
        const headers: Record<string, string> = {
          ...SECURITY_HEADERS,
          "Content-Type": type,
          "Content-Length": String(statSync(file).size),
          "Content-Security-Policy": "default-src 'none'; sandbox",
        };
        if (type === "application/octet-stream") headers["Content-Disposition"] = "attachment";
        res.writeHead(200, headers);
        return createReadStream(file).pipe(res);
      }

      const statics: Record<string, [string, string]> = {
        "/": ["index.html", "text/html; charset=utf-8"],
        "/style.css": ["style.css", "text/css; charset=utf-8"],
      };
      // UI modules: public/js/<name>.js, names checked so nothing outside that folder is reachable.
      const js = path.match(/^\/js\/([a-z][a-z0-9-]*\.js)$/);
      const s = js ? ([`js/${js[1]}`, "text/javascript; charset=utf-8"] as [string, string]) : statics[path];
      if (s && existsSync(join(publicDir, s[0]))) {
        return send(res, 200, readFileSync(join(publicDir, s[0]), "utf8"), {
          "Content-Type": s[1],
          "Content-Security-Policy": PAGE_CSP,
        });
      }
      return send(res, 404, "not found");
    } catch (e) {
      return send(res, 500, { error: (e as Error).message });
    }
  });

  // Managers of finished projects exit once they've gone quiet, so idle Opus sessions don't pile up.
  // "Restart manager" on the board brings one back for follow-ups.
  const sweep = setInterval(() => stopFinishedManagers(projects), 30_000);
  sweep.unref();
  server.on("close", () => clearInterval(sweep));

  server.listen(port, host);
  return server;
}

if (import.meta.main) {
  const port = Number(process.env.AGENT_DESK_PORT ?? 4747);
  const host = process.env.AGENT_DESK_HOST ?? "127.0.0.1";
  const desk = new Desk();
  const token = LOOPBACK.has(host) ? undefined : loadToken(desk.dir);
  startServer(desk, port, host, token);
  console.log(`agent-desk: http://localhost:${port}  (data: ${desk.dir})`);
  if (token) {
    for (const ip of lanAddresses()) console.log(`  from your network: http://${ip}:${port}/?token=${token}`);
    console.log("  plain HTTP: only use this on a network you trust.");
  }
}
