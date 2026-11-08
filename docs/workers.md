# Workers

`src/worker.ts` hands one task to one worker agent in its own git worktree, gets it reviewed, and
commits the result to a branch. Managers and leads call it through Bash. It prints JSON for them.

```bash
W=~/repos/agent-desk/src/worker.ts
node $W start --repo <dir> [--template desk-flash] [--base REF] [--name NAME] \
              [--project ID --task N] "<task>"
hc wait <name>                     # until the worker stops working (180 s check-ins)
node $W review <name> [--template desk-review]
hc wait <name>-rv
node $W verdict <name>             # {verdict: ACCEPT|CHANGES|UNCLEAR, review}
hc send <name> "<fixes>"           # follow-ups go to the same, still-running worker
node $W finish <name> [--keep-worktree] [--force]
node $W discard <name>
node $W ls
node $W install-templates
```

## start

1. It checks that the hc template exists and that the name is valid:
   - pattern `^[a-z][a-z0-9_-]{0,27}$`
   - 28 characters at most, so `<name>-rv` fits hc's 32-character limit
   - board tasks get `t<N>-<title-slug>-xxxx`
2. It creates `runs/<name>/` and a worktree at `runs/<name>/wt` on a new branch, `desk/<name>`,
   starting from `--base` (default HEAD).
3. It writes `run.json` before launching, because the sandbox refuses to run without it.
4. It runs `hc run --bg --name <name> --cwd <wt> <template> "<task>"`. hc waits for the agent to be
   ready and delivers the template body plus the task as the first message.
5. For board tasks, it moves the task to `running`, records the run, and logs it.

If the output says `firstMessageSent: false`, the task wasn't delivered, and `hint` says why. That's
usually a dialog: read the screen with `hc read <name>`.

## The worker's rules

Every worker template starts with [`templates/_worker-rules.md`](../templates/_worker-rules.md):

- Work only in the worktree.
- Don't commit, push, or start other agents.
- Install dependencies if needed.
- Verify by running things. Never claim a pass you didn't see.
- Keep to the task's scope.
- Write `../report.md` (what changed, how it was verified, what's unresolved), then stop and wait for
  follow-ups.

## Templates

`install-templates` copies `templates/*.md` into `~/.config/herdr-core/templates/`. It fills in this
checkout's path and the shared rules, and skips files starting with `_`. Rerun it after editing a
template.

| Template | Agent | Model (OpenRouter) | Role |
|---|---|---|---|
| `desk-flash` | pi, sandboxed | `deepseek/deepseek-v4-flash` | Default worker. About half a cent for a small task. |
| `desk-pro` | pi, sandboxed | `deepseek/deepseek-v4-pro` | Harder tasks, or after Flash fails review twice. |
| `desk-qwen` | pi, sandboxed | `qwen/qwen3-coder-next` | A different model family. |
| `desk-opus` | Claude Code | Opus | Judgement-heavy tasks. Uses Claude Code's own sandbox. |
| `desk-review` | pi, sandboxed | `qwen/qwen3-coder-next` | Default reviewer. |
| `desk-review-ds` | pi, sandboxed | `deepseek/deepseek-v4-pro` | Reviewer for work a Qwen worker did. |

The template format is hc's: `command:` is the launch command and the body is the opening message.
See [herdr-core's templates doc](https://github.com/herdrdev/herdr-core/blob/master/docs/templates.md).
pi templates pass `--session-dir ../sessions` so the run directory collects the session logs.

## review and verdict

`review` starts a reviewer in the **same worktree**, after the worker has stopped working. It refuses
while the worker is still working. It picks the reviewer template from a different model family:
`desk-review-ds` for `desk-qwen` work, `desk-review` for everything else. It removes any previous
`review.md` and reviewer terminal, bumps the review round, and moves the board task to `review`.

The reviewer follows [`templates/_review-rules.md`](../templates/_review-rules.md):

- It doesn't edit project files.
- It reads the task, the worker's report (as claims, not facts) and the actual diff, and runs the
  verification.
- It writes `../review.md`. The first line is `VERDICT: ACCEPT` or `VERDICT: CHANGES`. Then come the
  commands it ran and, for CHANGES, a numbered list of concrete required fixes.
- It accepts correct, complete work even if it would have written it differently.

`verdict` parses that first line (anything else returns `UNCLEAR`), closes the reviewer's terminal,
and logs the result.

## finish and discard

`finish`:

1. Refuses while the worker is still working, unless you pass `--force`.
2. Reads `report.md`.
3. Stages everything and commits it to `desk/<name>` as `<template> worker <worker@agent-desk.invalid>`.
   Hooks and fsmonitor are disabled for this commit; see
   [security](security.md#committing-model-written-files).
4. Computes the diffstat against the base.
5. Sums the cost from `sessions/`.
6. Stops the hc terminal, deletes the worker's copy of the pi credentials, and removes the worktree
   (unless `--keep-worktree`).
7. Adds the cost to the board task.

The branch stays, and the output includes the `git diff` command to review it.

`discard` stops the worker, removes the worktree and deletes the branch. It still records the cost.

## Cost tracking

pi writes every assistant message with its usage, including `usage.cost.total` in USD. `piCost()` sums
those across `runs/<name>/sessions/**/*.jsonl`, the worker's and reviewer's passes together. `ls`
shows live costs for runs still going. Claude Code workers (`desk-opus`) don't write there, so their
cost shows as unknown.

## Isolation

pi workers and reviewers run under bubblewrap (`src/sandbox.ts`). Only their run directory and their
own git index are writable. Home is empty, the hc, ssh-agent and session-bus sockets are hidden, and
the environment is cleared. The network stays open. Details and limits are in
[security](security.md#worker-sandbox).
