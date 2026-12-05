---
title: "Work in a project"
description: "Choose a folder, isolate changes and continue in the same task."
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/components/new-chat/WorktreeChipsRow.tsx"
  - "apps/desktop/src/main/goal-host/controller.ts"
  - "docs/faq.md"
verified: 2026-12-02
verifiedRevision: 7a8d18b075a118e4c82581007b34f2eb9711ef92
---

1. Start a task and select the project folder containing your files. Name the file and describe the result you want.
2. In a Git project, open the branch control and turn on **Run in isolated copy** to give the task its own worktree. This is useful when two tasks change the same project at once.
3. Review the result in the task and send follow-up instructions there. For work with several steps, give a completion condition, such as “continue until these three tests pass”.

For independent pieces of work, ask Cindy to create Workers and give each a scope. Open a Worker's task to see progress or add a request. With the GitHub or GitLab plugin connected, you can also ask Cindy to follow a particular PR or MR.
