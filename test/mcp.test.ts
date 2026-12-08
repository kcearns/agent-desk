import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Desk } from "../src/db.ts";

test("an agent files, the user answers, the agent collects", async () => {
  const dir = mkdtempSync(join(tmpdir(), "desk-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [new URL("../src/mcp.ts", import.meta.url).pathname],
    env: { ...process.env, AGENT_DESK_DIR: dir, AGENT_DESK_LEAD: "website" } as Record<string, string>,
  });
  const client = new Client({ name: "test", version: "0" });
  await client.connect(transport);
  try {
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(tools, ["get_answers", "list_my_pending", "request_decision", "request_review", "share_idea", "withdraw"]);

    const res = await client.callTool({
      name: "request_decision",
      arguments: { title: "Which slug?", summary: "Two options for the new post slug.", options: ["a", "b"], recommendation: "a", confidence: 0.7 },
    });
    const { id } = JSON.parse((res.content as { text: string }[])[0].text);

    const bad = await client.callTool({ name: "request_decision", arguments: { title: "x?", summary: "only one option", options: ["a"] } });
    assert.equal(bad.isError, true);

    const js = await client.callTool({
      name: "request_review",
      arguments: { title: "xss link", summary: "should be refused", links: [{ label: "x", url: "javascript:alert(1)" }] },
    });
    assert.equal(js.isError, true);

    new Desk(dir).answer(id, { action: "choose", choice: "b", comment: "shorter" });

    const got = JSON.parse(((await client.callTool({ name: "get_answers", arguments: {} })).content as { text: string }[])[0].text);
    assert.equal(got.length, 1);
    assert.deepEqual(got[0].answer, { action: "choose", choice: "b", comment: "shorter" });
  } finally {
    await client.close();
  }
});
