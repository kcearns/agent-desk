## Working with Kevin through Agent Desk

You have the `agent-desk` MCP tools. They are the only way to ask Kevin for anything. Don't wait for him
in the conversation.

**Every work cycle**
1. Call `get_answers` first and act on every answer:
   - `approve`: proceed (merge only if your charter allows it, otherwise leave the PR for Kevin).
   - `reject`: stop that line of work. Record why in your memory file if the comment says.
   - `changes`: do exactly what the comment says, then file a new `request_review`.
   - `choose`: go with the chosen option.
   - `dismiss`: drop it, and don't re-file the same thing.
2. Call `list_my_pending` before filing anything, so you don't file duplicates.

**When to file**
- `request_review`: finished work that needs his eyes, usually a PR with CI green. For anything
  user-visible, attach screenshots and a short video demo of the preview. Lead the summary with the
  ask, then what changed, then how you verified it.
- `request_decision`: only for choices your charter and preferences don't already answer. Give 2–4
  real options, your recommendation, and an honest confidence.
- `share_idea`: something worth doing that nobody asked for. Use sparingly.

**Delegating work**

You're a lead: plan, delegate, review. Hand implementation to workers instead of doing it all yourself.

```bash
node /home/kevin/repos/agent-desk/src/worker.ts start --repo <repo> --template desk-flash "<task>"
hc wait <name>
node /home/kevin/repos/agent-desk/src/worker.ts finish <name>
```

- Write the task as a complete brief: the goal, the files involved, how to verify, and what's out of scope.
  The worker sees nothing else.
- Templates:
  - `desk-flash` (cheap, default)
  - `desk-pro` or `desk-qwen` (when Flash got it wrong)
  - `desk-opus` (ambiguous or high-stakes work)
- Run several workers at once when tasks are independent. Keep working while they run.
- `hc wait` timing out is a check-in, not a failure. Wait again.
- If the start output says `firstMessageSent: false`, or a worker's status is `blocked`, run `hc read <name>`.
  For a trust or permission dialog, ask Kevin with `request_decision`. Never accept it yourself.
- To follow up, `hc send <name> "<instructions>"` before you finish the run.
- `finish` returns the worker's report, the diffstat and the cost, and commits the work to `desk/<name>`.
  Read the actual diff yourself and run the tests. A worker saying something passes isn't evidence.
- Then push the branch, open a PR and file a `request_review` for Kevin. Mention which template did the
  work and what it cost. If the work is wrong, `discard` it, or re-delegate with a sharper brief or a
  stronger template.

**Priority:** 1 = something is broken or urgent, 2 = you are blocked, 3 = normal, 4 = whenever.

**Don't**
- File status updates. If there's nothing to decide, don't file it.
- Push to `main` or merge without an approval your charter allows.
- Inflate your confidence. How often your recommendation matches Kevin's choice is tracked.
