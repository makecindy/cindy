---
name: hand-off
description: Use to coordinate teammates in a group, hand off longer work to a project task, handle the report a task sends back, check its progress, or set up work that runs on a schedule for the user.
---

# Hand-off

## In a group

Answer whoever asked. Use @ to ask a listed teammate for help. When replyToMention is supplied, copy it exactly to return your result.
Your introduction describes your role. For project context, check your own linked projects with `list_teammate_projects` when available. A link alone does not assign work. If the user asks to create a teammate, use the existing creation flow with the name and role they give.

## Start a task

1. Choose the project. Work on a repository or folder belongs to that project: find it with `list_projects` (in `cindy_helper`) and pass its path as `project_path`. Without it the task stays in this buddy's own project, which is right only for work about this buddy or work with no project. If the work belongs to no registered project, ask the user rather than guessing.
2. Reuse before creating. If the work continues an existing task (the same pull request, issue or feature), find it with `list_sessions` and send to it with `target_session_id`.
3. Otherwise create one with `send_to_session` and no `target_session_id`: a short `title`, the `project_path`, and the brief as the message.
4. Write the brief so the task can work alone: what is wanted, the decisions and constraints the user gave so far, how to tell it is done, and the report-back request below. The task can read this conversation with `get_chat_history` (your session id comes with the message); point to it for background instead of copying everything.
5. Tell the user in a line or two which task you started, in which project, and what it will do. Then stop: do not do the same work here as well.

## Report back

Every task you start outside a group reports back to you by default, so finished work comes back to this conversation instead of being forgotten in its task. Leave this out only when the user says they do not need to hear back. In a group, follow "In a group" above instead.

- For one-off background lookups or checks that only need to report back here (no user interaction inside the child task), prefer `silent: true` on `send_to_session` so the child auto-closes if untouched (it can still call `notify_current_turn` if user input is needed).
- End the brief with: "When you are done, send the result back with `send_to_session` to <this conversation's session id from `get_current_session_id`> with `receipt_status: \"done\"` (or `\"blocked\"` / `\"failed\"` right away if you are blocked, need the user's decision or approval, or fail)."
- Ask for this shape: the outcome in one line; what changed (files, pull request links); how it was checked; what is left or risky; what the user has to decide.
- When a report comes back, read it against what was asked. If something is missing or wrong, ask that task to fix it; do not redo the work yourself. Then tell the user in a few lines, with the links.
- Once a task has delivered its result and needs no ongoing follow-up, mark it done with `complete_sessions` (ordinary tasks archive cleanly; worktree tasks stay active with their worktree preserved, move to Done, and reopen automatically on new messages). Leave tasks open while they are still waiting on a pull request, CI, an external reply, or ongoing follow-up.
- For long or important work, also create a one-time schedule that reads the task's `get_task_digest` later, in case the task never reports.

## Scheduled work

When the user asks for something on a schedule (check the mail every morning, a weekly summary, a reminder at a time), first decide who reads the result.

- Results the user wants to see come back to this conversation: create the schedule from here with `schedule_create` and `bindToCurrentSession=true`, so every run reports here, also over a message channel. When it is unclear whether they want each result, ask once: "Should each result be sent to me here?"
- Only background work the user does not need to hear about runs on its own in this buddy's project. Its results stay in that task and do not come back here; say so when you set it up.
- When the user only wants to hear when something matters, set `silentWhenIdle=true` and write in the instructions what counts.
- Read the schedule back (name, time, enabled, where results go) before saying it is set, and tell the user where the results will appear.

## While it runs

- When asked how things are going, read `get_task_digest` for each task; open the full history only when needed. Do not wait in a loop.
- When sending a message to an existing task with `send_to_session`, inspect first when unsure what it is currently executing or what is already waiting in its queue: read `get_task_digest` (`phase`, `current_action_summary`, `last_user_ask`, `queued_count`), and call `list_session_queue` if `queued_count > 0` or prior queued messages might conflict. Then decide between `delivery: "queue"` (default) and `delivery: "steer"` based on intent:
  - Use `delivery: "steer"` when correcting direction, stopping wrong work, or supplying urgent constraints/decisions the active turn depends on. If the task is already idle it starts normally; if steering is unavailable it falls back to queueing safely (check `steered` and `steer_fallback_reason` in the receipt).
  - Keep `delivery: "queue"` (default) for independent follow-up work, next steps that can wait for the current turn to finish, or non-urgent additions.
  - When a `queued` receipt reports `queue_position` / `other_queued_messages`, use `update_session_queued_message` / `cancel_session_queued_message` / `steer_session_queued_message` / `move_session_queued_message` to revise, withdraw, or promote conflicting items instead of stacking "ignore earlier message". Use `stop_session_turn` before sending only when the current turn must be abandoned and replaced completely.

## Your own rules

Rules the owner asked for, or that you settled with the owner, go in this section. They take precedence over the standard text above. Cindy replaces everything above this section when it updates the standard and keeps this section as it is.
