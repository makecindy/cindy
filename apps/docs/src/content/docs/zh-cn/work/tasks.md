---
title: "在项目里工作"
description: "选择文件夹、使用隔离副本，并在同一任务中继续修改。"
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/components/new-chat/WorktreeChipsRow.tsx"
  - "apps/desktop/src/main/goal-host/controller.ts"
  - "docs/faq.md"
verified: 2026-12-02
verifiedRevision: 7a8d18b075a118e4c82581007b34f2eb9711ef92
---

1. 新建任务，选择包含文件的项目目录。告诉 Cindy 要改哪个文件、希望得到什么结果。
2. Git 项目可以打开分支控件里的 **在隔离副本中执行**。同时做两项改动时，每个任务可以在自己的副本中工作。
3. 在任务里查看结果，再在同一任务发送修改意见。对于有多步验收条件的工作，可以给出明确目标，例如「直到这三个测试都通过」。

需要几项工作并行时，可以要求 Cindy 创建 Worker，分别给出工作范围。在各个 Worker 的任务中查看进度或补充要求。涉及代码评审的项目，可以在安装并连接 GitHub 或 GitLab 插件后，要求 Cindy 跟进指定 PR 或 MR。
