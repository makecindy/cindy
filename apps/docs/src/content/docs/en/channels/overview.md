---
title: "Start tasks from a chat app"
description: "Connect a channel in IM bot settings and test a first message."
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

Open the desktop IM bot settings and select your platform. Available connection methods depend on the account, edition and service configuration.

| Platform | Get connected |
| --- | --- |
| Slack | Open the workspace connection and confirm the workspace and account in the browser. |
| WeChat | Use the QR flow shown on the WeChat card and confirm on the phone. |
| Feishu / Lark | Select the service and use the QR setup when offered, or enter your own app's App ID and App Secret. |
| DingTalk / WeCom | For a personal bot, follow the platform setup guide and enter the credentials in the settings form. |
| Telegram / Discord | Create a bot, enter its Bot Token in the form and specify the user allowed to start tasks when prompted. |

Save the connection, then send the bot a direct message such as “Reply: connected.” Once it replies, invite it into the intended group and use the group's configured activation method.
