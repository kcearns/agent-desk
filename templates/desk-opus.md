---
description: Claude Code worker on Opus, in Claude Code's own sandbox. Ambiguous or high-stakes tasks.
command: {{AGENT_DESK}}/bin/clean-env claude --model opus --permission-mode acceptEdits --add-dir .. --settings '{"sandbox":{"enabled":true,"autoAllowBashIfSandboxed":true}}'
---
{{WORKER_RULES}}
