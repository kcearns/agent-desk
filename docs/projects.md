# Projects

A project is something you hand over: "build a landing page for a bakery in Astro", or "add search to
this repo". One manager agent owns it from plan to delivery. The manager's full instructions are in
[`manager/charter.md`](../manager/charter.md); this page is the overview.

## Starting one

On the **Projects** tab, click **+ New project**:

- **Title**: 3–120 characters.
- **What do you want?**: the brief. Say what should exist when it's done: who it's for, the pages or
  features, the constraints (stack, hosting, style), and how you'd check it works. The manager asks
  about important gaps and notes its other assumptions in the activity log.
- **Existing repo** (optional): a path to a git repo. The project gets a worktree at
  `~/.agent-desk/projects/<id>/wt` on a new branch, `project/<id>-<slug>`, and your checkout is left
  alone. With no repo, the project gets a new repo at `~/repos/desk-projects/<id>-<slug>` with one
  empty commit.

Submitting it creates the project, then starts the manager `pm-<id>` in hc (`src/manager.ts`).

## The manager

The manager is Claude Code on Opus, launched with:

- `--append-system-prompt-file`: the charter, filled in with this project's id, paths and branch.
- `--mcp-config`: the agent-desk MCP server, with the project tools enabled (`AGENT_DESK_PROJECT`).
- `--permission-mode auto`, an allowlist of the commands it needs, and a denylist (no `git push`,
  no deploys, no `hc server`). See [security](security.md#managers).
- Working directory `~/.agent-desk/projects/<id>`, with the project repo added via `--add-dir`. This
  is so one folder trust on `~/.agent-desk` covers every project; see
  [operations](operations.md#folder-trust).

## Lifecycle

**1. Plan.** The manager reads the brief with `get_project`. If a choice would change the plan
materially, like the framework, the hosting, or the scope, it files a `request_decision` with options
and a recommendation. Otherwise it decides and logs the assumption. Then it writes the plan with
`add_tasks`. Each task has:

- a title
- a **brief** written for a worker who sees nothing else
- **verify** commands
- **dependsOn** (earlier tasks)
- a **template**

Early tasks lay foundations (scaffold, test command) so later workers have something to verify
against.

**2. Task loop.** Every task whose dependencies are done can start, with up to 4 workers at once:

```
worker.ts start --project P --task N --template desk-flash "<brief + verify>"   → t<N>-<slug>
hc wait t<N>-<slug>
worker.ts review t<N>-<slug>      → reviewer t<N>-<slug>-rv, a different model, same worktree
hc wait t<N>-<slug>-rv
worker.ts verdict t<N>-<slug>     → ACCEPT / CHANGES + review.md
```

- **CHANGES**: the manager sends the reviewer's required fixes to the still-running worker
  (`hc send`), waits, and reviews again. After two rounds it escalates: it discards the run and
  retries on a stronger template, then marks the task `blocked` and asks you.
- **ACCEPT**: the manager reads the diff itself, then:
  1. `worker.ts finish` commits the work to `desk/<name>`.
  2. It merges with `--no-ff` into the project branch.
  3. It runs the task's verify steps on the merged result.
  4. It marks the task `done`.

  Small integration fixes it makes itself. Anything bigger becomes a new task.

The manager reviews work even after the reviewer accepts it. In testing it caught a float rounding bug
and two CSS bugs that reviewers had passed.

**3. Deliver.** When every task is done:

1. The manager runs the whole verification.
2. For anything with a UI, it starts the app in hc and runs `src/capture.ts` for desktop and mobile
   screenshots and a scroll-through video.
3. It files one `request_review`: what was built, how to run it, what's verified and what isn't,
   known gaps, and the cost, with the captures attached.
4. It sets the project to `needs_you`.

**4. Your answer.**

- **Approve**: the project becomes `done`. The manager logs a closing summary, and the server stops it
  within 30 seconds once it's idle.
- **Request changes** (with a comment): the manager plans the fixes as new tasks and goes round again.
- **Reject**: the manager asks what you want instead.

## Talking to a running project

- **The message box** on the project page types `[Kevin, via Agent Desk] <your text>` into the
  manager's session. Use it to add scope, change direction, or answer something it logged. The manager
  treats these messages as instructions.
- **Queue answers** reach the manager immediately: the server nudges it to call `get_answers`.
- **`hc attach pm-<id>`** puts you in the session itself, as an ordinary Claude Code conversation.
  Ctrl+\ detaches. This is also how you answer a dialog the manager is stuck on.

## Stop, restart, follow-ups

- **Stop project** kills the manager. Its workers end with it, because they're hc children. The
  project is marked `stopped`.
- **Restart manager** starts a fresh session with a resume prompt: read your notes, `get_project`,
  `get_answers`, check `worker.ts ls` for runs still in flight, and carry on. The board, notes and
  queue history carry over; the previous conversation doesn't.
- **Follow-ups on a done project**: restart the manager, then message it what you want.

## Watching it

The top of a project's page shows two cards about the manager.

- **Manager (live).**
  - Its status, how long it's been up, and what it's doing right now (hc's status line, with a pulse
    while it's working).
  - Its sub-agents: the workers and reviewers running for this project, with their task and status.
  - Its last 25 actions, newest first, read from its Claude Code transcript. Each is labelled: commands
    it ran, files it read or edited, board updates, questions to you, things it said, and your messages
    to it.
  - The message box, and stop or restart.
  - The card turns amber when the manager is blocked on a dialog, or silent 45 seconds after starting.
- **Stats.**
  - How long the manager has been running (and how long it actually worked, across sessions), and the
    project's age.
  - Sub-agents running now, worker runs (finished or discarded), and reviews (accepted or sent back).
  - The manager's tool calls and Claude tokens, and worker spend.
  - Questions it asked you, and messages you sent.

Both cards come from `GET /api/projects/<id>/live` (`src/live.ts`). They update in place every
4 seconds without redrawing the rest of the page.

- The board columns are To do, Working, In review, Done, and Failed/blocked. Each card shows the
  template, attempts (number of worker runs) and cost.
- **Click a card** to open the task in a window (`GET /api/projects/<id>/tasks/<seq>`, also in
  `src/live.ts`). It shows the brief, the verify steps, the manager's note, the task's own activity, and
  every worker run, newest first. Each run has its template, duration, review count and cost, plus three
  tabs: the worker's **Report** (`report.md`), the reviewer's **Review** (`review.md`), and the
  **Changes** (diffstat). The window follows the polling, so a running task updates while it's open.
  Escape, Close or a click outside closes it.
- The activity log has entries from you, the manager, workers, reviewers and the desk itself.
- `hc ls` lists every terminal. `node src/worker.ts ls` lists runs with their status and cost.

## Costs

Task costs come from the pi session logs of the worker and reviewer runs, and the project total is
their sum. The manager's own usage isn't counted. It runs on your Claude plan, and its session shows
usage like any Claude Code session.
