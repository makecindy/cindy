---
title: "用模型组自动选择来源"
description: "为多个已经连接的来源配置智能路由。"
sidebar:
  order: 2
sources:
  - "apps/desktop/src/renderer/components/settings/ModelGroupsSection.tsx"
  - "apps/desktop/src/renderer/components/new-chat/UnifiedModelPanel.tsx"
verified: 2026-12-02
verifiedRevision: 7a8d18b075a118e4c82581007b34f2eb9711ef92
---

先在 **设置 → 模型供应商** 里分别连接来源，确认每个来源至少有一个可用模型。

1. 从设置进入 **智能路由**，新建模型组，取一个容易在任务中认出的名字。
2. 添加候选模型或来源，查看每个成员对应的账号、设备和模型。按界面提供的模式设置选择顺序。
3. 在新任务的模型选择器中选中该组，发一条短消息。要固定使用某个模型时，可以在任务里直接选择它。

如果组内所有成员都不可用，检查来源的连接状态、额度和所在电脑是否在线，再重试。
