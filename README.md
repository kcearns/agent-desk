# agent-desk

One prioritized queue for everything your agents need you to decide or review.

Agents (Claude Code sessions, pi workers, anything that speaks MCP) file items through an MCP server.
You clear them in a local web app, mostly from the keyboard. Every answer goes into an append-only
decision log, which is the input for learning your preferences later.

This is step 1 of a larger setup: lead agents per area, a chief-of-staff agent, cheap pi workers, and
a preferences file distilled from your decisions. See [Roadmap](#roadmap).

## Run it

Requires Node 24+ (uses the built-in `node:sqlite` and TypeScript type stripping).

```bash
npm install
npm start            # http://localhost:4747
```

Data lives in `~/.agent-desk/` (`desk.db` plus copied artifacts). Override with `AGENT_DESK_DIR`, and
the port with `AGENT_DESK_PORT`.

### From another machine on your network

```bash
AGENT_DESK_HOST=0.0.0.0 npm start
```

It prints a `http://<lan-ip>:4747/?token=…` URL. Open that once on the other machine. The server swaps
the token for an HttpOnly cookie and drops it from the URL. Clients on other machines get 401 without the
token. Requests from this machine don't need it. The token lives in `~/.agent-desk/token`; delete that
file and restart to rotate it. It's plain HTTP, so only do this on a network you trust (or over Tailscale).

To keep it running, use a systemd user unit:

```ini
# ~/.config/systemd/user/agent-desk.service
[Unit]
Description=Agent Desk

[Service]
WorkingDirectory=%h/repos/agent-desk
ExecStart=/usr/bin/env node src/server.ts
Restart=on-failure

[Install]
WantedBy=default.target
```

```bash
systemctl --user enable --now agent-desk
```

## Connect an agent

Each agent session runs its own copy of the MCP server over stdio. `AGENT_DESK_LEAD` names the lead
it files as. It's set in config, not passed by the model, so an agent can't file as another lead.

**Claude Code**, in the lead's project (writes `.mcp.json`):

```bash
claude mcp add agent-desk --scope project -e AGENT_DESK_LEAD=website \
  -- node /home/kevin/repos/agent-desk/src/mcp.ts
```

**pi** (`--local` writes `.pi/mcp.json` in the project):

```bash
pi mcp add -l agent-desk --env AGENT_DESK_LEAD=website \
  -- node /home/kevin/repos/agent-desk/src/mcp.ts
```

Then paste [`docs/lead-instructions.md`](docs/lead-instructions.md) into the lead's `CLAUDE.md` or
`AGENTS.md` so it knows when to use the queue.

### Tools

| Tool | What it does |
|---|---|
| `request_review` | File finished work (usually a PR) with screenshots, a video demo and links. |
| `request_decision` | Ask you to choose between 2–6 options, with a recommendation and confidence. |
| `share_idea` | Suggest something unasked. Defaults to low priority. |
| `get_answers` | Collect your answers that this lead hasn't picked up yet (each is returned once). |
| `list_my_pending` | This lead's unanswered items, to avoid filing duplicates. |
| `withdraw` | Pull one of this lead's pending items. |

Filing never blocks. Agents keep working and call `get_answers` at the start of each cycle.

## Clear the queue

Items sort by priority (1 urgent → 4 later), then age. Answering auto-advances to the next item.

| Key | Action |
|---|---|
| `j` / `k` | next / previous |
| `a` / `r` | approve / reject (reviews, ideas) |
| `1`–`6` | choose an option (decisions) |
| `c` | write a comment, sent with your next action |
| `x` or Ctrl+Enter in the comment box | request changes (needs a comment) |
| `d` | dismiss |
| `h` | toggle history |
| `?` | help |

The header shows how often agents' recommendations matched what you chose, over your last 100 answers.
That number is the "fewer corrections per change" metric.

## Security

- Listens on `127.0.0.1` by default, and rejects requests whose `Host` isn't this machine (blocks DNS
  rebinding). With `AGENT_DESK_HOST` set beyond loopback, other machines need the access token.
- Writes need an `X-Agent-Desk: 1` header and a JSON body. Browsers can't send that cross-origin
  without a CORS preflight, which the server never approves, so other sites can't answer items.
- Agent text is rendered with `textContent`. Only `http(s)` links are accepted.
- Artifacts are copied into the desk under generated names. The server only serves names it recorded
  for that item, with `sandbox` CSP and `nosniff`.
- The page has a strict CSP (`script-src 'self'`, no inline script).

## Develop

```bash
npm test          # node:test: queue logic, HTTP security checks, a real MCP stdio round trip
npm run typecheck
```

## Roadmap

1. **Queue + MCP tools + decision log** (this).
2. **`delegate` MCP tool:** run a pi worker on a cheap model in its own git worktree and container,
   return the diff, test results and cost.
3. **First lead:** a Claude Code session for kcearns.tech running `/loop`, using both tools.
4. **Demos:** Playwright screenshots and `recordVideo` of preview deploys, attached to reviews.
5. **Chief of staff + preferences:** nightly distillation of the decision log into `preferences.md`,
   a predicted answer on every item, and a weekly review of the preference diff.
6. **Voice:** push-to-talk with local Whisper into the comment box.
