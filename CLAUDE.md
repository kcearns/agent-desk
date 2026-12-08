# agent-desk

A local system for handing work to agents:

- **Projects**: a Claude Opus manager plans the work, sandboxed pi workers do the tasks, and reviewers
  on a different model check each one.
- **A board** where the user follows each project.
- **One queue** where they answer decisions and reviews, from the keyboard, across their LAN.

Start with README.md, then the doc for whatever you're changing: architecture, projects, workers,
security, operations, mcp or leads.

## Commands

- `npm test`: `node --test test/` (33 tests: queue, HTTP security, MCP round trips, workers, sandbox
  arguments, projects, metrics, live view, task window)
- `npm run typecheck`: `tsc --noEmit`. Run both before committing.
- `npm start`: the server on :4747. In real use it's the systemd user service `agent-desk`; restart
  that with `systemctl --user restart agent-desk` after changing server-side code.
- `node src/worker.ts install-templates`: rerun after changing anything in `templates/`.
- `node src/worker.ts ls`, `hc ls`: what's running.

## Runtime constraints

- **No build step.** Node runs the `.ts` files directly with type stripping, so only erasable
  TypeScript is allowed (`erasableSyntaxOnly` in tsconfig):
  - no `enum`, `namespace` or parameter properties (`constructor(readonly x)`)
  - imports use the `.ts` extension
  - entry points use `if (import.meta.main)`
- **Persistence** uses `node:sqlite` (`DatabaseSync`) in WAL mode. The server and every MCP process
  open the same `desk.db`. Schema is `CREATE TABLE IF NOT EXISTS` in `db.ts` and `projects.ts`. There
  are no migrations yet, so adding a column to an existing table needs an `ALTER TABLE` guard.
- **Dependencies:** `@modelcontextprotocol/sdk`, `zod`, and `playwright-core` (capture only, using the
  system Chromium). Keep it that way.
- **The UI** is plain ES modules in `public/js/`, with no framework and no build step. New modules
  need lowercase names (the server only serves `/js/[a-z][a-z0-9-]*.js`).
- **CLIs** (`worker.ts`, `lead.ts`, `capture.ts`) print JSON on stdout and `{"error": …}` on stderr with
  exit code 1. Agents parse these.

## Layout

- `src/server.ts`: HTTP, the API, static files, LAN token, the manager nudge, and the sweep that stops
  finished managers.
- `src/live.ts`: a project's live manager view (actions parsed from its Claude Code transcript,
  sub-agents from `hc ls`, stats), and the task window's detail (only runs whose `run.json` names that
  project and task are read).
- `src/metrics.ts`: the dashboard, computed from pi session logs, Claude Code transcripts, the
  database, and `hc ls`.
- `public/`: `index.html` (the shell), `style.css` (theme tokens in both modes), and `js/`:
  - `main.js`: routing
  - `dashboard.js`, `projects.js`, `queue.js`: the views
  - `charts.js`: charts
  - `dom.js`: element builders, formatters, the API helper, markdown
- `src/db.ts`: queue items and the decision log.
- `src/projects.ts`: projects, tasks, events, and project repo/worktree creation.
- `src/mcp.ts`: queue tools for every agent, plus project tools when `AGENT_DESK_PROJECT` is set.
- `src/manager.ts`: launching, messaging, stopping and checking managers via hc.
- `manager/charter.md`: the manager's instructions.
- `src/worker.ts`: start, review, verdict, finish and discard for worker runs, plus cost from pi sessions.
- `templates/`: hc templates. `_worker-rules.md` and `_review-rules.md` are shared bodies.
- `src/sandbox.ts`: the bwrap wrapper for pi.
- `bin/clean-env`: strips inherited Claude and herdr env vars.
- `src/lead.ts`, `leads/<name>/`: optional long-running leads.
- `docs/lead-instructions.md`: queue etiquette for leads.
- `src/capture.ts`: screenshots and scroll video.

## Tests

- **Never touch real state.** Tests set `AGENT_DESK_DIR` and `AGENT_DESK_PROJECTS` to temp dirs, and
  `AGENT_DESK_HC` to `test/fake-hc.mjs`. The fake logs each call to `FAKE_HC_LOG` and returns canned
  JSON; `FAKE_HC_STATE` sets the status it reports. Never run tests against the user's hc core or
  `~/.agent-desk`.
- **Add a test** for any new security check or state transition. Existing ones to follow: the planted
  git hook in `worker.test.ts`, DNS rebinding and the token in `server.test.ts`, the MCP round trips.

## End-to-end checks

Unit tests use the fake hc. To check real behaviour, run a second instance against throwaway data:

```bash
AGENT_DESK_PORT=4799 AGENT_DESK_DIR=<dir> AGENT_DESK_PROJECTS=<scratch> node src/server.ts
```

Then drive it with playwright-core (`executablePath: "/usr/bin/chromium"`).

- For UI changes, screenshot every page in light, dark and at 390px wide, and check for console errors
  and horizontal overflow.
- Do the error check in a normal browser context. Screenshot tricks like injecting styles need
  `bypassCSP: true`, which would hide CSP violations.
- A read-only look at real data is fine: the same `AGENT_DESK_DIR` on another port, without POSTs.

- **`<dir>` must be inside a folder Claude Code already trusts**, or the manager stops at the trust
  prompt. You can't accept that prompt for the user, and editing `~/.claude.json` to fake it is blocked.
  A non-repo subfolder of a trusted repo works.
- **Afterwards,** clean up: stop its `pm-*` terminals, kill the port, and delete the dirs.
- **Tell the user** when you run a separate instance. They won't see it on their own board.

## Invariants (don't break these)

- **The server** binds loopback unless `AGENT_DESK_HOST` is set, and refuses LAN mode without a
  token. It also:
  - checks the `Host` header (421)
  - requires `X-Agent-Desk: 1` plus JSON on every POST
  - names the cookie per port
- **The UI** renders agent text with `textContent` only, including the markdown renderer in `dom.js`,
  which builds nodes and never uses `innerHTML`.
  - The page CSP has no `unsafe-inline`, so use classes, not `style=""`. Setting sizes with
    `el.style.x =` (CSSOM) is fine.
  - Links must pass `safeHref` (http(s) only).
- **Charts** follow the data-viz rules:
  - one series colour, with status colours only for status
  - every coloured mark has a text label or legend
  - tooltips plus a table view
  - no dual axes
  - draw at the container's real width (see `columnChart`) so text isn't scaled.
- **Artifacts** get generated names, are served only if recorded on the item, and carry
  `sandbox` CSP.
- **The sandbox:**
  - only runs in `<desk>/runs/<name>/wt` with a `run.json` (so `worker.ts` writes `run.json` before
    `hc run`)
  - hides `/run/user/<uid>` (the hc socket is an escape hatch)
  - gives an empty home and a cleared env
  - mounts the repo's git common dir read-only
- **Committing worker output** always uses `core.hooksPath=/dev/null`, `core.fsmonitor=false` and
  `--no-verify`.
- **Every Claude Code launch** goes through `bin/clean-env`.
- **Identity comes from config.** MCP identity (`AGENT_DESK_LEAD`, `AGENT_DESK_PROJECT`) comes from the
  environment in the agent's config, never from tool arguments.
- **Managers** run from `~/.agent-desk/projects/<id>` (one trust covers all of them), with the repo
  added via `--add-dir`. Their denylist blocks push, publish, deploy and `hc server`.
- **Worker names** are at most 28 characters, so `<name>-rv` fits hc's 32-character limit.

## Working on the user's machine

- **hc terminals.** Never `hc server stop`/`restart` or kill terminals you didn't start. Other agents
  may be running. `hc ls` shows everything.
- **Answering for the user.** Don't accept trust, permission or "cloud schedule" dialogs on their behalf.
  Tell them to `hc attach` and answer.
- **Docs.** When behaviour changes, update the matching doc and README in the same commit. The docs
  are the user manual.
- **Commits.** Commit when a change is done and tested. Don't push unless asked.
