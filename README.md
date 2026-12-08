# agent-desk

Hand a project to agents, watch it get built, and only get pulled in for decisions and the final review.

You describe what you want on a web page. A **manager** agent (Claude Code on Opus) plans it into
tasks and hands each task to a cheap **worker** (pi on DeepSeek or Qwen via OpenRouter). Each worker
runs in its own sandboxed git worktree. A **reviewer** on a different model checks every result
before the manager merges it. You follow along on a **project board**, and anything that needs you
lands in one **queue**: decisions, and the final review with screenshots and a demo video. You clear
the queue from the keyboard, from any machine on your network.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/project-dark.png">
  <img alt="A project page: the manager's live status, its sub-agents and recent actions, stats, and the task board" src="docs/images/project-light.png">
</picture>

<sub>Screenshots use made-up demo data.</sub>

```
 you ── New project ──▶ manager (Claude Opus) ── plans tasks ──▶ board
                            │      ▲
              hc run        │      │  report.md, review.md, cost
                            ▼      │
           workers (pi + DeepSeek/Qwen, sandboxed worktrees)
                            │
                  reviewer (different model) ── ACCEPT / CHANGES
                            │
           manager merges, verifies, captures screenshots/video
                            │
 you ◀── queue: decisions + final review ── approve / changes / reject
```

What this costs: managers use your Claude plan while they're working, and workers and reviewers bill
to OpenRouter per token. A small web app came to about $0.15 in worker spend, and a 7-task Astro
landing page to about $0.90. Nothing runs on a timer, and idle sessions cost nothing. See
[docs/architecture.md](docs/architecture.md#what-runs-and-what-it-costs).

## Quick start

Linux only, because of the bubblewrap sandbox. You need Node 24+ (built-in `node:sqlite` and TypeScript
type stripping), git, `bwrap`, Chromium at `/usr/bin/chromium` (for captures),
[herdr-core](https://github.com/herdrdev/herdr-core) (`hc`), [pi](https://pi.dev) logged in to
OpenRouter, and Claude Code.

```bash
git clone https://github.com/kcearns/agent-desk ~/repos/agent-desk && cd ~/repos/agent-desk
npm install
node src/worker.ts install-templates   # worker/reviewer templates → ~/.config/herdr-core/templates
cd ~/.agent-desk && claude             # once: "Yes, I trust this folder", then /exit
systemctl --user enable --now agent-desk   # see docs/operations.md for the unit file
```

Then open http://localhost:4747, go to **Projects → + New project**, and describe what you want.
[docs/operations.md](docs/operations.md) has the full setup, LAN access and troubleshooting.

## Using it

The page has a sidebar with **Dashboard**, **Projects**, **Queue** and **History**. It follows your system
light or dark setting, or you can pick one with the theme button. Every page has its own URL
(`#/projects/3`, `#/queue/12`), so links and the back button work. Collapse the sidebar to an icon rail
with the button at its foot or `[`; the browser remembers your choice. On a phone the sidebar folds into
a menu.

**Dashboard** (the default page). Range: 7, 30 or 90 days.

- **Headline:** worker spend (OpenRouter) for the range, plus today and all time.
- **Tiles:**
  - what's waiting on you
  - active projects
  - agents running now
  - first-review acceptance rate
  - how often agents predicted your answers
  - tasks done
- **Charts:**
  - spend per day (hover a column, or "Show as table")
  - spend by model, by worker template (including its reviews) and by project
- **Delivery:** task status, runs per task, review rounds, median worker run time, and your median
  response time.
- **Claude usage:** tokens used by managers and Opus workers. These are on your Claude plan, so the
  dashboard shows tokens, not dollars.
- **Live and recent:** what's running right now, and recent activity across projects.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/dashboard-dark.png">
  <img alt="The dashboard: worker spend, tiles for what's waiting and what's running, and spend per day" src="docs/images/dashboard-light.png">
</picture>

**Projects.** The Projects page shows a card per project with its progress and cost. "+ New project" takes a title, a description, and optionally an existing repo. With
no repo you get a new folder in `~/repos/desk-projects/`; with one, the work happens on a
`project/<id>-…` branch of it. A project's page shows:

- The manager's live status, and a warning if it's stuck on a dialog (also shown on its card in the
  Projects list).
- A message box. Messages are typed straight into the manager's session, so you can change the plan,
  answer a question, or ask for more.
- The board: To do, Working, In review, Done, Failed/blocked. Each card shows the template used, the
  attempts and the cost. Click a card to open it in a window: its brief, verify steps, activity, and
  each worker run's report, review and changes.
- This project's items on your queue, and the activity log.
- Stop, and Restart manager. Managers exit by themselves when a project is done; restart one to ask
  for follow-ups.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/task-dark.png">
  <img alt="A task window: the brief, verify steps, the worker run with its report, review and changes, and the activity" src="docs/images/task-light.png">
</picture>

**Queue.** Everything waiting on you, most urgent first. Answers go straight to the manager that asked.

| Key | Action |
|---|---|
| `j` / `k` | next / previous |
| `a` / `r` | approve / reject (reviews, ideas) |
| `1`–`6` | choose an option (decisions) |
| `c` | write a comment, sent with your next action |
| `x` or Ctrl+Enter in the comment box | request changes (needs a comment) |
| `d` | dismiss |
| `g` then `d` / `p` / `q` / `h` | go to Dashboard / Projects / Queue / History |
| `[` | collapse / expand the sidebar |
| `?` | help |

Agent-written summaries and briefs are rendered as markdown: paragraphs, lists, bold, `code` and links.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/review-dark.png">
  <img alt="The queue with a final review selected: the summary, the agent's recommendation, a link to the branch, and a screenshot" src="docs/images/review-light.png">
</picture>

On a phone:

<p>
  <img alt="The dashboard on a phone" src="docs/images/dashboard-mobile.png" width="260">
  &nbsp;
  <img alt="A project page on a phone" src="docs/images/project-mobile.png" width="260">
</p>

**Watching or taking over.** Every agent is a terminal in hc: `hc ls`, `hc attach pm-3` for the manager
(Ctrl+\ detaches), `hc attach t2-build-the-ui-1a2b` for a worker.

## Docs

| | |
|---|---|
| [Architecture](docs/architecture.md) | Components, processes, data on disk, the database, what runs and what it costs. |
| [Projects](docs/projects.md) | The project lifecycle: planning, the task loop, review, delivery, messages, follow-ups. |
| [Workers](docs/workers.md) | `worker.ts`, the templates, the review step, cost tracking. |
| [Security](docs/security.md) | The web server, the worker sandbox, what agents can and can't do. |
| [Operations](docs/operations.md) | Setup, systemd, LAN access, configuration, troubleshooting, cleanup. |
| [MCP tools](docs/mcp.md) | The tools agents use to file items and run projects. |
| [Leads](docs/leads.md) | Long-running agents that look after one area (optional; none run by default). |

Developing on this repo? Read [CLAUDE.md](CLAUDE.md).

## Roadmap

Done:

1. Queue, MCP tools and the decision log.
2. Workers on hc, sandboxed, with cost tracking.
3. Leads, with an example website maintenance lead.
4. Screenshots and video on reviews (`src/capture.ts`).
5. Projects: manager, reviewer, board.

Next:

- A chief of staff that distils the decision log into `preferences.md`, so managers predict your
  answers. The header already tracks how often agents' recommendations match your choices.
- Voice: push-to-talk with local Whisper into the comment and message boxes.
- A network sandbox for workers (they can currently reach the internet).

## License

[MIT](LICENSE)
