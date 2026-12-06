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
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/TaskMoveDialog.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/TaskMoveBanner.tsx"
  - "apps/desktop/src/main/task-migration/service.ts"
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

## 在另一台电脑继续任务

在任务菜单（侧栏任务右键或任务顶部的 **···**）中选择 **在另一台电脑继续…**，选好电脑后点击 **移到 <电脑名>**。也可以在 **移动任务** 子菜单的 **在另一台电脑继续** 下直接选一台电脑，弹窗会预先选好它。任务会带着对话和项目文件移到那台电脑，并在那里接着做。原电脑上的任务变为只读，顶部提示它现在在哪台电脑，点击 **在 <电脑名> 打开** 即可过去。

- 默认到达后自动继续。不需要时，在弹窗里取消勾选 **到达后自动继续**，Cindy 会记住这个选择。
- 任务正在运行时，可以选择等这一轮结束再移，或立即停止并移走。等待期间发了新消息，任务会留在原电脑。
- 模型、推理强度和权限模式沿用原任务。那台电脑上没有同一模型时，会改用可用的模型，并在对话里的分隔线上注明。
- 绑定在任务上的自动化和目标会跟着移过去，在新电脑上继续生效，原电脑上的会删除。脚本自动化、自定义 Webhook 和伙伴的例行任务会留在原电脑并暂停。弹窗会分别列出跟着移走和留在原处的内容。
- 其他任务发给原任务的消息会自动转发到新电脑上的任务，并告诉发送方新地址。通过 IM 对话、官方机器人或飞书卡片发给原任务的消息，会收到任务已移到哪台电脑的回复。分享链接在移走后关闭。
- 项目文件夹以外的内容、正在运行的进程和服务，以及原电脑上的登录状态和设置都不会带走。
- 两台电脑都需要开启远程控制，并更新到支持此功能的 Cindy 版本。来自飞书对话的任务暂不能移动。
- 移动失败时，任务仍留在原电脑，可以照常使用或重试。在手机上打开已移走的任务，输入框会提示它已在另一台电脑继续。
