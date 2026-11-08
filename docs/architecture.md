# Architecture

## Components

| Piece | File | Runs as | Talks to |
|---|---|---|---|
| Web server and UI | `src/server.ts`, `public/` (`index.html`, `style.css`, `js/*.js`) | the `agent-desk` systemd user service | SQLite, `hc` (to start, message and stop managers) |
| Dashboard metrics | `src/metrics.ts` | a library, called on each `/api/dashboard` request | run folders, Claude Code transcripts, SQLite, `hc ls` |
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

## The web UI

The UI is plain ES modules in `public/js/`, with no build step and no framework. The server serves
`/js/<name>.js` for lowercase names only, so nothing outside that folder can be reached.

| Module | |
|---|---|
| `main.js` | Hash routing (`#/dashboard`, `#/projects[/new|/<id>]`, `#/queue[/<id>]`, `#/history[/<id>]`, and the old `#project-<id>`), the sidebar, the theme, global keys, and polling every 4 s |
| `dashboard.js` | The dashboard page |
| `projects.js` | The projects index, the new-project form, and a project's page |
| `queue.js` | Queue and history, with their keyboard shortcuts |
| `charts.js` | Column chart, ranked bars and segmented bar: hand-built SVG/HTML with tooltips and a table view |
| `dom.js` | `el()`/`svg()` builders (text only through `textContent`), formatting, the API helper, and the markdown subset |

Polling only redraws a view when its data changed. It also skips redrawing while you're typing or
a video is playing.

Theme and chart colours follow a validated data-viz palette, defined as tokens at the top of
`style.css` for both modes:

- one series colour (`--series-1`)
- status colours for good, warning and critical, always paired with a text label
- hairline gridlines

The CSP forbids inline styles. Charts set sizes through the CSSOM (`el.style.width`), which the CSP
allows, and colour comes from classes.

## API

| Method | Path | |
|---|---|---|
| GET | `/api/items`, `/api/history`, `/api/stats` | the queue, answered items, and header stats |
| GET | `/api/dashboard?days=7..90` | everything on the dashboard (`src/metrics.ts`) |
| GET | `/api/projects/<id>/tasks/<seq>` | one task with its activity and its worker runs, including each run's `report.md` and `review.md` (`src/live.ts`) |
| GET | `/api/projects/<id>/live` | the manager's live view: status, recent actions from its transcript, sub-agents from hc, and stats (`src/live.ts`) |
| GET | `/api/projects`, `/api/projects/<id>` | the project list (with task counts and manager status), and one project with its tasks, events, items and manager |
| GET | `/artifacts/<item>/<name>` | an attached file, if recorded on that item |
| POST | `/api/items/<id>/answer` | `{action, choice?, comment?}` |
| POST | `/api/projects` | `{title, brief, repo?}`. Creates the project and starts its manager. |
| POST | `/api/projects/<id>/message`, `/stop`, `/restart` | message, stop, or restart the manager |

Every POST needs `X-Agent-Desk: 1` and a JSON body; see [security](security.md).

## Metrics

`src/metrics.ts` computes the dashboard on request from data that already exists, so there's no
separate store to keep in sync:

- **OpenRouter spend** comes from the pi session logs in `runs/*/sessions/`. Every assistant message
  carries its usage and `cost.total`. Spend is attributed to the day the tokens were used, to the
  message's model, and to the run's template and project. Worker and reviewer sessions share a run's
  folder, so a template's spend includes its reviews.
- **Claude tokens** come from Claude Code's transcripts in `~/.claude/projects/<cwd with
  non-alphanumerics as ->/`. Managers map from `projects/<id>`, and `desk-opus` workers from
  `runs/<name>/wt`. A response split over several lines counts once (by message id). Tokens are
  input, output, cache read and cache write. There are no dollars, because it's the Claude plan.
- **Review quality** comes from the reviewer events `worker.ts` logs (`review N of <run>: VERDICT`).
  First-review acceptance is the share of runs whose review 1 was ACCEPT.
- **Run duration** comes from `run.json`'s `startedAt` to `finishedAt`. **Response time** is each
  answered item's `created_at` to `answered_at`.
- **Live agents** come from `hc ls`, classified by name: `pm-<id>` is a manager, `*-rv` a reviewer,
  `lead-*` a lead, and known runs are workers.

Parsed session files are cached by size and mtime, so repeat requests only parse files that changed.
The real desk takes about 50 ms.

## What runs and what it costs

Always running, never calls a model: the `agent-desk` service and the two hc services.

Per project, while it's active: one Claude Code session (Opus, on your Claude plan). It only uses
tokens while it's working through a turn. Waiting in `hc wait` or idle at its prompt costs nothing. It
exits once the project is done.

Per task: pi workers and reviewers on OpenRouter, billed per token, only while they run. The board
shows each task's cost, summed from the pi session logs (worker and reviewer passes together).

Nothing is scheduled. Work starts only when you create a project, message a manager, answer one of
its items, or start a lead.
