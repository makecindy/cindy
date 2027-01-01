---
id: tools
title: Built-in tools and custom MCP servers
summary: Settings > Tools turns built-in agent tools (Collab Mode, SSH commands, Document Toolkit, Slack, Feishu Bot, Personal WeChat, Browser) on or off per project and adds custom MCP servers.
tab: builtin-tools
---
In **Settings > Tools**, you can switch built-in tools on or off and manage your own MCP servers. For browser, computer, or Android controls, see **Settings > Automation** (the computer-use help topic).

**Settings > Tools > Built-in Tools:**

- New sessions use the current settings. Supported running sessions automatically sync built-in tool changes when idle or on the next turn. Only sessions without automatic updates need a new session to pick up the changes.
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

**Notes:**

- Plugins add more tools on their own pages under **Settings > Plugins** (see the plugins topic).
- If a tool is missing, check its switch and the project scope. For a custom MCP server, check that it is saved and that your agent supports its transport. If the session supports automatic updates, let the current turn finish and check again on the next turn. Start a new session if yours does not support automatic updates.
