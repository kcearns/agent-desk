#!/usr/bin/env node
// Stand-in for hc in tests: logs calls, answers like hc --json.
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2).filter((a) => a !== "--json");
appendFileSync(process.env.FAKE_HC_LOG, JSON.stringify(args) + "\n");
const out = {
  templates: { templates: [{ name: "desk-flash" }] },
  run: { address: "t1", first_message: { sent: true } },
  get: { address: "t1", state: "live", status: { app: "pi", state: process.env.FAKE_HC_STATE ?? "done" } },
  send: { sent: true },
  ls: { terminals: JSON.parse(process.env.FAKE_HC_LS ?? "[]") },
}[args[0]] ?? {};
console.log(JSON.stringify(out));
