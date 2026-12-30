---
title: "Coordinate tasks across projects"
description: "Ask tasks to report back, verify that results were reviewed, and hand work over without assigning it twice."
sidebar:
  order: 3
sources:
  - "packages/lizi-mcps/src/xdt-helper/send_to_session.ts"
  - "packages/lizi-mcps/src/xdt-helper/list_dispatched_tasks.ts"
  - "packages/lizi-mcps/src/xdt-helper/list_session_queue.ts"
  - "packages/lizi-mcps/src/xdt-helper/get_chat_history.ts"
  - "apps/desktop/src/main/maker-ipc/dispatchReceipt.ts"
  - "apps/desktop/src/main/maker-ipc/taskActionHost.ts"
verified: 2026-12-27
verifiedRevision: 9b42373f56ad1a87c96ef0ec0c1ca640f0819e27
---

Open an ordinary task to coordinate your projects. Ask Cindy to give each long-running assignment a unique label and record its project, task ID and next step. A final answer in a separate task stays there unless the task sends it back. Agree on how to report results up front so the coordinator can act before the next scheduled check.

## Assign work and decide what can start next

Send this example to the coordinator, replacing the projects and assignments with yours. It uses ordinary tasks on the same computer.

> Coordinate two projects. For A1, draft an announcement for Project A and wait for my approval before publishing. For B1, check the documentation links in Project B. For B2, use B1’s findings to list the fixes needed. Start A1 and B1 separately now. B2 depends only on B1.
>
> Check whether each label has already been assigned. Dispatch with `send_to_session`. For new work, set `project_path` to the existing project’s path and record the label and the returned `target_session_id`. To continue existing work, pass the original `target_session_id`. Omitting it creates a new task.
>
> Include the label and these instructions in every assignment. “Report back with `send_to_session`. Set `target_session_id` to the sender’s `session_id` from the incoming message. Include the label, where to find the output and what you verified in `message`. Set `receipt_status` to `done` on completion or `failed` on failure. If you need approval or a decision, send `blocked` immediately and explain what you need.”
>
> On each report, check the output and reply with the label, your verdict and the next step. Start any work that’s ready and hasn’t been assigned. End your turn after dispatching it. Don’t wait in a loop.

While A1 awaits approval, the coordinator can respond to B1 with “B1 reviewed. Two broken links found. B2 assigned.” After approval, ask the coordinator to continue A1 using its original task ID.

When creating an ordinary task on another computer, set `device` to the computer that will hold the task and its files. If that computer's default model comes from another computer, leave the model and provider location unset to use that default. The receipt's `provider_device_id` shows where the model came from. To use a provider on the computer that holds the task, pass `provider_device_id="local"`.

## Check whether the recipient acted on a report

By default, a report can wake an idle task. If the recipient is busy, the message waits until the current turn ends. Ask Cindy to trace the same label through these steps.

1. **Check the send result.** `wake_kind=queued` confirms only that the message entered the queue. Keep the `queued_message_id` if returned. Don’t resend it.
2. **Check the recipient’s queue.** Call `list_session_queue` with the recipient’s ID as `session_id`. Find the entry in `queue` by message ID or look for the label in `content_summary`. Delivery is in progress when `consuming=true`. Even if the queue is empty, check the conversation.
3. **Look for a verdict.** Pass the recipient’s ID in the `session_ids` array to `get_chat_history`. In `messages`, look for the incoming report followed by a reply with the same label. If you see only the report, check whether the recipient is still working. If the turn ended, ask it to review the existing result and continue.

## Recover a missing report

Use a [scheduled task](/docs/en/work/automation/) for occasional checks. Ask the original coordinator to call `list_dispatched_tasks` and inspect `session_id` and `phase` in `tasks`. A phase of `finished` means only that the turn ended. By default, the list covers unarchived tasks this coordinator created locally with `send_to_session`. Set `include_archived=true` to include archived tasks. Tasks on other computers and collaboration Workers are excluded.

- **The assigned task already answered.** Compare both histories and the recipient’s queue. If the task never reported back, review the result directly from its history or ask it to send just the result. To check the send call, include `tool_use` and `tool_result` in the history query’s `roles`.
- **Delivery is uncertain.** On `DELIVERY_UNKNOWN`, check the target’s history and queue first. A new task may already exist. Look it up using the returned `target_session_id`. Don’t resend or create another task while delivery is uncertain.
- **You changed coordinators.** Ask the old coordinator to stop assigning work and hand over the labels, both sides’ task IDs, reviewed results and open items. The new coordinator’s list won’t show the old assignments. Have it check the old coordinator’s history and queue, then message each existing task by ID with “Send future results to me. Don’t redo the work.” Check reports sent to the old coordinator during the switch and count each result only once.

Use `receipt_status` only to reply to the local task whose assignment started the current turn. If you continued the task yourself, the reply goes to a different task, or it crosses computers, send an ordinary message without that parameter. Otherwise the send fails with `INVALID_ARGS`.
