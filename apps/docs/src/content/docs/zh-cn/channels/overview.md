---
title: "从聊天软件给 Cindy 发任务"
description: "在 IM 机器人设置中连接聊天渠道，验证第一条消息。"
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/components/settings/ImBotSection.tsx"
  - "apps/desktop/src/renderer/components/settings/HookConnectionsSection.tsx"
  - "apps/desktop/src/renderer/components/settings/FeishuBotSection.tsx"
  - "apps/desktop/src/renderer/components/settings/TelegramBotSection.tsx"
  - "apps/desktop/src/renderer/components/settings/DiscordBotSection.tsx"
verified: 2026-12-02
verifiedRevision: 7a8d18b075a118e4c82581007b34f2eb9711ef92
---

在桌面打开 **设置 → IM 机器人**，选择自己的聊天平台。可选方式随账号、版本和服务配置而变化。

| 平台 | 如何开始 |
| --- | --- |
| Slack | 在 Slack 项中打开工作区连接入口，在浏览器确认工作区和授权账号。 |
| 微信 | 打开微信连接项，按页面提示扫码并在手机上确认。 |
| 飞书 / Lark | 选择对应服务，可按页面提供的扫码方式连接，或填写自建应用的 App ID 和 App Secret。 |
| 钉钉 / 企业微信 | 使用自己的机器人时，按设置页指引在平台创建机器人，把相应凭据填入设置表单。 |
| Telegram / Discord | 创建机器人，把平台签发的 Bot Token 填入设置表单，按要求指定可以发起任务的用户。 |

保存后在目标平台私聊机器人，发送「回复：已连接」。收到回复再测试群聊。在群里使用时，将机器人加入目标群并按设置中的唤起方式发送消息。
