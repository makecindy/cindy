---
title: "Schedule a task"
description: "Set the time, device and instructions, then inspect a run."
sidebar:
  order: 2
sources:
  - "apps/desktop/src/renderer/components/chat/UnreadFailedScheduleBanner.tsx"
  - "packages/maker-shared/src/scheduleModel.ts"
  - "apps/desktop/src/renderer/features/scheduler/**"
  - "apps/desktop/src/main/scheduler-host/runner.ts"
  - "apps/desktop/src/main/scheduler-host/webhook/remote.ts"
  - "apps/desktop/src/main/scheduler-host/webhook/index.ts"
  - "apps/desktop/src/main/scheduler-host/webhook/webhookEndpointCore.ts"
verified: 2026-12-12
verifiedRevision: 1251d698c6ab86669e1e4a8364a798a33937d88f
---

Open Automation on the computer that should do the work, or ask Cindy “Summarize this project's completed work every Friday at 5 pm.”

1. Review the time, time zone, recurrence and working directory in the form.
2. Specify the files to read, what counts as completion and where the result should go. Save and check the next run time.
3. After it runs, open its history to inspect the execution device and output. Pause the automation when you need a break.

Keep Cindy running and the computer online. When traveling, check the time zone saved with the automation.

## Set the Webhook run interval

On desktop, edit a standard Webhook automation, expand Advanced settings, and enter a **Minimum run interval (seconds)**. Save the automation. Leave the field empty to use the default of 300 seconds. Enter 0 to turn off the desktop cooldown. Events still wait 15 seconds before running as a batch.

When binding an ACP companion's main conversation, leave the model override empty to use the companion's current model. Saving an explicit override is rejected. If the companion later switches to ACP, ask Cindy to check its bound automations: `schedule_get` and `schedule_list` return `modelSelectionWarning` for incompatible overrides. To repair one, use `schedule_update` to clear `modelAgentKind`, `model`, `providerId`, `effort` and `modelAgentDeviceId` with `null`, and set `fastMode` to `false`. This restriction applies to companion main conversations; ordinary desktop ACP tasks still support temporary model selection.

## What if a check stops a run before it starts?

Check the automation name and the script that ran. When available, Cindy shows the script filename, error code and number of consecutive failed checks. Normal skips do not count as failures. Records from older computers may only show a short message.

Expand **Error Details** to see the original error. Select **Diagnose** to include the check information in a draft, then review it before sending. The task itself did not run.

## Check a manual Webhook address

Open the automation details and expand Connection Settings in the manual GitHub Webhook section. While Cindy waits for the first address, the detail view shows “Preparing the receiving URL…”. If an existing address cannot be refreshed for ten minutes, Cindy hides it and shows “The receiving address is unavailable right now.” The address reappears after a successful refresh.
