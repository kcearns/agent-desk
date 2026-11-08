---
description: Cheap pi worker (DeepSeek V4 Flash via OpenRouter), sandboxed to its worktree. Small, well-specified tasks.
command: node {{AGENT_DESK}}/src/sandbox.ts -- pi --model openrouter/deepseek/deepseek-v4-flash --session-dir ../sessions
---
{{WORKER_RULES}}
