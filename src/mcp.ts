import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { Desk, type Item } from "./db.ts";

/**
 * One instance per agent session, launched over stdio by Claude Code or pi.
 * The lead's name comes from AGENT_DESK_LEAD so an agent can't file items as another lead.
 */
const lead = process.env.AGENT_DESK_LEAD;
if (!lead) {
  console.error("agent-desk mcp: set AGENT_DESK_LEAD to this agent's lead name (e.g. website)");
  process.exit(1);
}

const desk = new Desk();
const server = new McpServer({ name: "agent-desk", version: "0.1.0" });

const ok = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
const fail = (e: unknown) => ({
  isError: true,
  content: [{ type: "text" as const, text: (e as Error).message }],
});

/** What an agent gets back: everything except storage details. */
function view(i: Item) {
  return {
    id: i.id,
    kind: i.kind,
    title: i.title,
    status: i.status,
    answer: i.answer,
    answeredAt: i.answeredAt,
  };
}

const common = {
  title: z.string().min(3).max(120).describe("One line, what you need from Kevin."),
  summary: z
    .string()
    .min(10)
    .max(8000)
    .describe("Context, what you did, what you need. Plain text or light markdown. Lead with the ask."),
  priority: z
    .number()
    .int()
    .min(1)
    .max(4)
    .default(3)
    .describe("1 = blocking something urgent, 2 = blocking you, 3 = normal, 4 = whenever."),
  links: z
    .array(
      z.object({
        label: z.string().min(1).max(80),
        url: z.string().url().refine((u) => /^https?:\/\//i.test(u), "links must be http(s)"),
      }),
    )
    .max(10)
    .optional()
    .describe("PRs, preview deploys, CI runs."),
  confidence: z.number().min(0).max(1).optional().describe("How sure you are Kevin will agree with your recommendation."),
};

server.registerTool(
  "request_review",
  {
    title: "Request a review",
    description:
      "Put a finished piece of work (usually a PR) in Kevin's review queue. Attach screenshots and a short " +
      "video demo for anything user-visible. Do not wait: keep working and call get_answers later.",
    inputSchema: {
      ...common,
      recommendation: z.enum(["approve", "reject"]).optional().describe("What you expect Kevin to do."),
      screenshots: z.array(z.string()).max(10).optional().describe("Absolute paths to PNG/JPEG/WebP files."),
      video: z.string().optional().describe("Absolute path to a short .webm/.mp4 demo."),
      files: z.array(z.string()).max(10).optional().describe("Other absolute file paths to attach."),
    },
  },
  async (args) => {
    try {
      return ok(view(desk.add({ ...args, lead, kind: "review" })));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "request_decision",
  {
    title: "Ask for a decision",
    description:
      "Ask Kevin to choose between options. Use this only for choices you genuinely cannot make from your " +
      "charter and preferences. Give your recommendation and confidence. Do not wait for the answer.",
    inputSchema: {
      ...common,
      options: z.array(z.string().min(1).max(200)).min(2).max(6),
      recommendation: z.string().optional().describe("Must be exactly one of the options."),
    },
  },
  async (args) => {
    try {
      return ok(view(desk.add({ ...args, lead, kind: "decision" })));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "share_idea",
  {
    title: "Share an idea",
    description: "Suggest something Kevin hasn't asked for. Low priority by default. He can approve, reject or dismiss it.",
    inputSchema: { ...common, priority: common.priority.default(4) },
  },
  async (args) => {
    try {
      return ok(view(desk.add({ ...args, lead, kind: "idea" })));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "get_answers",
  {
    title: "Collect answers",
    description:
      "Return Kevin's answers to your items that you haven't collected yet, then mark them collected. " +
      "Call at the start of each work cycle and act on every answer. 'changes' means do what the comment says " +
      "and file a new review.",
    inputSchema: {},
  },
  async () => {
    try {
      return ok(desk.collectAnswers(lead).map(view));
    } catch (e) {
      return fail(e);
    }
  },
);

server.registerTool(
  "list_my_pending",
  {
    title: "List my pending items",
    description: "Items you have filed that Kevin hasn't answered yet. Check before filing to avoid duplicates.",
    inputSchema: {},
  },
  async () => ok(desk.pending().filter((i) => i.lead === lead).map(view)),
);

server.registerTool(
  "withdraw",
  {
    title: "Withdraw an item",
    description: "Remove one of your pending items from the queue because it is no longer needed.",
    inputSchema: { id: z.number().int(), reason: z.string().min(3).max(500) },
  },
  async ({ id, reason }) => {
    try {
      return ok(view(desk.withdraw(id, lead, reason)));
    } catch (e) {
      return fail(e);
    }
  },
);

await server.connect(new StdioServerTransport());
