import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";
import { Desk, type Answer } from "./db.ts";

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

export function startServer(desk: Desk, port: number, host = "127.0.0.1") {
  const publicDir = new URL("../public/", import.meta.url).pathname;
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

  const server = createServer(async (req, res) => {
    try {
      // Reject DNS-rebinding: only answer requests addressed to localhost.
      if (!allowedHosts.has(req.headers.host ?? "")) return send(res, 421, "wrong host");

      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
      const path = url.pathname;

      if (req.method === "POST") {
        // A custom header forces a CORS preflight, which we never approve,
        // so other sites open in your browser cannot answer items.
        if (req.headers["x-agent-desk"] !== "1") return send(res, 403, "missing X-Agent-Desk header");
        if (!req.headers["content-type"]?.startsWith("application/json")) return send(res, 415, "json only");
        const m = path.match(/^\/api\/items\/(\d+)\/answer$/);
        if (!m) return send(res, 404, "not found");
        const body = (await readJson(req)) as Answer;
        try {
          return send(res, 200, desk.answer(Number(m[1]), body));
        } catch (e) {
          return send(res, 400, { error: (e as Error).message });
        }
      }

      if (req.method !== "GET") return send(res, 405, "method not allowed");

      if (path === "/favicon.ico") return send(res, 204, "");
      if (path === "/api/items") return send(res, 200, desk.pending());
      if (path === "/api/history") return send(res, 200, desk.recent());
      if (path === "/api/stats") return send(res, 200, desk.stats());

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
        "/app.js": ["app.js", "text/javascript; charset=utf-8"],
        "/style.css": ["style.css", "text/css; charset=utf-8"],
      };
      const s = statics[path];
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

  server.listen(port, host);
  return server;
}

if (import.meta.main) {
  const port = Number(process.env.AGENT_DESK_PORT ?? 4747);
  const desk = new Desk();
  startServer(desk, port);
  console.log(`agent-desk: http://localhost:${port}  (data: ${desk.dir})`);
}
