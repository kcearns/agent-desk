# MCP tools

`src/mcp.ts` is a stdio MCP server. Each agent session runs its own copy, and every copy shares
`desk.db`.

- `AGENT_DESK_LEAD` (required) is the name the agent files under. It's set in the agent's config, not
  passed by the model, so an agent can't file as someone else.
- `AGENT_DESK_PROJECT` (optional) turns on the project tools for that project id only.
- Managers and leads get this config automatically from `src/manager.ts` and `src/lead.ts`.

## Queue tools (every agent)

| Tool | Arguments | What it does |
|---|---|---|
| `request_review` | `title`, `summary`, `priority` 1–4 (default 3), `links` (`http(s)` only, ≤10), `confidence` 0–1, `recommendation` (`approve`/`reject`), `screenshots` (paths), `video` (path), `files` (paths) | Files finished work for review. Files are copied into the desk. |
| `request_decision` | the common fields above, plus `options` (2–6), `recommendation` (must be one of the options) | Asks you to choose. |
| `share_idea` | the common fields; priority defaults to 4 | Suggests something unasked. |
| `get_answers` | none | Returns your answers this agent hasn't collected yet, and marks them collected. Each answer is returned once. |
| `list_my_pending` | none | This agent's unanswered items, so it doesn't file duplicates. |
| `withdraw` | `id`, `reason` | Pulls one of this agent's own pending items. |

Every tool returns immediately; agents never block waiting for you. Answers come back through
`get_answers`. For project managers, the server also nudges the session when you answer.

Priority: 1 means something is broken or urgent, 2 means it's blocking the agent, 3 is normal, and
4 is whenever.

Answer actions:

- `approve` and `reject` (reviews, ideas)
- `choose` with `choice` (decisions)
- `changes` with a required `comment`
- `dismiss`

Every answer is also appended to the `decisions` table, along with whether the agent's recommendation
matched.

## Project tools (managers only)

| Tool | Arguments | What it does |
|---|---|---|
| `get_project` | none | The project (brief, workdir, branch, status, cost), all tasks, and the last 30 log entries. |
| `add_tasks` | `tasks`: 1–30 items of `title`, `brief`, `verify`, optional `dependsOn` (earlier task numbers) and `template` (`desk-flash`, `desk-pro`, `desk-qwen`, `desk-opus`) | Appends to the plan. The batch is all or nothing. |
| `update_task` | `task`, optional `status` (`todo`, `running`, `review`, `done`, `failed`, `blocked`), optional `note` | Updates a task's card. Status changes are logged. |
| `log` | `text`, optional `task` | Adds a line to the activity log. |
| `set_project_status` | `status` (`planning`, `running`, `needs_you`, `done`) | `stopped` is reserved for you. |

## Connecting any other agent

Use this for an agent that isn't started by `manager.ts` or `lead.ts`.

**Claude Code**, in its project (writes `.mcp.json`):

```bash
claude mcp add agent-desk --scope project -e AGENT_DESK_LEAD=<name> \
  -- node ~/repos/agent-desk/src/mcp.ts
```

**pi** (`-l` writes `.pi/mcp.json` in the project):

```bash
pi mcp add -l agent-desk --env AGENT_DESK_LEAD=<name> -- node ~/repos/agent-desk/src/mcp.ts
```

Then give the agent [`lead-instructions.md`](lead-instructions.md) so it knows when to use the queue.
