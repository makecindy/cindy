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
  - "apps/desktop/src/main/model-groups/switchOffer.ts"
  - "apps/desktop/src/main/maker-ipc/interruptedTurnAutoResumeHooks.ts"
  - "apps/desktop/src/renderer/components/chat/ModelGroupRecoveryDetails.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/NewMakerDraftRoute.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/CCAgentSessionView.tsx"
  - "apps/desktop/src/main/quota-overview/widgetSnapshot.ts"
  - "apps/mobile/app/usage.tsx"
  - "apps/mobile/src/widgets/UsageDashboard.tsx"
  - "apps/mobile/src/widgets/usageWidgetSync.ts"
  - "apps/mobile/plugins/usage-widgets/ComputerIntent.swift"
  - "apps/mobile/plugins/usage-widgets/UsageWidgetModel.swift"
verified: 2026-12-27
verifiedRevision: d57a73647cb77462d939ec3b386d0a8ef1b4ae53
---

先在 **设置 → 模型供应商** 里分别连接来源，确认每个来源至少有一个可用模型。

1. 从设置进入 **智能路由**，新建模型组，取一个容易在任务中认出的名字。
2. 添加候选模型或来源，查看每个成员对应的账号、设备和模型。按界面提供的模式设置选择顺序。
3. 在新任务的模型选择器中选中该组，发一条短消息。要固定使用某个模型时，可以在任务里直接选择它。

如果提示智能路由已在别处更改，本次修改还没有保存。请核对窗口中刷新的设置，再次提交输入框里的内容。开关和选项需要重新选择。

在电脑上，如果提示未能确认智能路由设置，先打开任务检查当前模型和所选的组。若消息已出现在对话中，无需重发。解除路由失败时，选择器会保留原来的组，确认电脑在线后可以再试。

如果 Cindy 无法确认上下文用量，导致待切换的模型无法应用，请在消息队列下方选择 **保留当前模型**。待发消息和草稿会保留。准备发送队列中的消息时，选择 **重试**。

如果桌面端重启后，本机任务的消息队列暂停，且切换引擎的选择尚未生效，也可以在队列下方选择 **保留当前模型**。待发消息仍会暂停。准备发送时，选择 **继续发送**。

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

如果插件模型在执行中额度耗尽，同一连接上的其他模型仍可接手。如果整个连接不可用，自动切换会跳过该连接上的模型。

在电脑上，如果组内没有模型能接手，错误横幅和聊天记录中的错误卡片会按组内顺序列出每个模型失败或被跳过的原因。如果是自动恢复次数达到上限，提示会说明这一点。检查连接和额度后，可以手动重试或换个模型。

如果某个来源在任务电脑上只有一个订阅账号，额度用完后仍有 credits，但你没有允许使用，手机新任务就不会回退到这个账号。请换用其他可用来源，或等额度恢复后重试。

自动切换到插件来源后，如果后续一轮达到账号用量上限，额度提示以失败那一轮的来源为准。来源无法确认时，提示不点名，并保留已知的恢复时间。

在聊天软件里发来的任务，如果运行它的电脑断线，重连后原来的运行已经不在，开启自动切换的模型组会换到其他来源，先核对进度再继续。共享授权失效、任务已暂停或你又发了新消息时，Cindy 会停下来等你处理。

## 在 Windows 上固定额度卡片

把鼠标移到系统托盘的 Cindy 图标上，点击卡片底部的 **固定卡片**。拖动顶栏可移动卡片，切换到其他应用后仍能看到额度和任务更新。点击 **取消固定** 可恢复自动收起，卡片有焦点时也可按 Esc 关闭。

## 在手机上查看模型组余量

打开手机侧栏，点 **用量概览**。Cindy 会自动选你最近 7 天最常用的电脑；它连不上时先用另一台的数据，恢复后自动切回。看到 **智能路由** 页签时，点它查看各组余量。点带箭头的组名可以继续查看模型和账号，**×6** 表示合并了 6 个账号。

在电脑上连接官方 DeepSeek API 并允许远程使用该供应商后，查询成功时，用量概览会按币种显示总余额。切到**全部电脑**可看到每笔余额对应的电脑名。

如果有多台电脑，点页面上方的电脑名，可以切换到另一台、查看 **全部电脑** 或切回 **自动**。临时切换不会更改小组件的自动选择。Token 图表上的 **全部设备** 只表示所选电脑的用量统计范围。

小组件通常跟随电脑菜单栏或托盘中选中的余量页签，同一供应商的多个账号合成一根液柱。编辑手机小组件时，**排在前面的账号** 和 **隐藏的账号** 也按这些合并后的条目来选，条目下方会列出包含的账号；电脑桌面小组件仍按账号来选。在 iPhone 主屏上点合并的液柱可以展开查看每个账号，点左上角返回。手机的用量卡片可以在**汇总**和**全部订阅**之间切换，逐项查看每份订阅；iPhone 和 Android 的订阅余量小组件在设置里也有**全部订阅**开关，关闭后回到合并汇总。
