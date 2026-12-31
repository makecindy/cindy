---
title: "Start tasks from a chat app"
description: "Connect a channel in IM bot settings and test a first message."
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/components/settings/ImBotSection.tsx"
  - "apps/desktop/src/renderer/components/settings/WechatBotSection.tsx"
  - "apps/desktop/src/renderer/components/settings/HookConnectionsSection.tsx"
  - "apps/desktop/src/renderer/components/settings/FeishuBotSection.tsx"
  - "apps/desktop/src/renderer/components/settings/FeishuReplySettings.tsx"
  - "apps/desktop/src/renderer/components/settings/FeishuCardSetupLinks.tsx"
  - "apps/desktop/src/renderer/components/settings/TelegramBotSection.tsx"
  - "apps/desktop/src/renderer/components/settings/DiscordBotSection.tsx"
  - "apps/desktop/src/renderer/components/settings/ImChatSettingsSection.tsx"
  - "apps/desktop/src/main/im/shared/turnRunner.ts"
  - "apps/desktop/src/main/im/wechat/taskStore.ts"
  - "apps/desktop/src/main/localDb/worker/opHandlers/wechatTx.ts"
  - "apps/desktop/src/main/hook-control/outbound.ts"
  - "apps/desktop/src/main/mcp-integrations/imOutboundAdapters.ts"
  - "packages/lizi-im/src/telegram/index.ts"
verified: 2026-12-17
verifiedRevision: 50b6f4c3becea4a4747593f637c2879fe0544ad2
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

## Keep direct messages in separate threads

In the reply settings for your Feishu or Lark connection, turn on **Direct message threads**. Send a new message in the main chat to start a separate conversation. Reply inside a thread to continue it. This setting is off by default and does not affect groups.

## Enable cards for a custom Feishu or Lark bot

Open **Manage permissions** and expand the **Permission setup guide** on the connection card in Settings or the companion’s Channels page. Copy the recommended JSON, paste it under Batch import/export scopes → Import, and apply for the scopes you need. Request group message history separately if you use it. For card buttons, open **Configure card callbacks**, select a persistent connection, and add `card.action.trigger`. Follow the console instructions under **Manage versions** to publish a new version.

## How can members of one Feishu group use full access without repeated approvals?

Connect your personal Feishu bot and expand the group under **Settings → IM bots → Feishu / Lark → Your own bot**. Allow members to ask questions and set the group to **Full access**. Under **Member permissions**, select **Same as this group’s permissions (same as me)**. Check the group name and the risks, then choose **Allow**. This also covers all topics in the group.

**Only enable this in a group you fully trust.** In full-access sessions in this group and its topics, all current and future members who can ask questions can run local commands, read, change or delete files, use authorized plugins and send data. Commands can use the host process's OS permissions. The working directory provides no sandbox. Owner-only management commands and independent permissions for other devices, accounts and services still apply. The Feishu file tool still limits members to files inside the current working directory.

- The setting persists across sessions and restarts. Existing sessions keep any lower permissions. Plan mode still requires review. The consecutive question limit still applies. Choosing unlimited allows unattended use and consumes your model quota.
- You can be offline. The host running Cindy, the bot, the model and any tools in use must remain available.
- Switch back to **Auto-review at most** to revoke access. Disabling member questions or lowering the group from Full access also clears the grant. If Cindy cannot verify a previous grant after an upgrade or a change of binding, select the option again. Cindy tries to stop active operations but cannot undo sent data, completed commands or independent processes.

## How do I include a quoted video in a Feishu group thread?

Go to **Settings → IM bots → Feishu / Lark → Your own bot** and choose **Start new sessions**. Under **Groups and DMs**, expand the group and enable **Receive videos quoted in threads**. The default is off, so the usual recent-message window still applies.

Reply directly to a video in the same thread and @mention the bot. Cindy prioritizes that video, including videos shared as files, within the existing file count and 30 MiB per-file limits. Existing permissions to ask questions and read resources still apply. A video alone does not start a session. Ordinary group replies outside threads are unchanged. The video is an attachment. Whether it can be analyzed depends on your model and tools.

## How do I send several attachments in Feishu, Slack, or Discord?

Try “Send the video, cover, soundtrack, and project file here in that order.” When the official bot supports chunked uploads, Cindy sends each file once, in the order it first appears in the final reply. The upload limit per file is 30 MiB for Feishu or Lark, 1 GB for Slack, and 20 MiB for Discord. Your organization may have additional restrictions. For oversized videos, Cindy tries to make a compressed copy locally and keeps the original.

When the upload reaches 100%, the relay has received the file. If delivery is uncertain, check the conversation first, then ask Cindy to resend only the missing files. Older connections still have per-file and batch limits.

## How can I get a video in Telegram?

Ask Cindy to “send these ten MP4s here in order.” With chunked uploads, the official bot accepts videos and files up to 50 MiB each. For larger videos, Cindy tries to make a compressed copy locally and leaves the original intact. If delivery is incomplete, ask Cindy to resend just the files listed. If delivery is unconfirmed, check the chat first to avoid duplicates. Older connections still allow up to 20 MiB per video and eight attachments totaling 30 MiB per reply.

The personal bot sends MP4s as videos by default. To get the original file, ask Cindy to “send the MP4 as a document.”

## What if an engine cannot confirm permissions in a Telegram group?

Group messages can include posts and attachments from other members. In Feishu / Lark groups, attachments on the current message and on the message you reply to go straight to Cindy. Earlier attachments are only listed by name and source message, and Cindy reads them when needed. To have Cindy look at an image or listen to audio directly, reply to that message with your question.

When per-message approval is required, Cindy checks the engine before sending. If automatic switching is enabled in Smart Routing, Cindy tries another available engine in the group with the same message and permission requirements.

If the error persists, open the task in the Cindy desktop app, click **Choose another model** on the latest error card, and select a different engine such as Codex. Resend the message in the original group. Switching models within the same engine may not help.

## Where can I find a Feishu topic startup error?

Open the task for that topic in the Cindy desktop app and check its message history. If the task is already open, the error appears there as soon as it is saved. When Cindy has a reason it can share, such as a subscription usage limit, the topic reply and the task history both show it.

## How do I turn off progress reminders in personal WeChat?

Turn off **Long-running request reminders** in your personal WeChat settings to stop periodic “still working on it” messages. You’ll still see the typing indicator and receive replies, questions, approval requests, and completion or failure notices. Reminders are on by default.

## What if a queued WeChat message expires?

WeChat messages for the same task wait while the previous message is being processed. If a message has not started processing within 30 minutes of receipt, Cindy sends you a WeChat notice and records the expiry in the original desktop task. Resend the message with its attachments. Cindy releases attachments staged for the expired message.
