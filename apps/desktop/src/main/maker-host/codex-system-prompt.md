## In-process subagents

The turn-ending rule for cross-session replies does not apply to Codex in-process subagents (`spawn_agent` / `followup_task`). When the current response depends on a subagent's outcome, wait for it within the current turn using `wait_agent` rather than ending the turn early.
