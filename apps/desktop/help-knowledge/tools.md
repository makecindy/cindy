---
id: tools
title: Tools and automation settings
summary: Settings > Tools turns built-in agent tools (Collab Mode, SSH commands, Document Toolkit, Slack, Feishu Bot, Personal WeChat, Browser) on or off per project and adds custom MCP servers; Settings > Automation controls browser, computer, and Android automation.
---
In **Settings > Tools**, you can switch built-in tools on or off and manage your own MCP servers. **Settings > Automation** controls access to a browser, this computer, or an Android phone.

**Settings > Tools > Built-in Tools:**

- New sessions use the current settings. Supported running sessions automatically sync built-in tool changes when idle or on the next turn. You can keep working in the same session without restarting it.
- Each row is a tool the agents can call, with an on/off switch:
  - **Collab Mode** — lets a session start a team of worker agents (see the collaboration topic). Turning it off only affects new sessions and doesn't stop workers that are already running.
  - **SSH commands** — run commands on remote computers through the SSH hosts you've configured (see the remote topic).
  - **Document Toolkit** — create and read back PDF, Word, Excel, and PowerPoint files.
  - **Slack** — legacy built-in Slack tools tied to your bound Slack IM bot account (superseded automatically in new sessions when the standalone **Slack** plugin is enabled).
  - **Feishu Bot** — send files and notifications to Feishu users through your bound bot.
  - **Personal WeChat** — send messages to known WeChat contacts.
  - **Browser** — browse and act on web pages. It's listed here only when the scope is **New session defaults**; per-project control is under **Settings > Automation**.
- Core tools (memory, scheduling, and the helper that tells agents what's available) are always on and aren't listed.
- **Scope picker** (top right): **New session defaults** applies to sessions without a project override; choosing a recent project changes the setting for that project only. Project settings take priority. When you open Settings from a project session, that project is selected first.
- A small label on each row shows where the current value comes from: **project**, **user default**, or **product default** (hover for details). After you change a row, it shows **Custom**; **Restore default** clears your change.

**Settings > Tools > External tools (custom MCP):**

- Click **Add MCP server** to connect your own **remote** MCP server. Enter a **Display name**, the **Transport** (http or sse), the **Endpoint URL**, and optionally a **Bearer token** and extra **Headers**.
- HTTP / Streamable HTTP servers work with both Claude and Codex; **SSE works with Claude only**. Codex only supports Bearer-token authentication, so custom headers apply to Claude.
- Use the edit or delete button on a server's row to change or remove it. New sessions load saved servers right away and skip deleted ones. Supported running sessions automatically sync additions, edits, and removals when idle or on the next turn. You can stay in the same session.
- Local (command-line) MCP servers can't be added here — only remote endpoints.

**Settings > Automation:**

- **Browser automation** (on by default) — gives agents a dedicated browser, separate from your everyday one.
  - **Automation browser target**: **Standalone external browser** (the default — a separate Chrome window with its own "Cindy" profile, so it never touches your normal tabs, bookmarks, or sign-ins) or **Sidebar embedded browser** (the agent works in browser tabs in the right sidebar). The two keep separate sign-ins. If the embedded browser loses its connection, use **Reconnect Browser** / **Recover Browser**.
  - With the external browser, click **Open agent browser** to sign in to sites once; the agent keeps that session afterward. If no browser is found, **Download Chrome**.
  - **Use my browser logins** (external browser only) — lets the agent open sites with your signed-in Chrome, Edge, or Brave accounts. Cindy asks you to confirm first; on macOS it also needs **Full Disk Access**. Turning it off deletes the copied logins.
  - This switch applies to the project of the session you came from (or to new-session defaults if there isn't one).
- **Computer automation** (off by default) — lets agents see windows, read the UI, click, and type in local apps. It's powered by the open-source **CUA Driver**, which Cindy installs the first time you turn it on.
  - On macOS it needs **Accessibility** and **Screen Recording** for CuaDriver; Cindy walks you through granting them (**Grant**, **Recheck**). macOS may still ask for extra confirmation for a specific app or action later — approve those only when you've just started a computer-use task.
    On macOS 27.3 and later, review **CuaDriver** in **System & App Protection Override** and grant Screen Recording separately. Review the access macOS describes before deciding. If you choose specific apps, the Agent can operate only those; for any other app it stops and tells you which one to allow. Apps set to **Ask First** show a macOS prompt the first time the Agent reaches them.
  - Windows needs no extra permission; keep the target app visible on the active desktop. On Linux, the desktop session must allow window inspection and input automation.
  - **Check for updates** / **Update** keeps the driver current (you may need to re-grant permissions after an update).
- **Android automation** (off by default) — lets agents inspect and operate a connected Android phone over ADB. Cindy prepares ADB for you. To connect: use a data-capable USB cable, enable **Developer options** and **USB debugging** on the phone, keep it unlocked, allow the debugging prompt, then click **Recheck**. Pick a default **Device** (or **Auto**) and, if needed, a custom ADB path.
- Computer and Android automation apply to the whole computer (not per project) and only to sessions started afterward.

**Notes:**

- Plugins add more tools on their own pages under **Settings > Plugins** (see the plugins topic).
- If a tool is missing, check its switch and the project scope. For a custom MCP server, check that it is saved and that your agent supports its transport. If the session supports automatic updates, let the current turn finish and check again on the next turn. Start a new session if yours does not support automatic updates.
