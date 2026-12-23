---
id: sessions-and-chat
title: Sessions and the chat thread
summary: Create sessions, pick model / engine / project, send / stop / queue / steer messages, compact or clear context, rewind, edit, fork, and switch between sessions.
---
Each **session** is a persistent chat thread run by a built-in agent engine (Claude Code, Codex, or Pi) or an installed plugin engine (ACP). All your sessions live in the left sidebar.

**Starting a session:**

- Click **New** at the top of the left sidebar (or press ⌘N / Ctrl+N).
- Choose a project folder for code work, or stay in **Chat** for plain Q&A. If you have other computers or SSH hosts, the **Device** picker and **Add remote project** choose where it runs (see the Remote topic).
- Pick a model in the composer's model selector. There's no separate agent picker: for built-in providers the engine (Claude Code, Codex, or Pi) follows the model and is shown next to it, and installed plugin engines appear directly as model sources; to run a built-in model on a different engine, use that model's **Customize** options (see the Choosing a model topic). You can also set the permission mode in the composer toolbar.
- Type your first message and send. **Enter** sends and **Shift+Enter** adds a new line; to send with ⌘↵ / Ctrl+Enter instead, use **Settings > General > Message input**.

**During a turn:**

- While the agent is replying, the composer shows a separate **Stop** button (labeled **Stop generating**) — click it to interrupt the current turn.
- You can keep typing: the send button becomes **Queue message**, and follow-ups are **queued** and sent one after another when each turn finishes. With the default Enter-to-send setting, press ⌘↵ / Ctrl+Enter instead to **steer** — deliver the message into the running turn without interrupting it. Rest the pointer on the send button (or right-click it) to see both ways: click **Queue** or **Steer** to send this one message that way, or use the swap icon on the left to make the other way the default. The default can also be changed in Settings; with Steer as the default, ⌘↵ / Ctrl+Enter queues instead. If the active plugin engine does not support same-turn steering, Cindy hides the Steer controls and queues your follow-up for the next turn automatically.
- Queued messages appear above the composer, where you can **Steer**, **Edit**, **Delete**, or drag to reorder them. If you stop the turn, the queue pauses until you click **Continue sending**.

**Context:**

- In Claude Code, Codex, and Pi sessions, click the context ring in the composer to see how much space is left. To free up space, choose **Compact context** when available and confirm. The summary may leave out some details.
- The button is hidden in read-only sessions and until the first usage report. Codex and Pi also hide it during a turn and in SSH sessions. In Claude Code, you can also send **`/compact`** with optional instructions about what to keep.
- If your session uses a plugin engine on this computer, wait for the current turn to finish. Then choose **Compact context** from the context ring or send **`/compact`** on its own. During a turn, the button is hidden and the command shows **Compaction failed**. Cindy uses the engine’s own command when available. Otherwise, it continues the conversation from a summary.
- **`/clear`** — clears the current session's conversation context in place (resets messages and state without creating or switching to a new session). The session stays in the sidebar; only its content is wiped.

**Find in a session:**

- Press ⌘F / Ctrl+F in the conversation to search messages, optionally within a date range. Click a result to jump to its first match in the visible message text. The counter shows your position within that message, not across the result list.
- Press **Enter** or **Shift+Enter**, or use the down and up buttons, to move through matches and continue into the next or previous message. Date-only and collapsed results can still jump to the message without highlighting text that is not shown. Press **Esc** to close search and clear highlighting.

**Message actions (hover a message):**

- **Copy message**; the **More message actions** menu also has **Copy current message link**.
- **Edit** — available on your **last** message. Editing **rewinds** the conversation to that message and resends your edited text.
- **Back to here** — rewind to an earlier message of yours: later messages are removed and, when a Git file recovery point exists, project files are rolled back too (the dialog shows how many files). Without one (non-git folders, recovery points turned off in **Settings > General > Git Safety**), only the conversation is rewound. Rewind isn't supported yet for remote Claude Code sessions.
- **Start a new session** — fork a separate session from that point; the original stays unchanged.
- **Delete this message** — removes it from the history; the agent's context is rebuilt from what remains on the next send.
- Replies that changed files show a **Changed N files** card with Review / Undo / Reapply (see the Reviewing changes topic).

**Switching between sessions:**

- Click any session in the sidebar, or press ⌘1–⌘9 / Ctrl+1–Ctrl+9 to jump to the first nine visible sessions. Each session remembers its engine, model, working directory, attachments, and draft.
- Picking a model that runs on a different engine mid-session switches seamlessly on your next message (with conversation handoff) and records a switch card in the thread (see the Choosing a model topic).
- Keep **unrelated tasks in separate sessions** — sharing one session for everything dilutes the agent's context.

**Notes:**

- Sessions are stored locally on this computer, separately for each signed-in account. They aren't copied to your other computers, but with **My devices** (Settings > Remote Connection) you can view and drive sessions on your other signed-in computers from the sidebar.
