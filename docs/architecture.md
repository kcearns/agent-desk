# Architecture

## Components

| Piece | File | Runs as | Talks to |
|---|---|---|---|
| Web server and UI | `src/server.ts`, `public/` | the `agent-desk` systemd user service | SQLite, `hc` (to start, message and stop managers) |
| Queue and decision log | `src/db.ts` | a library | SQLite |
| Projects, tasks and the activity log | `src/projects.ts` | a library | SQLite, git (creating project repos and worktrees) |
| MCP server | `src/mcp.ts` | one stdio process per agent session | SQLite |
| Manager launcher | `src/manager.ts`, `manager/charter.md` | called by the server | `hc` |
| Worker CLI | `src/worker.ts`, `templates/` | called by managers (and leads) through Bash | `hc`, git, SQLite |
| Sandbox | `src/sandbox.ts` | wraps pi workers and reviewers | `bwrap` |
| Capture | `src/capture.ts` | called by managers | Chromium (playwright-core) |
| Lead launcher | `src/lead.ts`, `leads/<name>/` | run by hand | `hc` |
| Environment scrubber | `bin/clean-env` | wraps every Claude Code launch | |

[herdr-core](https://github.com/herdrdev/herdr-core) (`hc`) does the process management. Every agent
runs in an hc terminal that outlives whoever started it. hc reports each agent's status (`idle`,
`working`, `done`, `blocked`, `error`), delivers the first message once the agent is ready, and lets
you `hc attach` to watch or take over. hc itself runs as two systemd user services (`hc-serve-*`,
`hc-hold-*`). Its installer turned on lingering, so they survive logout.

## Who starts what

```
agent-desk service (node src/server.ts)
 └─ POST /api/projects ─▶ hc run pm-<id>: bin/clean-env env AGENT_DESK_DIR=… claude --model opus …
                              │  (cwd ~/.agent-desk/projects/<id>, --add-dir <project repo>)
                              ├─ MCP: node src/mcp.ts  (AGENT_DESK_LEAD=project-<id>, AGENT_DESK_PROJECT=<id>)
                              └─ Bash: node src/worker.ts start …
                                     └─ hc run t<n>-<slug>: template desk-flash
                                          └─ node src/sandbox.ts -- pi --model …   (bwrap)
                                 node src/worker.ts review …
                                     └─ hc run t<n>-<slug>-rv: template desk-review
```

Workers started from a manager's shell become its hc children: they end if the manager ends, and
`hc wait --children` works. The server never runs a model itself. It only calls `hc run`, `hc send`,
`hc get` and `hc kill`.

## Data on disk

```
~/.agent-desk/                         AGENT_DESK_DIR
  desk.db                              SQLite (WAL). Shared by the server and every MCP process
  token                                LAN access token (0600), created on first LAN start
  artifacts/<item>/NN-name.ext         screenshots/videos/files copied in when an item is filed
  projects/<id>/                       the manager's state folder and working directory
    manager-prompt.md, mcp.json        generated at launch
    notes.md                           the manager's own notes (survive restarts)
    capture/                           screenshots/video for the final review
    wt/                                the project worktree (existing-repo projects only)
  runs/<name>/                         one per worker run
    run.json                           repo, branch, base, template, task, status, cost, project/task
    wt/                                the worker's git worktree (removed on finish)
    report.md, review.md               written by the worker and the reviewer
    sessions/                          pi session logs: the source of cost figures
    pi-agent/                          the worker's private pi config (auth copy deleted on finish)
  leads/<name>/                        lead state: notes.md, system-prompt.md, mcp.json

~/repos/desk-projects/<id>-<slug>/     new projects' git repos (AGENT_DESK_PROJECTS)
~/.config/herdr-core/templates/        installed templates (from templates/ via install-templates)
```

Branches: workers commit to `desk/<name>` in the project repo. Managers merge those into `main` (new
projects) or `project/<id>-<slug>` (existing repos) with `--no-ff`, so each task stays one merge.

## Database

`items`: the queue. Kinds are `review`, `decision` and `idea`. Status is `pending`, `answered` or
`withdrawn`. `lead` is who filed it: a lead name or `project-<id>`. `acknowledged_at` is set when
the agent collects the answer with `get_answers`.

`decisions`: append-only, one row per answer. `matched` is 1 or 0 when the agent made a
recommendation (for a decision, whether you chose that option; for a review, whether you
approved/rejected as predicted), and NULL otherwise. This is the raw material for preference learning.
The header's "agents predicted X/Y" is computed over the last 100 rows.

`projects`, `tasks`, `events`: the board. Tasks have a per-project `seq` (1, 2, …), `depends_on` (earlier
seqs only), `status` (`todo`, `running`, `review`, `done`, `failed`, `blocked`), `runs` (worker run names),
`attempts` and `cost_usd`. `events` is the activity log.

## Status flows

```
project: planning ─▶ running ─▶ needs_you ─▶ done
              (manager sets these; stopped is set by you)

task:    todo ─▶ running ─▶ review ─▶ done
                   ▲          │
                   └─ changes ┘   (failed / blocked, set by the manager)
```

`worker.ts` moves a task to `running` on start and to `review` when a review starts, and adds costs
when the run finishes or is discarded. The manager sets `done`, `failed` and `blocked` through MCP.

## Push, not poll

- When you answer a queue item filed by `project-<id>`, the server types
  `[Kevin, via Agent Desk] I answered queue item #n … Call get_answers.` into that manager. Board
  messages arrive the same way.
- Every 30 seconds the server stops the manager of any `done` project that isn't working or blocked.
- The UI polls the API every 4 seconds. It skips polling while you're typing, and only redraws a
  panel when its data changed.

## What runs and what it costs

Always running, never calls a model: the `agent-desk` service and the two hc services.

Per project, while it's active: one Claude Code session (Opus, on your Claude plan). It only uses
tokens while it's working through a turn. Waiting in `hc wait` or idle at its prompt costs nothing. It
exits once the project is done.

Per task: pi workers and reviewers on OpenRouter, billed per token, only while they run. The board
shows each task's cost, summed from the pi session logs (worker and reviewer passes together).

Nothing is scheduled. Work starts only when you create a project, message a manager, answer one of
its items, or start a lead.
