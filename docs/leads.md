# Leads

A lead is a long-running Claude Code session that looks after one area on its own schedule, for
example keeping a website's dependencies and links healthy. Projects are the opposite: a lead decides
its own work from a standing list, while a project does what you ask and then stops.

**No lead runs by default.** [`leads/example-website`](../leads/example-website) is an example to copy:
point its `repo` at your own checkout and edit its charter.

## Running one

```bash
node src/lead.ts start example-website  # hc terminal "lead-example-website", running /loop <interval>
hc attach lead-example-website          # watch or talk to it (Ctrl+\ detaches)
node src/lead.ts status
node src/lead.ts stop example-website
```

On first start, Claude Code may ask whether `/loop` should run as a cloud schedule. Answer **This
session only** (attach to do it). A cloud copy can't reach hc, workers or the desk.

A running lead spends tokens on your Claude plan every cycle, even when it finds nothing to do.

## Configuration

`leads/<name>/lead.json`:

| Field | Meaning |
|---|---|
| `repo` | The checkout it works in. It switches branches there, so don't edit by hand mid-cycle. |
| `model` | Claude model alias, e.g. `opus`. |
| `interval` | `/loop` interval, e.g. `4h`. |
| `allowedTools` | Permission rules allowed without asking (`--allowedTools`). |
| `disallowedTools` | Rules always refused (`--disallowedTools`), e.g. pushing to main, deploys. |

`{{AGENT_DESK}}` in `lead.json`, the charter and `lead-instructions.md` is replaced with this checkout's
path when the lead starts.

`leads/<name>/charter.md` holds its standing jobs and rules. The launcher appends
[`lead-instructions.md`](lead-instructions.md), which covers how to use the queue and workers, and
passes the result in with `--append-system-prompt-file`. The MCP config goes in with `--mcp-config`.
Nothing is written into the lead's repo. State lives in `~/.agent-desk/leads/<name>/`: `notes.md`
(its memory between cycles), the generated prompt, and the MCP config. It runs in auto permission mode
through `bin/clean-env`.

## The example website lead

[`leads/example-website/charter.md`](../leads/example-website/charter.md) looks after an Astro blog
that CI deploys on merge. Each cycle it collects answers, reads its notes, then picks at most two jobs:

1. Fix a broken `astro check` or build.
2. Fix broken links.
3. Batch patch and minor dependency updates. Majors go to you as decisions first.
4. Bump pinned GitHub Actions SHAs.
5. Proofread a post against the house style.

Workers do the changes. The lead reviews them, rebuilds, opens a PR and files a review. It merges only
PRs you approve, and merging deploys the site. Pushing to main, force-pushing and deploying are denied
outright.
