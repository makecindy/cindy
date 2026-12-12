---
title: "在项目里工作"
description: "选择文件夹、使用隔离副本，并在同一任务中继续修改。"
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/components/chat/SystemCard.tsx"
  - "apps/desktop/src/main/maker-ipc/agentHandoff.ts"
  - "apps/mobile/app/sessions/new.tsx"
  - "apps/mobile/src/session/prepareNewSessionCreation.ts"
  - "apps/mobile/src/session/durableOutboxDelivery.ts"
  - "apps/desktop/src/renderer/components/chat/MessageStream.tsx"
  - "apps/desktop/src/renderer/hooks/useSidebarHierarchy.ts"
  - "apps/desktop/src/renderer/features/cc-agent/CCAgentSidebarUpper.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/SidebarFilterPopover.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/DeviceSectionHeader.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/sections/ProjectsSection.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/sections/ProjectNode.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/ProjectIcon.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/TaskInbox.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/TaskInboxSectionList.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/SessionItem.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/SessionCard.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/SessionInfoMeta.tsx"
  - "apps/desktop/src/renderer/styles/globals.css"
  - "apps/desktop/src/renderer/components/new-chat/WorktreeChipsRow.tsx"
  - "apps/desktop/src/renderer/components/new-chat/BranchWorkspaceSubpanes.tsx"
  - "apps/desktop/src/renderer/components/status/WorktreeStorageChip.tsx"
  - "apps/desktop/src/main/goal-host/controller.ts"
  - "apps/desktop/src/renderer/components/chat/MessageSourceLabels.tsx"
  - "apps/mobile/src/session/MessageRenderer.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/TaskMoveDialog.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/TaskMoveBanner.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/TaskMoveSubmenu.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/runningTaskMove.ts"
  - "apps/desktop/src/main/task-migration/service.ts"
  - "apps/desktop/src/renderer/components/chat/errorReasonI18n.ts"
  - "apps/desktop/src/main/task-migration/moveBindings.ts"
  - "apps/desktop/src/renderer/components/chat/WorktreeRestoreBanner.tsx"
  - "apps/mobile/src/session/WorktreeRestoreBanner.tsx"
  - "docs/faq.md"
verified: 2026-12-12
verifiedRevision: 2394d922885613f50e154a4619d73d6787877ad3
---

1. 新建任务，选择包含文件的项目目录。告诉 Cindy 要改哪个文件、希望得到什么结果。
2. Git 项目可以打开分支控件里的 **在隔离副本中执行**。同时做两项改动时，每个任务可以在自己的副本中工作。在手机上，点 **改用 worktree**，打开源分支列表，就可以选择本地分支或电脑上已 fetch 的远端分支，例如 `origin/feature/example`。
   在桌面任务的输入框里输入 `@`，可以查找副本中的文件和文件夹。Claude Code 任务也会列出副本中定义的项目代理。
3. 在任务里查看结果，再在同一任务发送修改意见。对于有多步验收条件的工作，可以给出明确目标，例如「直到这三个测试都通过」。

桌面新建任务页的分支红点也会因本地分支较多而出现。**直接清理**只列出 worktree，因此列表可能为空。选择七天内不再提醒，只会隐藏当前仓库的红点。

在已打开的桌面任务里，把鼠标移到输入框下方的存储提示上，可以查看占用和可清理空间。点击灰色占用数字打开 **使用中**，点击可清理提示或磁盘空间告警打开 **可清理**。

需要几项工作并行时，可以要求 Cindy 创建 Worker，分别给出工作范围。在各个 Worker 的任务中查看进度或补充要求。涉及代码评审的项目，可以在安装并连接 GitHub 或 GitLab 插件后，要求 Cindy 跟进指定 PR 或 MR。

手机新建任务时，如果提示目标电脑没有可用引擎，请在提示中的电脑上安装引擎，重启 Cindy，再点任务里的 **重试**。如果已经返回首页，重新打开 **新建任务**，核对保留的原文和目标电脑后点发送。

## 让项目和任务更容易区分

在桌面侧栏，打开任务列表标题旁的显示设置，勾选 **加强层级**。项目/分组与对话任务会以更清晰的缩进树状结构呈现（当有已连接的远程设备且开启按设备分组时，顶部会展示电脑分组形成三级树；收件箱模式下则按各收件箱分组缩进），项目行在已配置或自动识别到图标时直接展示对应图标，任务行（含开启时显示的行首模型图标）清晰归属在对应分组下；开启后还可在 **树形引导线** 中自定义选择 **无 / 柔和 / 明显**。这个选项默认关闭，任务列表和收件箱分别记住你的选择。

## 在同一任务里切换模型

在输入框旁选择模型，发送下一条消息。切换引擎后，点对话中的切换提示可以查看交接内容。如果显示工作记录数量，再点下方的交接标题即可查看详情。切回原引擎时，提示会说明是否恢复了原会话，以及离开期间的记录是否经过压缩。压缩只影响本次交接，仍可向上翻看原消息。

## 恢复已归档任务的 worktree

打开已归档的任务，在回收提示中点 **恢复 worktree**。如果提示无法核实其他任务是否仍在使用此 worktree，恢复会暂停，归档时保存的草稿仍在快照中。稍后可以从同一按钮重试。恢复成功后，打开原 worktree 即可继续编辑草稿。

## 回到之前的一轮提问

在桌面端的任务或伙伴私聊中，当已加载至少四轮提问且左侧空间足够时，消息区左边会显示一列刻度。悬停可预览该轮内容，点击可跳到原消息。要对两类对话一起关闭刻度，请在设置中搜索「显示提问导航条」并关闭开关。

## 查看消息从哪里发出

在桌面或手机的任务里，点击消息的来源标签，可回到发出它的任务或群聊。如果消息保存了来源位置，Cindy 会滚动到原对话并高亮对应消息；没有保存位置的旧消息仍会打开来源任务或群聊。

## 把任务移到其他项目

在任务菜单（侧栏任务右键或任务顶部的 **···**）中打开 **移动任务**，选一个项目，或选 **选择项目文件夹**、**新建项目…**、**移到对话**。任务留在同一台电脑，换到新位置继续。

任务正在运行时，Cindy 会先问你怎么移：选 **这一轮结束后再移**，这一轮结束后任务会自动移过去，提示里的 **取消移动** 可以撤回；选 **立即停止并移走**，会先停止这一轮，再移动任务。

## 在另一台电脑继续任务

在任务菜单中打开 **移动任务**，在 **在另一台电脑继续** 下选一台电脑，核对弹窗内容后点击 **移到 <电脑名>**。任务会带着对话和项目文件移到那台电脑，并在那里接着做。原电脑上的任务变为只读，顶部提示它现在在哪台电脑，点击 **在 <电脑名> 打开** 即可过去。

- 默认到达后自动继续。不需要时，在弹窗里取消勾选 **到达后自动继续**，Cindy 会记住这个选择。
- 如果 Pi 任务提示模型来源已断开，在新电脑上打开该任务，从模型选择器换到已连接的来源，再点 **重试**。队首保留着原来的续跑消息，无需重新输入。
- 任务正在运行时，可以选择等这一轮结束再移，或立即停止并移走。等待期间发了新消息，任务会留在原电脑。
- 模型、推理强度和权限模式沿用原任务。那台电脑上没有同一模型时，会改用可用的模型，并在对话里的分隔线上注明。
- 绑定在任务上的自动化和目标会跟着移过去，在新电脑上继续生效；原电脑上的这些自动化会删除，目标会停止。脚本自动化，以及配置了预运行命令、自定义 Webhook 或将结果发到指定 Cindy 群聊的自动化，会留在原电脑并暂停。伙伴的例行任务也留在原电脑，运行时会跳过已移走的任务。弹窗会分别列出跟着移走和留在原处的内容。
- 其他任务发给原任务的消息会自动转发到新电脑上的任务，并告诉发送方新地址。通过 IM 对话、官方机器人或飞书卡片发给原任务的消息，会收到任务已移到哪台电脑的回复。分享链接在移走后关闭。
- 项目是有远程仓库的 Git 仓库时，只传代码改动：还没推送的提交、暂存和未暂存的修改、新文件，以及 `.worktreeinclude` 里列出的被忽略文件（例如 `.env`）。那台电脑上已有同一个仓库，任务会在里面新建一个 worktree；没有就先克隆一份。依赖、构建产物等其他被 Git 忽略的文件不带，任务到了那边会按需重新安装。那台电脑拿不到这个仓库（例如没有访问权限）时，会自动改为带上整个项目文件夹。
- 项目文件夹以外的内容、正在运行的进程和服务，以及原电脑上的登录状态和设置都不会带走。
- 两台电脑都需要开启远程控制，并更新到支持此功能的 Cindy 版本。来自飞书对话的任务暂不能移动。
- 移动失败时，任务仍留在原电脑，可以照常使用或重试。在手机上打开已移走的任务，输入框会提示它已在另一台电脑继续。
