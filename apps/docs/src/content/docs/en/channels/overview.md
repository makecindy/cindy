---
title: "Start tasks from a chat app"
description: "Connect a channel in IM bot settings and test a first message."
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/components/settings/ImBotSection.tsx"
  - "apps/desktop/src/renderer/components/settings/HookConnectionsSection.tsx"
  - "apps/desktop/src/renderer/components/settings/FeishuBotSection.tsx"
  - "apps/desktop/src/renderer/components/settings/FeishuCardSetupLinks.tsx"
  - "apps/desktop/src/renderer/components/settings/TelegramBotSection.tsx"
  - "apps/desktop/src/renderer/components/settings/DiscordBotSection.tsx"
  - "apps/desktop/src/main/im/shared/turnRunner.ts"
  - "apps/desktop/src/main/im/wechat/taskStore.ts"
  - "apps/desktop/src/main/localDb/worker/opHandlers/wechatTx.ts"
verified: 2026-12-12
verifiedRevision: 8c782f90e6bb6a6e94931fae46e0f995022fcec7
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

## Enable cards for a custom Feishu or Lark bot

Open **Manage permissions** and expand the **Permission setup guide** on the connection card in Settings or the companion’s Channels page. Copy the recommended JSON, paste it under Batch import/export scopes → Import, and apply for the scopes you need. Request group message history separately if you use it. For card buttons, open **Configure card callbacks**, select a persistent connection, and add `card.action.trigger`. Follow the console instructions under **Manage versions** to publish a new version.

## What if an engine cannot confirm permissions in a Telegram group?

Group messages can include posts and attachments from other members. When per-message approval is required, Cindy checks the engine before sending. If automatic switching is enabled in Smart Routing, Cindy tries another available engine in the group with the same message and permission requirements.

If the error persists, open the task in the Cindy desktop app, click **Choose another model** on the latest error card, and select a different engine such as Codex. Resend the message in the original group. Switching models within the same engine may not help.

## Where can I find a Feishu topic startup error?

Open the task for that topic in the Cindy desktop app and check its message history. If the task is already open, the error appears there as soon as it is saved. When Cindy has a reason it can share, such as a subscription usage limit, the topic reply and the task history both show it.

## What if a queued WeChat message expires?

WeChat messages for the same task wait while the previous message is being processed. If a message has not started processing within 30 minutes of receipt, Cindy sends you a WeChat notice and records the expiry in the original desktop task. Resend the message with its attachments. Cindy releases attachments staged for the expired message.
