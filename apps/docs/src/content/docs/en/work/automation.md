---
title: "Schedule a task"
description: "Set the time, device and instructions, then inspect a run."
sidebar:
  order: 2
sources:
  - "apps/desktop/src/renderer/features/scheduler/**"
  - "apps/desktop/src/main/scheduler-host/runner.ts"
  - "packages/maker-scheduler/src/companion-model.ts"
verified: 2026-12-08
verifiedRevision: 670398fa5117397284024c9ce86471282e547c18
---

Open Automation on the computer that should do the work, or ask Cindy “Summarize this project's completed work every Friday at 5 pm.”

1. Review the time, time zone, recurrence and working directory in the form.
2. Specify the files to read, what counts as completion and where the result should go. Save and check the next run time.
3. After it runs, open its history to inspect the execution device and output. Pause the automation when you need a break.

If the automation follows the main conversation of a companion using a plugin engine (ACP), leave the model selection empty. If you switch the companion to a plugin engine later, ask Cindy to list the automations bound to that conversation and clear the model overrides on those with a warning. Their next run will use the companion’s current model.

Keep Cindy running and the computer online. When traveling, check the time zone saved with the automation.
