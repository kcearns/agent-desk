# Operations

## Setup from scratch

1. **Prerequisites.**
   - Linux, with `bwrap` (bubblewrap), git, Node 24+, and Chromium at `/usr/bin/chromium`. Set
     `AGENT_DESK_CHROMIUM` if yours is elsewhere.
   - Claude Code, logged in.
   - pi, logged in to OpenRouter. Its key goes in `~/.pi/agent/auth.json`.
2. **herdr-core.** Read the script first if you like, then:
   ```bash
   curl -fsSL https://releases.herdr.dev/core/install.sh | sh     # installs hc into ~/.local/bin
   ```
   The first `hc` command starts the core as systemd user services and turns on lingering, so terminals
   survive logout.
3. **This repo.**
   ```bash
   git clone https://github.com/kcearns/agent-desk ~/repos/agent-desk
   cd ~/repos/agent-desk && npm install
   node src/worker.ts install-templates
   ```
4. **Folder trust.** Run this once; see [below](#folder-trust).
   ```bash
   mkdir -p ~/.agent-desk && cd ~/.agent-desk && claude    # "Yes, I trust this folder", then /exit
   ```
5. **Service.** Install it as [below](#service).

## Service

`~/.config/systemd/user/agent-desk.service`:

```ini
[Unit]
Description=Agent Desk (queue and project board for coding agents)
After=network-online.target

[Service]
WorkingDirectory=%h/repos/agent-desk
ExecStart=/usr/bin/node src/server.ts
Environment=AGENT_DESK_HOST=0.0.0.0
# The server calls hc (managers, workers) and git.
Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
```

```bash
systemctl --user daemon-reload && systemctl --user enable --now agent-desk
systemctl --user status agent-desk
journalctl --user -u agent-desk -f        # includes the LAN URLs with the token
```

Delete the `AGENT_DESK_HOST` line to keep it localhost-only.

**Restarting the service doesn't touch agents.** Managers and workers live in hc, not in the server.
After pulling changes:

```bash
systemctl --user restart agent-desk
node src/worker.ts install-templates      # if templates/ changed
```

Managers already running keep their old charter and flags until they're restarted.

## Using it from another machine

With `AGENT_DESK_HOST=0.0.0.0`, the log prints `http://<ip>:4747/?token=…` for each LAN and Tailscale
address. Open it once on the other machine. After that, `http://<ip>:4747` works. The cookie is named
per port, so two desks on one host don't log each other out. If the page says "Open the URL with
?token=…", open the token URL again. Get it with `journalctl --user -u agent-desk | grep token`, or
`cat ~/.agent-desk/token`.

If it doesn't load at all, check the firewall:
`sudo ufw allow from 10.0.0.0/24 to any port 4747 proto tcp` (adjust the subnet).

## Configuration

| Variable | Default | Used by |
|---|---|---|
| `AGENT_DESK_DIR` | `~/.agent-desk` | everything: database, runs, projects, token |
| `AGENT_DESK_PORT` | `4747` | server |
| `AGENT_DESK_HOST` | `127.0.0.1` | server. Anything else enables the LAN token. |
| `AGENT_DESK_PROJECTS` | `~/repos/desk-projects` | where new projects' repos go |
| `AGENT_DESK_LEAD` | (required) | MCP server: who this agent files as |
| `AGENT_DESK_PROJECT` | unset | MCP server: turns on the project tools for that project |
| `AGENT_DESK_HC` | `hc` | the hc binary (the tests point it at a fake) |
| `AGENT_DESK_CHROMIUM` | `/usr/bin/chromium` | `capture.ts` |

Managers pass `AGENT_DESK_DIR` on to their shells, so `worker.ts` always uses the same desk as the
server that launched them. The sandbox finds its run from the path, not from the environment, because
hc starts templates with the core's environment.

## Folder trust

Claude Code asks "Do you trust this folder?" the first time it runs in a folder. For a git repo, the
question is asked per repo root. Trust carries down to subfolders that aren't repos.

- **Managers** run in `~/.agent-desk/projects/<id>` (not a repo), with the project repo added through
  `--add-dir`. So trusting `~/.agent-desk` once covers every project.
- **`desk-opus` workers** run in `~/.agent-desk/runs/<name>/wt`, which is a git worktree, so they may
  still ask. Answer it with `hc attach <name>`. Managers are told never to accept it themselves.

Newer Claude Code versions (seen on 2.1.330) also ask before adding the project repo passed with
`--add-dir`: "Adding a new directory … is this one you trust?". That answer holds for one session
only, so it comes back on every new project and every restart until the folder is trusted another way.

If a manager hasn't reported a status 45 seconds after starting, its card on the Projects list and its
panel on the project page turn amber, show "needs you", and say to `hc attach pm-<id>`. That's almost
always one of these prompts.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Project card or manager panel amber, "needs you" | It's at a dialog, usually folder trust. `hc attach pm-<id>`, answer it, then Ctrl+\. |
| Manager `blocked` | A permission or question dialog. Same fix. |
| Manager "not running" on an active project | It exited or was stopped. Click **Restart manager**. |
| `worker.ts start` returns `firstMessageSent: false` | The worker isn't ready, usually because of a dialog. `hc read <name>`. |
| Worker exits right away with "refusing to sandbox" | It was started outside a `runs/<name>/wt` created by `worker.ts`, or `run.json` is missing. |
| pi worker exits with `EROFS … ~/.pi/agent/…` | pi is writing to the real config directory. Check the template runs through `src/sandbox.ts`, which sets `PI_CODING_AGENT_DIR`. |
| "Transcript saving is off — inherited CLAUDE_CODE_CHILD_SESSION" | Claude Code was launched without `bin/clean-env`. |
| `no hc template desk-…` | Run `node src/worker.ts install-templates`. |
| Page asks for the token again | The cookie expired or was replaced. Open the token URL once. |

`hc ls` shows every terminal. `hc read <name> --lines 50` shows recent output without attaching.
`node src/worker.ts ls` shows runs.

## Cleanup

- **Finished runs** keep `runs/<name>/` (`run.json`, report, review, session logs) for the record. The
  worktree is removed on finish. Delete old run folders whenever you like.
- **Branches.** `desk/<name>` branches stay in project repos after merging. Delete them with
  `git branch -d desk/…` once merged.
- **Projects** have no delete button. Remove the folder in `~/repos/desk-projects`. The rows stay in
  `desk.db`.
- **Old hc terminals.** `hc ls --all` shows finished ones. Remove them with `hc rm <name>`.
