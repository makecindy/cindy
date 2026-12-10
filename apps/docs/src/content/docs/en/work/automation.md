---
title: "Schedule a task"
description: "Set the time, device and instructions, then inspect a run."
sidebar:
  order: 2
sources:
  - "apps/desktop/src/renderer/features/scheduler/**"
  - "apps/desktop/src/main/scheduler-host/runner.ts"
  - "apps/desktop/src/main/scheduler-host/project-automation-loader.ts"
  - "apps/desktop/src/main/scheduler-host/teammateScheduleModel.ts"
verified: 2026-12-02
verifiedRevision: 7a8d18b075a118e4c82581007b34f2eb9711ef92
---

Open Automation on the computer that should do the work, or ask Cindy “Summarize this project's completed work every Friday at 5 pm.”

1. Review the time, time zone, recurrence and working directory in the form.
2. Specify the files to read, what counts as completion and where the result should go. Save and check the next run time.
3. After it runs, open its history to inspect the execution device and output. Pause the automation when you need a break.

Keep Cindy running and the computer online. When traveling, check the time zone saved with the automation.

When binding an ACP companion's main conversation, leave the model override empty to use the companion's current model. Saving an explicit override is rejected. If the companion later switches to ACP, ask Cindy to check its bound automations: `schedule_get` and `schedule_list` return `modelSelectionWarning` for incompatible overrides. To repair one, use `schedule_update` to clear `modelAgentKind`, `model`, `providerId`, `effort` and `modelAgentDeviceId` with `null`, and set `fastMode` to `false`. This restriction applies to companion main conversations; ordinary desktop ACP tasks still support temporary model selection.
