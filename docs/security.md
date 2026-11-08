# Security

agent-desk runs model-driven processes on your machine and exposes a page that can start them.
This page covers what protects what, and the known gaps.

## Web server

- **Binding.** It listens on `127.0.0.1` by default. `AGENT_DESK_HOST=0.0.0.0` opens it to your
  network, and then refuses to start without an access token.
- **Host check.** Requests must be addressed to this machine: `localhost`, `127.0.0.1`, its hostname,
  `<hostname>.local`, or its LAN/Tailscale IPv4 addresses, on the right port. Anything else gets 421.
  That blocks DNS rebinding.
- **LAN token.** Clients that aren't on loopback need the token from `~/.agent-desk/token` (mode 0600,
  24 random bytes).
  - You open `/?token=…` once. The server compares it in constant time, sets an `HttpOnly;
    SameSite=Strict` cookie named `agent_desk_token_<port>`, and redirects to drop it from the URL.
  - Requests from this machine don't need it.
  - To rotate it, delete the file and restart.
  - It's plain HTTP, so the token is visible on the wire. Use it on a trusted network, or over Tailscale.
- **Writes.** Every POST needs the header `X-Agent-Desk: 1` and a JSON body (64 KB at most). A cross-site
  page can't send that header without a CORS preflight, which the server never approves. That's the
  CSRF protection, on top of SameSite.
- **Page.** It's served with a strict CSP: `default-src 'none'; script-src 'self'; style-src 'self'`,
  with no inline script or style and `frame-ancestors 'none'`. All agent text is rendered with
  `textContent`, never HTML. Only `http(s)` links are accepted (by the MCP schema) and rendered (by the UI).
- **Artifacts.** These are files agents attach to items. They're copied in at filing time under
  generated names (`NN-<sanitised stem>.<ext>`, 200 MB max), and served only if the name was recorded
  for that item. They go out with `Content-Security-Policy: default-src 'none'; sandbox` and `nosniff`,
  and unknown types are served as downloads.
- **What the page can do.** Anyone who can use the page, meaning you or someone with your token, can
  start a project. That launches an Opus manager with auto permissions. Treat the token like a password.

## Worker sandbox

pi workers and reviewers run as `node src/sandbox.ts -- pi …`, which execs `bwrap` with these settings.

| | |
|---|---|
| Filesystem | `/` read-only. `/tmp` and your home are empty tmpfs. |
| Writable | the run directory (`runs/<name>/`: worktree, report, sessions, private pi config) and the worktree's own git index (`.git/worktrees/<name>`) |
| Read-only from home | mise and cargo toolchains, `~/.local/bin`, `~/.gitconfig` |
| Repo git directory | read-only: objects and refs, plus config and hooks, so a worker can't plant a hook or change the config. Workers can't commit; `finish` does that. |
| `/run/user/<uid>` | an empty tmpfs. This hides the hc socket (which would let a worker run unsandboxed commands through `hc run`), ssh-agent, gpg-agent and the session bus. |
| Environment | cleared, except `PATH`, `TERM`, `COLORTERM`, `LANG`, `LC_ALL`, `USER`, `LOGNAME`, `SHELL`, `TZ`, and `PI_CODING_AGENT_DIR` |
| Namespaces | separate PID and IPC namespaces, and it dies with its parent |
| pi config | a private copy in `runs/<name>/pi-agent/`: `auth.json` and `models.json`, plus `settings.json` with packages and extensions removed. The `auth.json` copy is deleted on finish or discard. |

The sandbox only runs from a directory shaped like `<desk>/runs/<name>/wt` with a `run.json` next to it,
so a template can't be pointed at an arbitrary folder.

**Not covered:**

- **The network is open.** Workers need the model API, so a worker could send your source code or its
  OpenRouter key somewhere.
- **System files are readable.** Workers can read anything under `/` that your user can, outside your
  home folder.
- **Claude Code workers** (`desk-opus`) use Claude Code's own sandbox (`sandbox.enabled`,
  `acceptEdits`), not this one.

## Committing model-written files

`finish` runs on the host, so it treats the worktree as hostile. It commits with
`-c core.hooksPath=/dev/null -c core.fsmonitor=false --no-verify`, so a hook script or a `.husky` file
the worker wrote never runs. There's a test with a planted pre-commit hook that checks this.

## Managers

Managers are Claude Code on Opus in `--permission-mode auto`. They run unsandboxed as your user,
because they integrate, run builds and drive Chromium. The guard rails are:

- **Allowed without asking:** the agent-desk MCP tools, `worker.ts`, `capture.ts`, `hc
  wait/read/send/get/ls/run --bg`, git, npm/npx, and the file tools.
- **Denied:** `git push`, `npm publish`, `wrangler deploy`, Vercel and Netlify deploys, `hc server …`,
  and `rm -rf` on `/` or `~`.
- **Everything else** goes through auto mode's classifier.
- **The charter forbids** pushing, publishing, deploying, accepting trust or permission dialogs for
  workers, and claiming passes it didn't see. The charter is the agent's instructions, not an
  enforcement mechanism.
- **MCP scope.** The MCP server only acts for the lead and project set in its config
  (`AGENT_DESK_LEAD`, `AGENT_DESK_PROJECT`), not names the model passes in, so a manager can't file as
  another lead or edit another project's board.

## Leaked environment

The hc core keeps the environment of whatever started it. If that was a Claude Code session, every
terminal would inherit that session's `CLAUDECODE`, `CLAUDE_CODE_*` markers and messaging socket, and
herdr pane IDs too. Agents would then believe they're child sessions, stop saving transcripts, and could
reach the parent session's socket. `bin/clean-env` unsets `CLAUDECODE`, `CLAUDE_CODE_*`, `CLAUDE_EFFORT`,
`CLAUDE_PID` and `HERDR_*` before every Claude Code launch (managers, leads, `desk-opus`). The pi
sandbox clears the whole environment anyway.

## Credentials in play

| Credential | Where | Exposed to |
|---|---|---|
| OpenRouter key | `~/.pi/agent/auth.json`, plus per-run copies while a run is active | pi workers and reviewers |
| Claude login | Claude Code's own store | managers, leads, `desk-opus` workers |
| GitHub (`gh`) | your gh config | managers and leads (leads use it for PRs). Not workers: their home is empty. |
| Desk token | `~/.agent-desk/token` | the server. Not workers: `~/.agent-desk` is hidden apart from their own run directory. |
