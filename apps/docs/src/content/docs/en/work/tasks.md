---
title: "Work in a project"
description: "Choose a folder, isolate changes and continue in the same task."
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/SidebarFilterPopover.tsx"
  - "apps/desktop/src/renderer/components/new-chat/WorktreeChipsRow.tsx"
  - "apps/desktop/src/main/goal-host/controller.ts"
  - "apps/desktop/src/renderer/components/chat/MessageSourceLabels.tsx"
  - "apps/mobile/src/session/MessageRenderer.tsx"
  - "docs/faq.md"
verified: 2026-12-06
verifiedRevision: e20b7c95ff798f491b67f21442afdd068a284ad8
---

1. Start a task and select the project folder containing your files. Name the file and describe the result you want.
2. In a Git project, open the branch control and turn on **Run in isolated copy** to give the task its own worktree. This is useful when two tasks change the same project at once.
3. Review the result in the task and send follow-up instructions there. For work with several steps, give a completion condition, such as “continue until these three tests pass”.

For independent pieces of work, ask Cindy to create Workers and give each a scope. Open a Worker's task to see progress or add a request. With the GitHub or GitLab plugin connected, you can also ask Cindy to follow a particular PR or MR.

## Make projects and tasks easier to tell apart

On desktop, open the display settings beside the sidebar task list heading and turn on **Stronger hierarchy**. Devices, projects, and tasks separate into a three-level tree, project rows display their configured icons, and tasks (including leading model icons) indent cleanly under each group. You can also adjust **Tree guide lines** (**None**, **Subtle**, or **Clear**) once Stronger hierarchy is on. The option is off by default. Tasks and Inbox remember your choice separately.

## See where a message came from

In a task on desktop or mobile, select a message’s source label to open the task or group chat it came from. If the source location was saved, Cindy scrolls to the original conversation and highlights the corresponding message. Older messages without a saved location still open the source task or group chat.
