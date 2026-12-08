import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { Desk, type Item } from "./db.ts";
import { PROJECT_STATUSES, Projects, TASK_STATUSES } from "./projects.ts";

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
  title: z.string().min(3).max(120).describe("One line, what you need from the user."),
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
  confidence: z.number().min(0).max(1).optional().describe("How sure you are the user will agree with your recommendation."),
};

server.registerTool(
  "request_review",
  {
    title: "Request a review",
    description:
      "Put a finished piece of work (usually a PR) in the user's review queue. Attach screenshots and a short " +
      "video demo for anything user-visible. Do not wait: keep working and call get_answers later.",
    inputSchema: {
      ...common,
      recommendation: z.enum(["approve", "reject"]).optional().describe("What you expect the user to do."),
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
      "Ask the user to choose between options. Use this only for choices you genuinely cannot make from your " +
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
    description: "Suggest something the user hasn't asked for. Low priority by default. They can approve, reject or dismiss it.",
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
      "Return the user's answers to your items that you haven't collected yet, then mark them collected. " +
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
    description: "Items you have filed that the user hasn't answered yet. Check before filing to avoid duplicates.",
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

/**
 * Project tools, only for a project's manager (AGENT_DESK_PROJECT set in its config, like the lead name).
 */
const projectId = Number(process.env.AGENT_DESK_PROJECT ?? 0);
if (projectId) {
  const projects = new Projects(desk);
  if (!projects.get(projectId)) {
    console.error(`agent-desk mcp: no project ${projectId}`);
    process.exit(1);
  }
  const guard = async (fn: () => unknown) => {
    try {
      return ok(fn());
    } catch (e) {
      return fail(e);
    }
  };

  server.registerTool(
    "get_project",
    {
      title: "Get the project",
      description: "The project brief, its working directory, the plan with each task's status, and the recent activity log.",
      inputSchema: {},
    },
    async () =>
      guard(() => ({ project: projects.get(projectId), tasks: projects.tasks(projectId), recent: projects.events(projectId, 30) })),
  );

  server.registerTool(
    "add_tasks",
    {
      title: "Add tasks to the plan",
      description:
        "Append tasks to the project plan (the board). Tasks are numbered in order; dependsOn refers to earlier task numbers.",
      inputSchema: {
        tasks: z
          .array(
            z.object({
              title: z.string().min(3).max(120),
              brief: z.string().min(20).max(12000).describe("Complete instructions for a worker who sees only this and the repo."),
              verify: z.string().min(5).max(2000).describe("Exact commands or checks that prove it works."),
              dependsOn: z.array(z.number().int().min(1)).max(20).optional(),
              template: z.enum(["desk-flash", "desk-pro", "desk-qwen", "desk-opus"]).optional(),
            }),
          )
          .min(1)
          .max(30),
      },
    },
    async ({ tasks }) => guard(() => projects.addTasks(projectId, tasks).map((t) => ({ task: t.seq, title: t.title }))),
  );

  server.registerTool(
    "update_task",
    {
      title: "Update a task",
      description:
        "Set a task's status on the board (worker.ts already sets running and review). Use done after merging and verifying, failed or blocked with a note saying why.",
      inputSchema: {
        task: z.number().int().min(1),
        status: z.enum(TASK_STATUSES).optional(),
        note: z.string().max(2000).optional(),
      },
    },
    async ({ task, status, note }) =>
      guard(() => {
        const t = projects.updateTask(projectId, task, { status, note });
        if (status) projects.log(projectId, task, "manager", `task ${task} → ${status}${note ? `: ${note}` : ""}`);
        return { task: t.seq, status: t.status };
      }),
  );

  server.registerTool(
    "log",
    {
      title: "Log to the board",
      description: "Add a line to the project's activity log: decisions, assumptions, re-plans, surprises. Not routine steps.",
      inputSchema: { text: z.string().min(3).max(4000), task: z.number().int().min(1).optional() },
    },
    async ({ text, task }) => guard(() => (projects.log(projectId, task ?? null, "manager", text), { logged: true })),
  );

  server.registerTool(
    "set_project_status",
    {
      title: "Set the project status",
      description: "planning → running → needs_you (final review filed) → done. stopped is for the user.",
      inputSchema: { status: z.enum(PROJECT_STATUSES.filter((s) => s !== "stopped") as ["planning", "running", "needs_you", "done"]) },
    },
    async ({ status }) =>
      guard(() => {
        projects.setStatus(projectId, status);
        projects.log(projectId, null, "manager", `project → ${status}`);
        return { status };
      }),
  );
}

await server.connect(new StdioServerTransport());
