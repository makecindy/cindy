---
title: "Schedule a task"
description: "Set the time, device and instructions, then inspect a run."
sidebar:
  order: 2
sources:
  - "apps/desktop/src/renderer/components/chat/UnreadFailedScheduleBanner.tsx"
  - "packages/maker-shared/src/scheduleModel.ts"
  - "apps/desktop/src/renderer/features/scheduler/**"
  - "apps/desktop/src/renderer/features/cc-agent/hooks/useSessionLifecycleActions.ts"
  - "apps/desktop/src/renderer/features/cc-agent/workdir-browse/WorkdirBrowseRoute.tsx"
  - "apps/desktop/src/main/scheduler-host/quietRunArchive.ts"
  - "apps/desktop/src/main/scheduler-host/runner.ts"
  - "apps/desktop/src/main/scheduler-host/pre-run-hook.ts"
  - "apps/desktop/src/main/scheduler-host/webhook/remote.ts"
  - "apps/desktop/src/main/scheduler-host/webhook/index.ts"
  - "apps/desktop/src/main/scheduler-host/webhook/webhookEndpointCore.ts"
verified: 2026-12-13
verifiedRevision: a17f7783c4720e2aeb91336003f9f927c049d9e2
---

Open Automation on the computer that should do the work, or ask Cindy “Summarize this project's completed work every Friday at 5 pm.”

1. Review the time, time zone, recurrence and working directory in the form.
2. Specify the files to read, what counts as completion and where the result should go. Save and check the next run time.
3. After it runs, open its history to inspect the execution device and output. Pause the automation when you need a break.

Keep Cindy running and the computer online. When traveling, check the time zone saved with the automation.

When editing an automation on another computer from the desktop app, open the model picker to choose a provider shared with that computer and select a model. The picker remembers the source when you reopen the automation. To switch back, choose one of that computer's own providers.

When binding an ACP companion's main conversation, leave the model override empty to use the companion's current model. Saving an explicit override is rejected. If the companion later switches to ACP, ask Cindy to check its bound automations: `schedule_get` and `schedule_list` return `modelSelectionWarning` for incompatible overrides. To repair one, use `schedule_update` to clear `modelAgentKind`, `model`, `providerId`, `effort` and `modelAgentDeviceId` with `null`, and set `fastMode` to `false`. This restriction applies to companion main conversations; ordinary desktop ACP tasks still support temporary model selection.

## What if a check stops a run before it starts?

Check the automation name and the script that ran. When available, Cindy shows the script filename, error code and number of consecutive failed checks. Normal skips do not count as failures. Records from older computers may only show a short message.

Expand **Error Details** to see the original error. Select **Diagnose** to include the check information in a draft, then review it before sending. The task itself did not run.

If you see `MODULE_NOT_FOUND` or `Cannot find module`, compare the path in the error with the automation’s working directory. A missing file can stop the check even when another warning appears first. If several automations share a name, check each path and pause only the one you confirm points to a retired workspace.

## A one-time automation missed its time

An automation that runs only once does not move to next year when its time passes without a run. This usually happens because the computer was off or Cindy was not open. The next time you open Cindy, the linked session moves to **Pending** in the inbox and shows which run was missed.

- **Run it now**: start the run right away. If the session is busy, it does not start; try again when the session is free.
- **Change time**: pick a new date and time within the next year.
- **Skip it**: cancel this run. The conversation in the session is not affected.

On desktop, an automation without a linked session shows this at the top of **Pending**.

## Will an automation still run after I archive its task?

Yes. Archiving hides the task. The linked automation restores it the next time it runs. If the run finishes quietly and you haven't interacted with the task, Cindy puts it back in the archive with its original archive time. To stop runs temporarily, pause the automation in Automations.

When archiving a task on desktop, check the names before selecting **Delete linked automation** or **Delete linked automations**, if available. Once you confirm, Cindy pauses the selected automations and deletes them only after the task is archived. Deletion is permanent.

If archiving doesn't complete, check the status in Automations and resume any automation you want to keep running. If the task was archived but deletion failed, check the names and delete the remaining automations manually.

## Check a manual Webhook address

Open the automation details and expand Connection Settings in the manual GitHub Webhook section. While Cindy waits for the first address, the detail view shows “Preparing the receiving URL…”. If an existing address cannot be refreshed for ten minutes, Cindy hides it and shows “The receiving address is unavailable right now.” The address reappears after a successful refresh.
