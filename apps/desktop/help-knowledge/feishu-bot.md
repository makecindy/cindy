---
id: feishu-bot
title: Setting up the Feishu / Lark bot
summary: Connect your own Feishu or Lark bot, choose Cindy or a buddy, get session DMs, and let other group members ask questions, including when a buddy replies.
tab: im-bot
---
Cindy can take requests and send you DMs through a Feishu or Lark bot that you authorize. (This is unrelated to signing into Cindy — Feishu is not a sign-in method.)

**Setting up the bot:**

- Open **Settings > IM bots** and click **Feishu / Lark**. Each chat app has its own page; **Back** returns to the list.
- If the page offers both the Cindy official bot and your own bot, find **Your own bot** and click **Set up**.
- Under **Service**, choose **Feishu** or **Lark**.
- Click **Authorize bot**. Cindy shows a QR code and a user code: scan it with Feishu or Lark, or click **Open authorization link** to continue on another device. The code expires after a few minutes — **Authorize again** starts a new one.
- Confirm on the Feishu / Lark side. The platform creates the app for you, Cindy saves it on this computer and connects it — there is nothing to paste.
- A bot created by scanning only subscribes to message events; add the card action event in the open platform to use card buttons.
- On a cloud account the page asks for the bot's **App ID** and **App Secret** instead, because the cloud form has no access to this computer and cannot run the authorization flow.
- The status badge shows **Needs configuration** → **Connecting…** → **Connected**. Other states: **Reconnecting…**, **Used by another device**, **Connection failed**.

**Binding the bot to you:**

- The bot has one **Owner** (the bound user). It ignores DMs from anyone else. You can allow other members to ask questions in specific groups when Cindy replies.
- If you bound it by **scanning the authorization code**, the account that completed the authorization becomes the Owner right away, before any message is sent (if the platform does not report that account, the card keeps waiting as below).
- If you entered the **App ID / App Secret** yourself (cloud accounts), send the bot any private message once — the first person to DM the bot becomes the **Owner**; until then the card shows "Waiting for first private-message bind".
- The connection row shows the service, the end of the App ID, and the status, with a reconnect button; **Unbind this bot** is below it. Unbinding disconnects the bot and removes the saved App ID / App Secret / owner from this computer. Binding the same bot again as a different account hands the Owner over to that account.

**Optional offline voice messages for a local desktop bot**

After binding, you can send a native Feishu or Lark voice message in the same private chat. Cindy transcribes it locally and sends the text through the usual conversation. Use text for control commands and the original buttons for approvals. Group voice messages and uploaded audio files are unchanged.

To enable this on the computer running the bot, install `faster-whisper` in a dedicated Python environment and prepare a local CTranslate2 Whisper model directory including `model.bin`, `config.json` and `tokenizer.json`. Choose a multilingual model for non-English speech. Set all three environment variables before starting Cindy Desktop:

- `CINDY_FEISHU_VOICE_ENABLED` — set to `1`.
- `CINDY_FEISHU_VOICE_PYTHON` — absolute path to that environment’s Python executable.
- `CINDY_FEISHU_VOICE_MODEL` — absolute path to the local model directory.

The setting applies to bots running in this desktop process. Unset the enable flag and restart to disable it. Cindy reads Ogg Opus messages up to 60 seconds and 2 MiB, waits up to 15 seconds for the download and allows 60 seconds for recognition. The audio stays in memory and goes to the local Python process. The transcript follows the same model and history settings as typed text.

**Choosing who replies**

- Under **When messages arrive** (收到消息后), choose **Start new sessions** (开新任务) for Cindy or hand the bot to a buddy. Wait for queued messages and running sessions to finish before switching.
- When a buddy replies, **Defaults for new sessions** is hidden and **Groups and DMs** becomes **Group**, which lists groups only. Each group keeps its own approval mode and member access. Open **{buddy}’s memory and settings** to change the buddy's model, permissions and memory.
- **Project** puts new sessions into one of your sidebar projects. They then use that project's model and permissions from **Projects and models** (on the IM bots list). Choose **Chat (no project)** to use the bot's own model instead. Groups can still have their own project under **Groups and DMs**.
- **Model** (shown when no project is chosen) picks the Agent and model for new Feishu conversations (or **Automatic**, which uses an available recommended model). Existing chats switch on their next message unless their model was changed manually.
- **More settings > Permissions for group sessions** sets the permission mode for every session created in a group chat (@-ing the bot, `/new`, `/ctr`). It defaults to **Auto-review**. Group messages can come from other members, so choose **Full access** only for groups you trust. Use `/permission` in the group to change an existing one.

**Replies to Feishu messages:**

- For your own bot, open **Notifications** under **More settings**, even if a buddy replies. For a buddy’s dedicated bot, select its connection name in the Feishu / Lark list.
- **Emoji reactions** and **Progress card** are independent and both start on. Turn off emoji reactions to stop automatic reactions to incoming messages.
- Turn off the progress card to hide progress. Replies are usually sent in a new message after the work is finished. Before asking a question or requesting confirmation, some of the reply text may still be sent. You can still follow the task in Cindy. Questions and approval requests still arrive.

**Notifications (shown after the bot is bound):**

- **Online/offline announcement → Message notification** — the bot posts a message when this computer connects or disconnects.
- **Session notifications → Send a Feishu / Lark DM when a session finishes or needs a reply** — DMs you only while the Cindy window is unfocused. You can turn it on only after the owner is bound.
- When a buddy finishes a task on your computer, the notification may include a short preview of the reply. The preview can end mid-sentence without a follow-up card. Open the original chat in Cindy to read the full reply.
- **System Notifications** (desktop pop-ups) is a separate toggle in **Settings > General > Notifications** — see the language and notifications topic.

**Chat commands:**

- `/new` starts a fresh context, `/model` switches the model, `/permission` changes the permission mode, `/ctr` takes over a desktop session (`/exctr` ends the takeover), and `/help` lists the commands.
- Send `!stop` to stop the current run and clear queued messages. The session is kept, so you can continue it.

**Reading reply cards in Feishu or Lark chats:**

- While Cindy works, the reply card shows its latest steps above the answer so far. When the reply is done, the answer stays clean and the steps fold into one line above it (**过程记录 · N 项 · time**). Click that line to review everything Cindy did in this reply; quick answers with no steps don't have it.
- While Cindy writes a long reply, the card shows the beginning and a note that more will follow.
- If the finished reply does not fit on one card, the bot can split it across numbered cards while preserving code and table formatting. For example, `2/3` means you are reading the second of three cards.

**Group chats:**

- In a group, @ the bot to ask a question. The bot opens a new thread (话题) for the reply, so the main chat stays clean and each thread is its own session.
- When @-ed in the main chat, the bot reads back through recent group messages (newest first, up to about 250) and stops once they're no longer relevant to your question. It answers with that history as context, including images and files shared in the chat.
- @-ing the bot inside an existing thread uses that thread's own history as context.
- These sessions appear in the sidebar's Chat group: thread sessions are titled like `[飞书·{group name}·{topic summary}] {id suffix}`, group sessions `[飞书·群] {group name}`, and DMs `[飞书·DM] {summary}`. Lark bots use "Lark" instead of "飞书".

**Letting other group members ask questions**

1. Open **Settings > IM bots > Feishu / Lark > Your own bot** (你自己的机器人). A buddy's separate connection on the same page has no **Members can ask too** switch.
2. Find the group list. It is under **Groups and DMs** (群聊和私聊) when the bot starts new sessions, or under **Group** (群聊) when a buddy replies. You don't need to switch back to **Start new sessions**.
3. Open the group and turn on **Members can ask too** (群成员也能提问). Each group has its own switch.
4. Under **Permissions**, you can set the group's approval mode. When a buddy replies, choose **Follow buddy** or a stricter mode. With **Start new sessions**, you can also choose the group's project and model.

Member access is saved separately for **Start new sessions** and for each buddy. After you change who replies, open the group again and check **Members can ask too**. Access you gave under one choice doesn't carry over to another.

With the switch off, other members who @mention the bot may get a brief notice, and no session starts. With it on, their questions run at Auto review at most. By default, after 10 questions in a row while you're away, member questions pause until you @mention the bot there or click **Resume**. You can change the limit under **Questions in a row while you’re away**.

If this app is connected to a separate Cindy Host that runs the bot, the Host manages these Feishu / Lark group settings.

**If a group is missing from the list**

Check that the bot is connected and in the group, then click **Refresh**. If Feishu denies access to the group list, Cindy shows a warning and can still list previously used or saved groups.

For listing groups and reading group names, Feishu accepts either **View group information** (查看群信息, `im:chat:read`) or **Obtain group information** (获取群组信息, `im:chat:readonly`). This lets Cindy show names instead of ID suffixes. Neither permission enables member questions.

**Permissions for group features:**

Group chat context needs extra app permissions that are not part of the default setup:

1. Open the **Feishu (or Lark) Open Platform** → Developer Console → your app → **Permissions & Scopes** (权限管理).
2. Search for and enable **both** of these (searching by the scope ID works in any console language):
   - **"Read all messages in associated group chat" (获取群组中所有消息, `im:message.group_msg`)** — lets the bot read chat history.
   - **"Read user and bot messages in group chats" (获取群组中用户和机器人消息, `im:message.group_msg.include_bot:read`)** — includes messages from other bots in that history.
   These are sensitive permissions: on Feishu they are only available to self-built apps (自建应用), not store apps.
3. Create and publish a new app **version** (self-built apps need admin approval).

Without these message permissions the bot can still answer @mentions from allowed users, but without chat context. It DMs the owner a short notice with a link to the app's permission page.

**Notes:**

- **Used by another device** means this App ID is already connected on another device or Cindy instance (for example, running two Cindy builds at once). Unbind it on one side to clear the conflict.
- Handing your bot to a buddy keeps it in **Settings > IM bots**. The buddy's **Messaging platforms** page lists it too.
- Feishu / Lark also has the **Cindy official bot** (no credentials needed). You can hand it to a buddy too. Settings > IM bots also lists WeChat, WeCom, DingTalk, Telegram, Slack, Discord and X. See the integrations topic.
