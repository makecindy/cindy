---
id: integrations
title: What Cindy integrates with
summary: Supported external services — chat apps (Slack, Telegram, X, Feishu / Lark, WeChat, WeCom, DingTalk, Discord), Google (Gmail / Drive / Calendar / Sheets plugins), Jira / Confluence (XD Atlassian, some organizations), GitHub, GitLab, custom MCP servers — and what's not supported.
---
At a glance, Cindy integrates with the services below.

**Chat apps (Settings > IM bots):**

The IM bots page lists one chat app per row: the ones you've connected first, then the rest. Click an app to open its own page; **Back** returns to the list.

- **WeChat** — scan to connect and use Cindy from a private chat.
- **Feishu / Lark** — the Cindy official bot, or your own bot (App ID + App Secret). See the Feishu bot topic.
- **WeCom** — your own intelligent bot (Bot ID + Secret). Also hosts **WeCom group notifications** (a group-bot webhook for automation completion alerts).
- **DingTalk** — your own bot (Client ID + Client Secret, Stream mode), for DMs and group chats.
- **Telegram** — the Cindy official bot (**Link Telegram**, no token needed), or your own BotFather token + your Telegram user ID.
- **Slack** — the Cindy official bot for receiving Slack chats and dispatching sessions to one device per workspace. For multi-device Slack reading, searching, and posting without taking over the Bot, install the standalone **Slack** plugin under **Plugins** (see the Connections topic).
- **Discord** — the Cindy official bot, or your own bot token + your Discord user ID.
- **X** — link your X (Twitter) account and send sessions by mentioning the Cindy bot on X (shown when the server offers it).
- The Cindy official bots need a Cindy account and aren't available in local mode. Each official bot is bound to you and this computer, so only your own messages reach it.
- Open a bot and choose **Start new sessions** under **When messages arrive** for Cindy to reply. **Project** chooses where new sessions go (they then follow that project in **Projects and models**), and **Model** picks the Agent and model when no project is chosen. If you hand the bot to a buddy, the buddy's own model, permissions and memory apply.
- For your own bot on Feishu / Lark, WeCom, DingTalk, Telegram or Discord, open a group (a channel on Discord) and turn on **Members can ask too** to let other members ask questions. The list is under **Groups and DMs** with **Start new sessions**, or under **Group** when a buddy replies. You don't need to switch back to **Start new sessions**.
- With **Start new sessions**, a group can also have its own project, model and permissions. When a buddy replies, you can only set the group's approval mode (**Follow buddy** or stricter) and member access.
- Members who @mention the bot get answers at Auto review at most. By default, after 10 questions in a row while you're away, member questions pause until you @mention the bot there or click **Resume**. Change the limit under **Questions in a row while you’re away**. Commands only work for you.
- On **Feishu / Lark**, **WeCom** and **Discord**, member access is saved separately for **Start new sessions** and for each buddy. After you change who replies, open each group again and check **Members can ask too**.
- **WeCom** lists only groups where the bot has been used. If a group is missing, the bound user must @mention the bot there once, then reopen the WeCom page and turn on **Members can ask too** for that group.
- If this app is connected to a separate Cindy Host that runs the bot, the Host manages the bot and its group settings.
- The steps above are for **Your own bot**. For a buddy's separate bot, use the computer the bot is connected on: open the buddy's **Messaging platforms** page, select the connection, open the group and use the same **Members can ask too** switch. On Feishu / Lark, WeCom, DingTalk and iMessage, new groups start off. On Telegram and Discord, a group follows the access you already gave it on that platform until you change the switch. If buddies share an iMessage connection, turning the switch off for a group turns it off for all of them; turning it on applies only to the buddy that currently replies there. If iMessage is offline, check the switch again after it reconnects. See the Feishu bot topic for group list permissions.
- **Projects and models** at the bottom of the list sets the model and permissions for each project, shared by official bots, personal bots and plugins.
- Buddies can also bring their own separate bots from their **Messaging platforms** page. A bot can be connected in only one place.

**Accounts and tools (Plugins):**

- **Google** — four separate built-in plugins: **Gmail**, **Google Drive**, **Google Calendar**, and **Google Sheets**, each authorized separately. Some organization accounts get a single combined **Filo Google** plugin instead.
- **Slack** — the standalone **Slack** plugin for searching, reading, downloading attachments, uploading files, and posting across multiple devices independently of the Slack IM bot.
- **GitHub / GitLab** — the built-in **GitHub** and **GitLab** plugins.
- **Jira / Confluence** — the **XD Atlassian** enterprise plugin, only for organizations that provide it.
- Other built-in plugins include **Art**, **Web Search**, **Mermaid**, and **Notion** (see the Plugins topic).
- Connect accounts on each plugin's detail page. That connection is what gives the plugin's tools access to your account (see the Connections topic).

**Models:**

- The agents can use pay-per-token models through **Cindy AI** (the official service) or through your own providers and API keys, all under **Settings > Providers** (see the Providers topic).

**Custom MCP servers:**

- Add any remote MCP server (http / sse) under **Settings > Tools > External tools > Add MCP server**. Use this for services without a built-in integration.

**Not supported:**

- There is no built-in Microsoft Teams integration. For chat, use one of the IM bots above.
- There's no first-party Linear integration. Add a Linear MCP server yourself under **Settings > Tools > External tools** if you need it.

**Notes:**

- The agents mostly reach these services through their tools (plugins / MCPs), not through the desktop app directly.
