---
title: "在项目里工作"
description: "选择文件夹、使用隔离副本，并在同一任务中继续修改。"
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/components/new-chat/WorktreeChipsRow.tsx"
  - "apps/desktop/src/main/goal-host/controller.ts"
  - "apps/desktop/src/renderer/components/chat/MessageSourceLabels.tsx"
  - "apps/mobile/src/session/MessageRenderer.tsx"
  - "docs/faq.md"
verified: 2026-12-05
verifiedRevision: 75820bf157dedb0e7c233e129d507a0e0e1e6076
---

1. 新建任务，选择包含文件的项目目录。告诉 Cindy 要改哪个文件、希望得到什么结果。
2. Git 项目可以打开分支控件里的 **在隔离副本中执行**。同时做两项改动时，每个任务可以在自己的副本中工作。
3. 在任务里查看结果，再在同一任务发送修改意见。对于有多步验收条件的工作，可以给出明确目标，例如「直到这三个测试都通过」。

需要几项工作并行时，可以要求 Cindy 创建 Worker，分别给出工作范围。在各个 Worker 的任务中查看进度或补充要求。涉及代码评审的项目，可以在安装并连接 GitHub 或 GitLab 插件后，要求 Cindy 跟进指定 PR 或 MR。

## 查看消息从哪里发出

在桌面或手机的任务里，点击消息的来源标签，可回到发出它的任务或群聊。如果消息保存了来源位置，Cindy 会滚动到原对话并高亮对应消息；没有保存位置的旧消息仍会打开来源任务或群聊。
