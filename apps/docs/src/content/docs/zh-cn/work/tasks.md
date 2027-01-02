---
title: "在项目里工作"
description: "选择文件夹、使用隔离副本，并在同一任务中继续修改。"
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/features/cc-agent/CCAgentSidebarUpper.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/BulkSettingsDialog.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/lib/bulkSessionSettings.ts"
  - "apps/desktop/src/renderer/features/bots/BotDmThreadHost.tsx"
  - "apps/desktop/src/renderer/features/bots/BotHomeComputerSetting.tsx"
  - "apps/desktop/src/renderer/features/bots/CloudCompanionOfflineView.tsx"
  - "apps/desktop/src/renderer/features/bots/CompanionDecisionCard.tsx"
  - "apps/desktop/src/renderer/features/bots/CompanionDecisionPanel.tsx"
  - "apps/desktop/src/renderer/features/bots/CompanionShadowBanner.tsx"
  - "apps/desktop/src/renderer/features/bots/RemoteBotSessionView.tsx"
  - "apps/desktop/src/renderer/features/bots/companionHomeNotice.ts"
  - "apps/desktop/src/renderer/features/bots/BotGroupChatView.tsx"
  - "apps/desktop/src/renderer/features/bots/BotGroupTimelineItem.tsx"
  - "apps/desktop/src/renderer/features/bots/botGroupOutbox.ts"
  - "apps/desktop/src/renderer/components/chat/MessageActionBar.tsx"
  - "apps/desktop/src/renderer/components/chat/BotStartedTasks.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/EmptyProjectsDialog.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/AddFolderAsProject.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/lib/projectGrouping.ts"
  - "apps/desktop/src/renderer/features/right-sidebar/plugins/review"
  - "apps/desktop/src/renderer/features/right-sidebar/RightSidebarShell.tsx"
  - "apps/desktop/src/renderer/features/right-sidebar/lib/closedTabs.ts"
  - "apps/desktop/src/renderer/features/right-sidebar/lib/reopenClosedSidebarTab.ts"
  - "apps/desktop/src/shared/appShortcuts.ts"
  - "apps/desktop/src/main/git-review/commitOpsCore.ts"
  - "apps/desktop/src/renderer/lib/commitFailurePrompt.ts"
  - "apps/desktop/src/renderer/features/right-sidebar/plugins/review/ReviewRepoSelector.tsx"
  - "apps/desktop/src/main/git-review/multiRepoCore.ts"
  - "apps/desktop/src/main/git-review/ipc.ts"
  - "apps/desktop/src/renderer/features/cc-agent/CCAgentSessionView.tsx"
  - "apps/desktop/src/renderer/components/settings/BotRotationSettingsCard.tsx"
  - "apps/desktop/src/main/localDb/ipc/botCanonicalRotationCore.ts"
  - "apps/desktop/src/main/maker-ipc/memoryTidyChangesCore.ts"
  - "apps/desktop/src/main/maker-ipc/globalMemoryTidy.ts"
  - "apps/desktop/src/renderer/components/settings/MemorySection.tsx"
  - "apps/desktop/src/renderer/components/settings/MemoryTidyRunDiff.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/NewMakerDraftRoute.tsx"
  - "apps/desktop/src/renderer/state/newMakerDraft.ts"
  - "apps/desktop/src/renderer/features/bots/TeammatesSection.tsx"
  - "apps/desktop/src/renderer/features/bots/useRemoteBots.ts"
  - "apps/desktop/src/renderer/features/bots/remoteBotRoster.ts"
  - "apps/desktop/src/main/localDb/ipc/botRemoteResourceProvider.ts"
  - "apps/desktop/src/main/localDb/ipc/botRemoteResourceProjection.ts"
  - "apps/desktop/src/main/worktree/projectCheckoutCore.ts"
  - "apps/desktop/src/main/worktree/WorktreeManager.ts"
  - "apps/desktop/src/main/worktree/checkoutAdviceCore.ts"
  - "apps/desktop/src/main/worktree/checkout.ts"
  - "apps/desktop/src/main/worktree/checkoutCore.ts"
  - "apps/desktop/src/main/worktree/hibernateWorktreeCore.ts"
  - "apps/desktop/src/main/maker-ipc/workingDirectoryPreflight.ts"
  - "apps/desktop/src/main/hook-control/session-runner.ts"
  - "apps/desktop/src/main/localDb/completeSessionsCore.ts"
  - "apps/desktop/src/main/mcp-integrations/idleImWorktrees.ts"
  - "apps/desktop/src/renderer/components/chat/SystemCard.tsx"
  - "apps/desktop/src/main/maker-ipc/agentHandoff.ts"
  - "apps/desktop/src/main/maker-ipc/chatExecutionSettlement.ts"
  - "apps/desktop/src/main/maker-ipc/chatServerMediaCore.ts"
  - "apps/mobile/src/session/InlineQueueSection.tsx"
  - "apps/mobile/src/session/inputProjectionError.ts"
  - "packages/maker-shared/src/agentInputProjection.ts"
  - "apps/mobile/src/session/AutoContinueNotice.tsx"
  - "apps/mobile/app/sessions/new.tsx"
  - "apps/mobile/src/session/WorktreeBranchSheet.ios.tsx"
  - "apps/mobile/src/session/WorktreeBranchSheet.tsx"
  - "apps/mobile/src/session/useNewSessionWorktreeSync.ts"
  - "apps/mobile/src/session/prepareNewSessionCreation.ts"
  - "apps/desktop/src/renderer/components/chat/PendingQueueBubble.tsx"
  - "apps/desktop/src/renderer/lib/makerChatStore.ts"
  - "apps/mobile/src/session/durableOutboxDelivery.ts"
  - "apps/mobile/src/session/useSessionListActions.ts"
  - "packages/maker-shared/src/liveTaskPriority.ts"
  - "apps/mobile/src/session/offlineInboxIntents.ts"
  - "apps/mobile/src/session/useOfflineInboxReplayNotice.ts"
  - "apps/desktop/src/renderer/components/chat/MessageStream.tsx"
  - "apps/desktop/src/renderer/components/chat/AssistantMessage.tsx"
  - "apps/desktop/src/renderer/components/chat/ProgressDisclosure.tsx"
  - "apps/desktop/src/renderer/components/chat/useFileChipContextMenu.tsx"
  - "apps/desktop/src/renderer/components/chat/UserMessage.tsx"
  - "apps/desktop/src/renderer/components/chat/AgentMessage.tsx"
  - "apps/desktop/src/renderer/components/settings/ChatLayoutSettings.tsx"
  - "apps/desktop/src/renderer/components/chat/GeneratedFilesCard.tsx"
  - "apps/desktop/src/renderer/components/chat/AgentActionRow.tsx"
  - "apps/desktop/src/renderer/components/chat/TurnChangesCard.tsx"
  - "apps/desktop/src/renderer/components/chat/UserMessageImageLink.tsx"
  - "apps/desktop/src/main/cindy-brain/fileOpenerSlot.ts"
  - "apps/desktop/src/main/bootstrap-electron.ts"
  - "apps/desktop/src/renderer/components/chat/ErrorBanner.tsx"
  - "apps/desktop/src/main/maker-ipc/sessionRuntimeSelectionApply.ts"
  - "apps/desktop/src/renderer/components/new-chat/WorktreeChipsRow.tsx"
  - "apps/desktop/src/renderer/components/new-chat/BranchWorkspaceSubpanes.tsx"
  - "apps/desktop/src/renderer/components/status/WorktreeStorageChip.tsx"
  - "apps/desktop/src/main/goal-host/controller.ts"
  - "apps/desktop/src/renderer/components/chat/MessageSourceLabels.tsx"
  - "apps/mobile/src/session/MessageRenderer.tsx"
  - "apps/mobile/src/session/AgentMessageView.tsx"
  - "apps/mobile/src/settings/ReadingAppearanceSettings.tsx"
  - "apps/host/src/agent/wave4/taskSendCore.ts"
  - "apps/host/src/device-link/taskCopyPeerAttachmentCore.ts"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/TaskMoveDialog.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/TaskMoveBanner.tsx"
  - "apps/host/src/agent/wave4/taskCopyCore.ts"
  - "apps/host/src/agent/wave4/taskWaitingCore.ts"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/TaskMoveSubmenu.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/runningTaskMove.ts"
  - "apps/desktop/src/renderer/features/cc-agent/PendingTaskMoveChip.tsx"
  - "apps/desktop/src/main/task-migration/service.ts"
  - "apps/desktop/src/renderer/components/chat/errorReasonI18n.ts"
  - "apps/desktop/src/main/task-migration/moveBindings.ts"
  - "apps/desktop/src/main/worktree/sessionUnmergedCore.ts"
  - "apps/desktop/src/renderer/components/chat/WorktreeCheckoutNotice.tsx"
  - "apps/desktop/src/renderer/components/chat/WorktreeDependenciesBanner.tsx"
  - "apps/desktop/src/main/worktree/dependencyPrepCore.ts"
  - "apps/desktop/src/renderer/components/chat/WorktreeRestoreBanner.tsx"
  - "apps/mobile/src/session/WorktreeRestoreBanner.tsx"
  - "apps/desktop/help-knowledge/voice-input.md"
  - "docs/faq.md"
  - "packages/maker-core/src/agents/acp/session.ts"
  - "apps/desktop/src/renderer/components/chat/SystemCard.tsx"
  - "packages/maker-core/src/agents/claude-code/index.ts"
  - "packages/maker-core/src/agents/codex/index.ts"
  - "packages/maker-core/src/agents/claude-code/translator.ts"
  - "apps/mobile/src/session/ComposerPalettePanel.tsx"
  - "apps/mobile/src/session/useAtResourcePalette.ts"
  - "apps/desktop/src/renderer/features/cc-agent/lib/bulkArchiveUndo.ts"
  - "apps/desktop/src/renderer/features/cc-agent/hooks/useBulkSessionArchive.ts"
  - "apps/desktop/src/renderer/features/cc-agent/hooks/useSessionGroupArchive.ts"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/SessionShareExportDialog.tsx"
  - "apps/desktop/src/renderer/lib/sessionMarkdownExport.ts"
  - "apps/desktop/src/main/sessionMarkdownSave.ts"
  - "apps/desktop/src/shared/sessionMarkdownFileName.ts"
verified: 2026-12-31
verifiedRevision: 67b245a2283bc8b05c34e6f3fcdbd201b85ab8f3
---

1. 新建任务，选择包含文件的项目目录。告诉 Cindy 要改哪个文件、希望得到什么结果。
2. 在 Git 项目里，打开分支菜单。如果希望直接使用当前目录和未提交的改动，关闭 **新建独立副本**。打开这个开关，可以选择本地分支或已获取的远端分支，例如 `origin/feature/example`。在手机上，勾选 **worktree**，再点左侧的分支名。
3. 在任务里查看结果，再在同一任务发送修改意见。对于有多步验收条件的工作，可以给出明确目标，例如「直到这三个测试都通过」。

跨项目跟进长期工作时，参见[协调多个并行任务](/docs/zh-cn/work/parallel-tasks/)，了解怎样交件、核收和接手未完成的工作。

在桌面端使用 **存起来并切换** 时，如果子模块里有未提交的改动或未跟踪文件，Cindy 会在保存父仓库改动前停下。先在子模块中处理这些文件，再重试。

桌面端的新建对话输入框默认居中。要让输入框在发送第一条消息前后都留在底部，请在 **设置 → 外观 → 新建对话输入框位置** 选择 **底部**。任务建议或首次使用引导会出现在输入框上方，空间不足时可以滚动查看。

桌面本机新建任务时，Cindy 会记住你主动选择的模型。如果已保存的模型不可用，在输入框下方选择其他可用模型，即可更新之后新建任务使用的默认模型。从「最近」选择模型时，历史推理强度仅用于当前任务。

### 选择桌面引擎存放目录

首次下载前，可以为 Claude Code 和 Codex 选择共用目录，或沿用默认目录。之后可在「设置 → 关于」更改或恢复默认目录，重启后生效。已有文件留在原处，新目录中缺少的引擎会重新下载。

启动任务时，如果无法验证自定义目录或引擎文件，任务会停止启动。若磁盘已断开或目录被替换，请重新连接原磁盘，或在「设置 → 关于」选择新的空目录，然后重启应用。

### 选择什么时候创建独立副本

如果当前电脑和引擎支持按需创建，在桌面或手机上打开独立副本开关时，Cindy 会默认选用 **按需创建**。要提前准备副本，在分支菜单里选择 **立即创建**。手机上的菜单叫 **分支与工作区**。

- **按需创建** 适合先查代码。Cindy 会记住任务开始时所选分支的提交，只读取这个版本的文件。检出前也可以查这次提交及其祖先的本地提交记录、变更文件列表和包含指定提交的本地分支。让 Cindy 编辑、编译或测试时，它会把同一版代码检出到独立工作区，在原任务里继续。主目录里的未提交修改不会带进来。
- **立即创建** 适合一开始就要开发，或要在输入框中用 `@` 挑选副本里的文件。选择稀疏检出配置后，创建副本时仍会使用这份配置。

任务使用快照时，权限选择器旁会显示 **只读快照**。浏览器只能读取指定文档站，桌面操作工具暂不可用。如果快照拦截了网址，Cindy 可以说明请求尚未发往网站。检出隔离副本后，所选权限档生效。

桌面本机任务在等待检出时会显示预留的工作区名和分支名，正式检出时才会创建该分支。检出前，插件调用和外部访问受限。此时缺少工具入口，无法据此判断插件是否已安装、是否获得授权或网关是否正常。

如果 Git 后台检出失败，即使独立副本的目录还在，Cindy 也会阻止本机任务在不完整的副本中开始下一轮。如果桌面横幅提示 Git 无法读取检出所需的对象，请先将缺失的对象下载到本地仓库，再重试。请先检查本地仓库能否正常检出所选分支。如果重发仍失败，保留原副本中的改动，再新建任务并选择 **新建独立副本**。

本机 Claude Code、Codex 和 Pi 可以在原任务里申请检出。例如，直接说“用插件查询本机请求历史”或“点击已打开的计算器里的数字 7”。外部只读查询会优先使用获准的项目查询。如果快照无法完成请求，可以直接说“请检出独立副本并继续刚才的请求”，无需修改文件或提交代码。切换到自动模式不会检出副本。

本机 Claude Code 或 Codex 任务需要用 SSH 等工具查询外部信息时，如果待检出提示中显示 **填入检出请求**，点击它。检查草稿，按需补充查询内容后发送。

本机 Claude Code 和 Codex 会先请你确认检出。确认只允许准备副本，拒绝或取消会保留只读快照。检出后，Cindy 在同一提交上继续原任务，保留项目绑定和聊天记录。命令、联网、插件调用和桌面操作仍须遵守工具和操作系统的权限设置。

如果 Claude Code、Codex 或 Pi 提示 GitHub 查询不可用，请检查查询参数，并确认 cindy-github 插件已安装、启用并获得授权。

在桌面端选择 Git 仓库里的子目录时，Cindy 默认直接在所选目录工作。若这个目录包含多个独立仓库，想隔离修改，请先选择要修改的仓库根目录，再打开 **新建独立副本**。在子目录上主动打开这个开关，会为所属仓库创建副本，副本里只包含所选提交中的内容。

桌面和手机会在当前客户端记住项目选择。远程操作时，不同电脑上的同名项目分别保存。选择远程仓库根目录且未设置过该项目时，沿用执行电脑的默认值。仓库以往准备较慢时，菜单会推荐按需创建。按需查询支持执行电脑上的 Claude Code、Codex 和 Pi。使用其他引擎或执行端不支持时，开启隔离的任务会先准备副本。准备失败时，检查磁盘空间和项目目录后重新发送消息。

打开自动清理后，符合闲置期限的独占副本可以休眠。Cindy 会保留未提交改动、运行中、排队中、等待回复、被自动化或其他任务使用的工作区。需要备份大文件但预计腾不出多少空间时，也会保留副本。下次发送消息会自动恢复。

普通任务点 **完成** 仍按原规则归档。要继续时，打开历史任务，直接发送新消息。Cindy 会尝试恢复任务和工作区。归档的任务也可以先换模型或供应商，任务保持归档，新选择从下一条消息开始使用。若恢复失败，先处理恢复提示，再重试发送。如果归档的任务曾把工作派给同一台电脑上的其他任务，对方交回结果时，Cindy 会自动恢复它，静默处理后重新归档；需要你处理时，任务会留在列表里。

在桌面侧栏批量归档分组或多选任务后，提示会在 8 秒内提供 **撤销** 按钮，点击可恢复本次归档成功的任务；期间已被恢复、删除或重新归档的任务保持不变。

任务绑定的自动化如果 10 分钟内还会再次运行，新结果会先留在收件箱的 **进行中**。到时间后没有开始运行，任务才会移到 **待处理**。运行失败或需要你回答时，任务会立即移到 **待处理**。

自动化开始运行时，任务会移到 **进行中**。运行结束后，如果还有结果没处理，任务会回到 **待处理** 里原来的位置，有新结果时排到前面。运行中需要你回答时，任务会立即移到 **待处理**。手机和电脑使用相同的顺序。

在手机收件箱里左滑置顶、仍绑定聊天或有自动化跟进的任务，点 **完成**。如果电脑上已有新进展，Cindy 会刷新列表，保留任务和新回复的未读标记，并在列表底部短暂提示。查看最新内容后，仍想标为已处理时，再点一次 **完成**。

手机与电脑断开连接时也可以点 **完成**。重连后，Cindy 会保留有新进展的任务。多个任务有新进展时，提示会显示总数。

桌面新建任务页的分支红点也会因本地分支较多而出现。**直接清理**只列出 worktree，因此列表可能为空。选择七天内不再提醒，只会隐藏当前仓库的红点。

在已打开的桌面任务里，输入框下方的存储提示会显示后台估算的占用和可清理空间。首次估算前会显示 **未估算**。悬停可查看估算时间，在面板里点击刷新可以优先重新估算。磁盘空间告警根据磁盘剩余空间显示。

需要几项工作并行时，可以要求 Cindy 创建 Worker，分别给出工作范围。在各个 Worker 的任务中查看进度或补充要求。涉及代码评审的项目，可以在安装并连接 GitHub 或 GitLab 插件后，要求 Cindy 跟进指定 PR 或 MR。

在电脑或手机上打开 **设置 → 外观 → Worker 汇报**，选择 **仅一行**，每条汇报就只显示发送方一行。异常终止的汇报仍有红色警告标记。点发送方可展开全文，再点一次收起。选回 **预览** 即可恢复默认显示。每台设备分别保存选择。

在派活的电脑上打开 **设置 → 通用 → 协同 → 远程 Worker 默认模型**，可以在同一个选择器里选模型和推理强度。以后从这台电脑派到其他电脑的新 Worker 默认使用这个组合，Cindy 帮你派活时也一样。运行 Worker 的电脑会选择供应商。已有任务保持原样，单次派活时也可以另选模型。选回 **自动选择** 即可取消这个默认值。

归档跨电脑 Worker 时，如果无法确认同账号供应电脑上的运行已停止，Worker 会继续占用团队名额。若提示 Worker 所在电脑已关闭控制，请在这台电脑的 **设置 → 远程连接 → 我的设备** 中找到提示里的供应电脑，检查 **我可以 → 控制它**。若提示未获准访问，请在供应电脑上检查远程控制权限。若提示 Worker 所在电脑的账号已变更，请确认两台电脑登录同一账号。恢复访问后重试归档。如果 Worker 正在启动或仍在运行，请稍后重试。

手机新建任务时，如果提示目标电脑没有可用引擎，请在提示中的电脑上安装引擎，重启 Cindy，再点任务里的 **重试**。如果已经返回首页，重新打开 **新建任务**，核对保留的原文和目标电脑后点发送。

### 自动准备依赖

新的独立副本不会复制或共享主目录里的 `node_modules`。项目根目录有 `package.json` 和 pnpm、npm、Yarn 或 Bun 的锁文件时，Cindy 可以在后台安装依赖，任务不用等它完成。

第一次为某个项目准备依赖前，输入框上方会显示要运行的命令和项目安装脚本。点 **允许并准备** 后才会运行；点 **这次不用** 则跳过。允许的记录只保存在这台电脑的当前账号下。之后的副本如果命令、锁文件、包管理器配置、安装脚本和脚本直接调用的文件都没变，会自动准备；有变化就再次询问。这些文件再引用的其他文件不在检查范围内。

准备过程中可以点 **取消**。失败或取消后，副本会保留，任务可以继续，也可以点 **重试**。自动化任务和从手机、聊天发起的任务只会使用已有的允许记录；没有记录时不安装，直接继续。

有多种包管理器的锁文件，且 `package.json` 没有用 `packageManager` 指明时，Cindy 不会猜测。使用稀疏检出配置的副本也不会自动准备。

## 从审查面板请求修改

在可发送消息的桌面任务中，打开右侧的**审查**，展开文件，点击行号添加批注。要引用片段，先在同一变更块的同一侧选中代码，再点击选区内的行号。删除行用旧文件行号，新增行用新文件行号。

可以连续给多个文件添加批注，在差异下方编辑或删除。点击**发送批注**会把所有批注合成一条消息发给当前任务，原有输入草稿会保留。取消勾选**发送后清空**可保留已发批注。发送失败时，检查任务状态后重试。批注仅保存在当前窗口中，重新加载窗口后会消失。

## 恢复右侧栏刚关闭的标签页

在桌面端任务中，按 **⌘⇧T**（macOS）或 **Ctrl+Shift+T**（Windows / Linux），可按关闭先后倒序恢复当前任务右侧栏里刚关掉的网页、文件、媒体预览或代码审查标签页，每个任务最多记住最近 10 条。右侧栏处于收起状态且有可恢复记录时，会自动展开并恢复。在群聊中，这组快捷键仍用于开关话题列表。可在**设置 → 快捷键**中自定义该快捷键。

## 在飞书等聊天中继续项目任务

在收件箱里对仍绑定聊天的任务点 **完成**，任务会移到 **已处理**。在原聊天中继续提问，Cindy 会沿用原任务和已有的工作区。也可以从 **已处理** 中点 **恢复任务**。如果要结束这段对话，请明确选择 **归档**。归档后再发消息会新建任务。

使用官方机器人连接 Git 项目时，本机 Claude Code、Codex 和 Pi 可以先只读查询。需要修改项目文件时，Cindy 会准备独立 worktree，在同一个任务中继续。如果准备失败，原项目不会被修改，重新发送请求即可重试。使用 ACP 或远程引擎时，Cindy 会先准备 worktree。

在电脑或手机上打开同一个任务，直接从任务界面发送消息时，Cindy 会先为仍处于只读查询阶段的 Git 项目准备独立工作区。仅打开任务不会触发创建。

开启工作区自动清理后，超过所选闲置天数的已处理任务可能会休眠。Cindy 只会回收独占、没有未提交改动且能验证恢复的工作区。下次在原聊天中发消息或为任务切换引擎时，Cindy 会先恢复工作区。恢复失败时会停止执行，保留恢复信息。

## 在 Codex 压缩请求超限后继续

桌面端本机任务中，Codex 远程压缩请求超过本机 Proxy 上限时，Cindy 会尝试用摘要压缩或根据已保存的记录重建上下文。若仍未恢复，提示会列出请求大小和上限。数字前的 `>` 表示实际大小超过该值。

点**继续任务**，或在原任务里发一条消息，说明还要核对哪些结果。原对话仍可查看。重建的上下文可能省略媒体和较长的工具输出。

## 查看插件引擎的上下文

在 ACP 插件引擎任务里发送 `/context`，展开 **上下文用量**。**文本估算**列出 Cindy 下发和可见的文本，包括指令、已下发的工具声明和对话文本。支持上报窗口用量的引擎会在卡片中另外显示实测值。

缓存用量显示「—」表示引擎的缓存回执不完整。引擎明确上报缓存为零时，命中率仍可显示为 0%。

## 压缩插件引擎的上下文

在桌面端，使用共享模型或另一台电脑插件引擎（ACP）的任务空闲时，可以点上下文圆环，或在输入框输入 `/compact`。引擎支持该命令时会压缩原会话的上下文。请勿附加指令。

## 在同一任务里切换模型

在输入框旁选择模型，发送下一条消息。切换引擎后，点对话中的切换提示可以查看交接内容。如果显示工作记录数量，再点下方的交接标题即可查看详情。切回原引擎时，提示会说明是否恢复了原会话，以及离开期间的记录是否经过压缩。压缩只影响本次交接，仍可向上翻看原消息。

在桌面端，如果 Cindy 提示无法确认 Pi 任务已使用的上下文，消息会保留在队列里。此时 Cindy 无法判断目标模型能否容纳已有上下文。提示会列出已知的当前模型和目标模型名称。点 **请选择模型和供应商**，选回原模型或选择上下文窗口不小于原模型的模型，再重试发送队首消息。要使用窗口更小的模型，可以新建任务。伙伴主对话是长期共享的会话，不能靠新建任务绕过；可以在伙伴设置里选择 **重启伙伴** 重建上下文（历史记录和待发消息会保留，失败的待切换模型选择会被清理），重启后重新选择可用或上下文窗口较小的模型，再发送消息。

在手机上或桌面端为已有会话的远程 Claude Code 任务选模时，如果远程目录已过期或无法核实模型窗口，选择器会在对应的模型行或收藏行标出「上下文窗口未核实」；若此时任务电脑和模型供应电脑都在线且报告的 Cindy 版本不同，会一并提示两者的版本。上下文窗口已核实的模型不会显示版本差异。仍可选择该模型，但发送时切换可能会失败。

跨设备切换远程模型后，如果发送失败，先看队列提示。窗口校验失败时，手机和桌面端也会显示已知的版本差异。若远程模型目录已过期，可等目录刷新后重试。若无法检查目录或核实目标型号的窗口大小，在手机上点 **切换模型**，在桌面端点 **请选择模型和供应商**，选回原型号或选择窗口大小已核实的型号。如果消息仍在队首，手机上点 **重试发送**，桌面端点 **重试**。未改选时，重试会再次尝试上次的选择。

手机上遇到模型额度用完时，如果卡片显示自动继续时间，可以等到该时间，也可以点 **取消自动继续** 停止本次等待。点卡片标题查看错误详情、手动重试或打开诊断。

要换模型，点 **切换模型**，选择可用的模型，再点 **重试发送**。只打开选择器不会重发消息。如果卡片直接给出可切换的模型，点对应按钮会切换并尝试继续。

在手机上，切换智能路由失败时，可以留在选择器里展开错误详情，查看各个来源不可用的原因。自动继续期间，如果后续消息已暂停，点 **继续发送队列** 可以恢复排队消息的发送。

- 新建任务或发送失败时，按提示重试、换模型或返回编辑。已保留的消息可以从更多菜单删除。短暂断线后，Cindy 会尝试自动恢复发送。如果仍显示「发送结果未确认」，点一次 **重试**。Cindy 会核对送达状态，必要时补发原消息。
- 输入 `/` 或 `@` 时，即使列表只加载了一部分，也可以选择已有选项。遇到临时故障，点 **重试** 重新加载。如果手机提示无法搜索此文件夹，请在已添加的项目文件夹中打开任务，再输入 `@`。
- 附件预览失败时，先按提示检查电脑连接、文件位置或访问权限，再重试取回。
- 自动化报错时，点 **查看自动化** 核对最近的运行记录。如果上一次点 **立即运行** 后没有收到回执，确认任务没有启动后再试，以免重复执行。

如果 Claude Code 提示当前登录无法继续任务，请在运行任务的电脑上切回创建任务时用的账号或 API 密钥，再重试。如果任务是换过电脑后才出现提示，也可以在桌面端点**换回**按钮，回到原来的电脑继续。要保留当前登录，请点**用当前账号在副本里继续**，确认后副本会用当前账号发送此前的对话，原任务不变；也可以新建任务。Cindy 不会把这条消息自动转发给其他账号。

## 批量修改任务配置

1. 在桌面端侧栏按住 Shift 点击一条任务。再点击其他任务调整选择，或点 **全选当前列表中的可见任务**。
2. 点 **批量修改配置**，勾选 **修改权限模式**、**修改 Agent 和模型**，或同时勾选两项。只勾选权限模式时，各任务保留原来的 Agent 和模型。
3. 点 **预览变更**，核对哪些任务将提高权限，再点 **应用变更**。开启完全访问需要再次确认。

逐条查看修改结果。运行中的任务会跳过，等运行结束后再选中修改。如果切换 Agent 显示 **待生效**，请在下一条消息发出、切换生效后单独修改权限。本次不会提前写入权限。如果模型已切换但权限未确认，先打开该任务核对当前权限再重试。

## 找回还没合入的改动

在桌面端，本机的独立副本任务如果没有关联 PR，又留有未提交的改动，或有提交还没合入目标主分支，任务列表会在时间旁显示 **未合入**。归档后仍会显示。把鼠标移到任务上，可以看到是哪一种情况。

Cindy 只比较本机已有的 Git 记录，不会联网。改动在 GitHub 等网站上合入后，先在项目里拉取一次最新代码，标记稍后会消失。压缩合并（squash）也能识别。判断不了时不显示标记。

标记默认开启。不想看到时，打开 **侧边栏显示设置**，在 **任务信息** 里取消勾选 **未合入**。关闭后，Cindy 也不再为任务列表检查这些改动。

## 在本地合并任务提交

在桌面端本地工作树任务的分支审查页，单独选择要合入的本地分支。比较基准不会自动成为合并目标。点 **预览合并**，核对两端提交和文件数后点 **确认快进**。未提交的改动仍留在任务里，不会推送远端或删除工作树。

如果目标工作区有改动或 Git 操作尚未结束，请先处理后重新预览。分支已经分叉时，需要手动合并或变基。

## 提交失败后交给 Agent 处理

在桌面端审查面板提交代码时，如果被提交前检查或 Git 钩子拒绝，失败提示会显示原因并提供 **交给 Agent 处理**。点击后，Cindy 会把整理并脱敏后的失败输出填入当前任务的输入框，保留已有草稿和附件，不会自动发送，方便你确认后再发送给 Agent 排查修复。

## 在多仓库文件夹里切换审查仓库

在桌面端本机任务中，如果所选项目文件夹本身不是 Git 或 SVN 仓库，但下面两层内包含多个独立的 Git 仓库，**审查**面板顶部会显示仓库选择框（只有 1 个仓库且当前任务没有在其他仓库工作时会直接查看，不显示选择框）。选择框列出相对路径、分支和可快速读取到的改动文件数，达到上限或探测超时时会说明未列全。

如果你尚未手动选择仓库，且当前任务正在某个工作树、更深层目录或其他仓库中工作，审查面板会继续跟随该仓库，并在选择框顶部显示**当前任务仓库**（含仓库名与分支），切换去查看其他子仓库后仍可随时切回。切换仓库后，差异、提交历史、分支对比、预览、打开文件以及暂存、放弃改动、提交和推送都会作用于当前选中的仓库，批注、展开状态与提交说明也会按仓库隔离。每个任务单独记住上次选择的仓库；列表因上限或超时未列全时会保留当前选择，只有在确认目录已删除或不再是仓库时才自动回到默认仓库。Git 写入操作进行中会暂时锁定切换。SSH 任务、其他电脑上的任务和共享任务访客保持单仓库视图，不显示仓库选择框。

## 恢复已归档任务的 worktree

打开已归档的任务，在回收提示中点 **恢复 worktree**。如果另一个任务仍在使用此 worktree，或无法核实是否有任务在用，恢复会暂停，归档时保存的草稿仍在快照中。如果 worktree 文件夹在保存快照后有了变化，Cindy 会保持原样、不覆盖其中内容，并在提示中说明。稍后可以从同一按钮重试。恢复成功后，打开原 worktree 即可继续编辑草稿。

## 用插件打开文件

在桌面端，右键点击消息中的本地文件链接，选择**用「插件名」打开**。如果多个插件支持同一扩展名，你可以每次单独选择。这个选择不会改变默认打开方式或左键点击行为。

菜单只列出已启用且获准打开该类型文件的插件。如果所选插件未能打开文件，可以重新右键选择其他方式。其他电脑上的文件和缓存的附件不显示插件选项。

## 在伙伴私聊中开启侧边追问

在桌面端的伙伴一对一主聊里，等第一轮回复完成后，点右栏的 **+** 并选择**新建侧边追问**，也可以选中回复中的一段文字后点**侧边追问**，或输入 `/side`。选中的文字会成为引用，`/side` 后的文字会成为问题草稿。侧边追问沿用已完成的对话上下文，主聊可以继续运行。

## 合并排队消息

在桌面端本地任务中，打开排队消息的菜单，选择**合并到上一条**。只有相邻消息可以一起发送时才会显示这个选项。对异步提问的补答会单独排队，连续合并也不会跨过补答。

## 按上箭头编辑排队消息

在桌面端任务中，当输入框为空、没有附件或引用、也没有在翻历史或编辑其他排队消息时，直接按 `↑` 可以编辑最新一条可编辑的排队消息，效果与打开该消息菜单选择**编辑**一致。如果没有可编辑的排队消息，按 `↑` 会继续照常翻看历史输入。编辑过程中按 `↑` 不会切换到其他排队消息，也不会覆盖正在修改的内容。

## 收起任务中的长段说明

在桌面端，助手写完一段较长的说明并继续调用工具或回复时，可以点这段文字上方的「收起」，再点「展开全文」原处查看。说明默认展开，最终答复始终可见。如果任务停止时这段文字是唯一的答复，它会恢复显示。

切换任务再回来时，Cindy 会记住收起状态。跳转到这条消息会展开原文。重启应用后，文字默认展开。

## 回到之前的一轮提问

在桌面端的任务或伙伴私聊中，当已加载至少四轮提问且左侧空间足够时，消息区左边会显示一列刻度。悬停可预览该轮内容，点击可跳到原消息。要对两类对话一起关闭刻度，请在设置中搜索「显示提问导航条」并关闭开关。

## 回到旧任务时看上次进展

在桌面端重新打开一个安静了至少五分钟的任务时，如果期间有实质进展，输入框上方会显示一小段「上次进展」，说明做到哪了、下一步是什么，或在等你确认什么。它由辅助模型自动生成，只显示在界面上，不会写入对话，也不会发送给 Agent。简单的一问一答不会生成。

点卡片右侧的 **×** 可以关闭，同一段回顾不会再次出现。不想看到这类回顾，请在设置中搜索「显示上次进展回顾」并关闭开关。目前只支持在这台电脑上运行的普通任务。

## 查看消息从哪里发出

在桌面或手机的任务里，点击消息的来源标签，可回到发出它的任务或群聊。如果消息保存了来源位置，Cindy 会滚动到原对话并高亮对应消息；没有保存位置的旧消息仍会打开来源任务或群聊。

群聊分工步骤完成时，空文件和大于 100 MiB 的文件不会作为附件上传。步骤结果会列出跳过的文件名和原因，其他合格文件仍会上传。

## 把任务移到其他项目

在任务菜单（侧栏任务右键或任务顶部的 **···**）中打开 **移动任务**，选一个项目，或选 **选择项目文件夹**、**新建项目…**、**移到对话**。任务留在同一台电脑，换到新位置继续。

如果桌面端侧栏里有本机文件夹分组，但移动列表里找不到它，打开分组菜单，选 **将此文件夹添加为项目**。选中该文件夹并确认创建后，就能在移动列表中选到它。即使组内任务都已单独置顶，也可以这样添加。

任务正在运行时，Cindy 会先问你怎么移：选 **这一轮结束后再移**，对应对话顶栏会显示待移动标签，点其中的 **×**（**取消移动**）可以撤回，这一轮结束后任务会自动移过去；选 **立即停止并移走**，会先停止这一轮，再移动任务。

## 在另一台电脑继续任务

在任务菜单中打开 **移动任务**，在 **在另一台电脑继续** 下选一台电脑，核对弹窗内容后点击 **移到 <电脑名>**。任务会带着对话和项目文件移到那台电脑，并在那里接着做。原电脑上的任务变为只读，顶部提示它现在在哪台电脑，点击 **在 <电脑名> 打开** 即可过去。

- 默认到达后自动继续。不需要时，在弹窗里取消勾选 **到达后自动继续**，Cindy 会记住这个选择。
- 如果 Pi 任务提示模型来源已断开，在新电脑上打开该任务，从模型选择器换到已连接的来源，再点 **重试**。队首保留着原来的续跑消息，无需重新输入。
- 任务正在运行时，可以选择等这一轮结束再移，或立即停止并移走。等待期间发了新消息，任务会留在原电脑。如果还有消息在排队，任务会等它们全部处理完再移。
- 另一个任务正在使用同一个文件夹时，Cindy 会等它结束再移，等待期间可以照常使用任务。
- 选择标有 **移动时自动唤醒** 的离线电脑，Cindy 会先唤醒它，等它上线后再移。唤醒需要同一局域网内有另一台在线的 Cindy 电脑。
- 如果这一轮结束或停止后，任务顶部提示移动中断，请按提示处理。打包时文件有变化或传输中断，Cindy 会先自动重试几次。仍然失败时，可以点 **重试**，也可以点 **留在这里** 取消移动。若提示控制权限已失效，任务仍在原电脑，重新授权后再发起移动。
- 模型、推理强度和权限模式沿用原任务，不要求那台电脑有同一模型。没有时，会先继续使用原电脑提供的模型（原电脑需要开启远程控制，并保持开机联网），再依次改用那台电脑上同一引擎、其他引擎的模型，并在对话里的分隔线上注明。都没有时，任务照样移过去，选好模型后再继续。
- 绑定在任务上的自动化和目标会跟着移过去，在新电脑上继续生效；原电脑上的这些自动化会删除，目标会停止。脚本自动化，以及配置了预运行命令、自定义 Webhook 或将结果发到指定 Cindy 群聊的自动化，会留在原电脑并暂停。伙伴的例行任务也留在原电脑，运行时会跳过已移走的任务。弹窗会分别列出跟着移走和留在原处的内容。
- 其他任务发给原任务的消息会自动转发到新电脑上的任务，并告诉发送方新地址。通过 IM 对话、官方机器人或飞书卡片发给原任务的消息，会收到任务已移到哪台电脑的回复。分享链接在移走后关闭。
- 项目是有远程仓库的 Git 仓库时，只传代码改动：还没推送的提交、暂存和未暂存的修改、新文件，以及 `.worktreeinclude` 里列出的被忽略文件（例如 `.env`）。那台电脑上已有同一个仓库，任务会在里面新建一个 worktree；没有就先克隆一份。依赖、构建产物等其他被 Git 忽略的文件不带，任务到了那边会按需重新安装。那台电脑拿不到这个仓库（例如没有访问权限）时，会自动改为带上整个项目文件夹。
- 项目文件夹以外的内容、正在运行的进程和服务，以及原电脑上的登录状态和设置都不会带走。
- 两台电脑都需要开启远程控制，并更新到支持此功能的 Cindy 版本。来自飞书对话的任务暂不能移动。
- 如果目标电脑拒绝接收，先在那台电脑上检查远程控制权限。提示空间不足时，在目标电脑上腾出空间。提示版本不支持时，更新两台电脑上的 Cindy。处理后再重试。
- 如果自建中转设置阻止了附件传输，请检查中转配置，确认使用的连接支持附件后再试。Cindy 不会自动改走其他线路。
- 如果暂时无法确认是否送达，原任务会先锁定。打开原任务时，Cindy 会自动核对接收记录，确认后继续。也可以点 **重试** 立即核对。
- 取消移动后，可以继续在原电脑使用任务。在手机上打开已移走的任务，输入框会提示它已在另一台电脑继续。

## 用键盘听写消息

在新任务或已有任务中，点一下消息输入框。macOS 默认使用 **Option+空格**，Windows、Linux X11 和接有外接键盘的手机或平板使用 **Ctrl+Shift+空格**。按住快捷键说话，满 450 毫秒后，松开组合中的任意一个键就会结束录音。想免提录音时，轻点一次开始，再轻点一次结束。转写会填入输入框，你可以先修改，再发送。

桌面端可以在**设置 → 语音输入**中更换快捷键。使用 Wayland 时，请先在那里设置快捷键，再将光标放入 Cindy 输入框中使用。

## 群聊消息一直灰显怎么办

桌面端群聊中，如果灰色消息下方提示「尚未确认送达」，请保留这条消息，先别重复发送。你可以在手机上查看同一个群或话题，核对消息是否已经出现。暂时看不到消息也不能确定发送失败。如果看到「前面的消息未能发出」，先查看前一条失败消息的提示。

如果前一条消息显示「没发出去」，可点 **重试**，或在决定放弃发送时点 **删除**。如果是提交前的本地写入失败，写入恢复后，Cindy 会自动继续按顺序发送。

## 从一条消息开始话题

在桌面端的伙伴私聊中，把鼠标移到自己或伙伴的消息上，点击 **创建话题**。已有回复时，点击 **查看话题** 回到原来的讨论。要并行讨论另一件事，在另一条消息上创建话题。

想换个好认的名字，在话题列表里右键点话题，选择 **重命名**；在手机上长按话题，选择 **重命名话题**。电脑和手机会显示同一个名字，消息和排序不变。

点击正文里的话题回复链接，会打开对应的话题并定位到那条回复。在话题面板里发送消息，可以接着原来的讨论聊。在私聊话题面板里点击另一条私聊或群聊回复链接时，目标回复会在新窗口打开，原来的聊天保持不变。

如果伙伴把工作交给了另一个任务，点击 **交给任务** 后面的任务标题，或展开回信后点击 **打开任务**。任务会在新窗口打开，原来的话题仍留在侧栏。也可以按 Tab 选中标题，再按 Enter 打开。

## 在主对话里处理等你决定的事

在桌面端的伙伴主对话中，如果伙伴的话题或任务在等你回答或授权，输入框上方会显示「N 件等你定」；有任务出错时，同一处显示「N 件出错了」。点开后可以直接选择答案、补一句条件，或选择**允许这一次**、**不允许**。需要看图或内容较长时，点 **看图再选** 或 **看原话题** 去原处处理。

如果任务所在电脑离线，仍可打开原话题查看已加载的内容。先让那台电脑重新连接 Cindy，再核对结果。如果显示「还没确认是否送到」，请等 Cindy 核对，或到原话题查看最新状态。确认原请求仍在等待后，才需要重新选择。

## 更换伙伴的主力电脑

在桌面端的伙伴设置中，查看或更换**主力电脑**。如果主力电脑离线，可以在伙伴对话里查看已同步的记录，点击**在这台电脑继续**，让伙伴改在本机运行。

更换主力电脑后，伙伴的对话记录会跟着走。侧栏里的任务留在各自的电脑上，工作目录、连接和本机文件也留在原处。如果侧栏提示暂时读不到原电脑上的任务，仍可查看已加载的内容。要刷新这些任务，请重新连接原电脑。只想看这台电脑上的任务，可以在**任务范围**中只选**本机**。

## 切换伙伴列表的显示样式

在桌面侧栏的「伙伴」标题旁点击**切换显示样式**，选择**紧凑列表**。每行仍显示名称、时间、最近一条消息和状态。收起时如果显示头像，点击 **+N** 会展开到上次选用的列表样式。默认使用**列表**，每个账号在这台电脑上分别记住自己的选择。

## 置顶伙伴

在桌面左侧的伙伴列表，右键点击伙伴并选择 **置顶**。本机和另一台电脑上的伙伴都可以置顶，其他同账号设备会在连上伙伴所在的电脑后显示相同的状态。在任意已连接的设备取消置顶，其他设备也会更新。

## 查看伙伴记忆整理的改动并撤销

打开 **设置 → 个性化 → 记忆**，在 **记忆与技能整理** 下方展开 **最近运行记录**。如果某次整理改过伙伴的 `.cindy/memory/` 或 `.agents/skills/` 里的文本文件，可以点 **查看改动（N 个文件）** 按伙伴展开逐个文件的整理前后差异；也可以点 **撤销**，在确认框里点 **撤销整理**，把修改过的文件恢复原文、删掉的文件放回、新增的文件移走。

系统只保留最近 **5 次**有文件改动的详细记录，更早的运行仍留在列表里，但不再保留差异和撤销入口。以下情况不能撤销或会在撤销时跳过：

- 撤销按伙伴整体执行：动手前会核对该伙伴本次改动的全部文件，只要有任意文件在整理后被修改、删除或重新创建，或路径遇到符号链接，就会整体跳过该伙伴（不触碰其任何文件，避免跨文件挪动的内容丢失），并列出导致跳过的文件；同一次整理里的其他伙伴不受影响。检查通过后按“恢复被删 → 退回被改 → 删除新增”顺序执行，中途写入失败或切换账号中止时会把该伙伴已完成的改动退回原样（不计为已撤销，也不覆盖期间被其他来源刚改过的文件）。
- 整理开始前已有该伙伴相关任务在运行，或整理期间该伙伴有其他活动（或无法核对运行状态与期间活动）时，改动仍可查看，但不提供撤销。
- 只要该伙伴包含超过 128 KiB 的文件、超出单次 1 MiB 改动记录上限、二进制/非 UTF-8/隐藏文件/符号链接相关改动，或文件过多导致快照截断，该伙伴的已记录改动仍可查看（隐藏文件只记录元信息不存内容，未变化时不影响撤销；截断时省略无法确认的新增或删除），但整体不提供撤销。
- 整理开始前无法读取原内容时，整理照常执行，该次记录会显示「没有可查看的改动记录」。
- 每次整理只能撤销一次；正在整理记忆或正在撤销另一次整理时不能并发执行。
- 伙伴已删除、项目目录已移动或路径遇到符号链接时，撤销会停下或跳过对应文件，不会写到其他位置。
- 连接到尚不支持变动记录的旧版 Host 时，界面不显示查看改动和撤销按钮。

## 批量移除本机空项目

在侧栏打开任一本机项目的设置，点击「批量移除本机空项目」。列表会标明「无任务」或「仅有归档任务」。筛选隐藏的活动任务仍算在内。

勾选项目，点击「核对所选项目」，按目录核对后点击「移除项目」。这会清除所选项目的别名、图标、置顶和最近目录记录，保留任务和磁盘文件。若有项目未完成，请检查列出的项目是否新增了活动任务，核对设置后再试。

## 调整伙伴主聊轮换

打开「设置」→「通用」→「协同」→「伙伴主聊轮换」。要按当前上下文占用轮换，填入 Token 数并保存。留空关闭此条件。缺少当前底层会话的读数时，仍按消息数、字节数和年龄检查。轮换保留主聊、历史、定时任务和绑定。

点「重置主聊轮换」可单独恢复默认值。默认每 60 分钟检查，空闲 30 分钟后，达到 800 条消息、8 MiB，或满 30 天且至少 40 条消息即可轮换。达到 2000 条或 16 MiB 无需等空闲。

## 导出任务

在桌面端打开本机任务的菜单并选择**导出任务…**。默认保持**任务包**可生成用于另一台 Cindy 导入的 `.cshare` 文件；切换到**Markdown 文本**可将你和 AI 的对话文字保存为 `.md` 文件，不含工具记录、思考过程和图片文件。
