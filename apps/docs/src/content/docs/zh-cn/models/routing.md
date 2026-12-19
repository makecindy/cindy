---
title: "用模型组自动选择来源"
description: "为多个已经连接的来源配置智能路由。"
sidebar:
  order: 2
sources:
  - "apps/desktop/src/renderer/components/settings/ModelGroupsSection.tsx"
  - "apps/desktop/src/renderer/components/settings/ModelGroupRouteExceptions.tsx"
  - "apps/desktop/src/shared/modelGroupRouteFor.ts"
  - "apps/desktop/src/shared/modelGroups.ts"
  - "apps/desktop/src/main/model-groups/turnRouting.ts"
  - "apps/desktop/src/renderer/components/new-chat/UnifiedModelPanel.tsx"
  - "apps/desktop/src/renderer/components/chat/ErrorBanner.tsx"
  - "apps/desktop/src/renderer/components/chat/ErrorMessageCard.tsx"
  - "apps/desktop/src/renderer/components/chat/InterruptedTurnBanner.tsx"
  - "apps/desktop/src/renderer/lib/makerChatStore.ts"
  - "apps/desktop/src/main/messagePersistBroadcaster.ts"
  - "packages/maker-core/src/agents/acp/session.ts"
  - "apps/desktop/src/main/model-groups/pick.ts"
  - "apps/desktop/src/main/model-groups/recoveryPick.ts"
  - "apps/desktop/src/renderer/features/cc-agent/NewMakerDraftRoute.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/CCAgentSessionView.tsx"
  - "apps/desktop/src/main/quota-overview/widgetSnapshot.ts"
  - "apps/mobile/app/usage.tsx"
  - "apps/mobile/src/widgets/UsageDashboard.tsx"
  - "apps/mobile/src/widgets/usageWidgetSync.ts"
verified: 2026-12-18
verifiedRevision: 6a2a51f2eceb5716561431759e8922a69b1bc391
---

先在 **设置 → 模型供应商** 里分别连接来源，确认每个来源至少有一个可用模型。

1. 从设置进入 **智能路由**，新建模型组，取一个容易在任务中认出的名字。
2. 添加候选模型或来源，查看每个成员对应的账号、设备和模型。按界面提供的模式设置选择顺序。
3. 在新任务的模型选择器中选中该组，发一条短消息。要固定使用某个模型时，可以在任务里直接选择它。

在电脑上，如果提示未能确认智能路由设置，先打开任务检查当前模型和所选的组。若消息已出现在对话中，无需重发。解除路由失败时，选择器会保留原来的组，确认电脑在线后可以再试。

如果组内所有成员都不可用，检查来源的连接状态、额度和所在电脑是否在线，再重试。

## 按时段选择模型

如果供应商采用分时定价，比如每天 23:00 到次日 08:00 用模型 B 更便宜，可以这样设置。

1. 打开 **设置 → 模型供应商 → 智能路由**，用 **新建路由** 分别建好两个智能模型路由。「常用」只放模型 A，「低价」只放模型 B。
2. 打开「常用」，在 **例外 → 添加例外** 中选 **某个时段**。把开始和结束时间设为 23:00 和 08:00，**改走** 选「低价」，点 **添加**。
3. 新建任务时选「常用」。从 23:00 起会选模型 B，到 08:00 恢复选模型 A。

时间按执行路由的电脑当地时间计算。星期留空表示每天。只选周五时，周六凌晨也在周五晚上的低价时段内。

进行中的任务可能为了复用缓存继续用原模型。若关掉了 **出问题时自动换来源**，低价时段结束后也可能继续用模型 B。要按当前时段重新选模型，请新建任务并选择「常用」。

## 只在主力不可用时用备用

把选法设为 **自动**，给每个来源设置 **主力**、**备用** 或 **兜底**。新加入的来源默认是主力。只要还有主力能处理这次请求，即使额度快用完也会继续用主力。所有主力都不可用才用备用，前两档都不可用才用兜底。

同档有多个来源时，系统会综合剩余额度、并发任务和近期表现。带图片的消息会优先选择能看图的可用来源。自动换来源时也会考虑已有对话的长度。

例如，你想先用订阅，最后才考虑按量付费的来源，可以把订阅设为 **主力**，把按量付费的来源设为 **兜底**。

自动切换到插件来源后，如果后续一轮达到账号用量上限，额度提示以失败那一轮的来源为准。来源无法确认时，提示不点名，并保留已知的恢复时间。

## 在手机上查看模型组余量

打开手机侧栏，点 **用量概览**。Cindy 会自动选一台电脑。看到 **智能路由** 页签时，点它查看各组余量。点带箭头的组名可以继续查看模型和账号，**×6** 表示合并了 6 个账号。

如果有多台电脑，点页面上方的电脑名，可以切换到另一台、查看 **全部电脑** 或切回 **自动**。临时切换不会更改小组件的自动选择。Token 图表上的 **全部设备** 只表示所选电脑的用量统计范围。

小组件通常跟随电脑菜单栏或托盘中选中的余量页签。如果你在小组件里置顶或隐藏了账号，它会按账号显示。
