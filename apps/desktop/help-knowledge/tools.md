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

- Click **Add MCP server** to configure a remote service (HTTP or SSE, URL, optional Bearer token and headers), or choose **stdio** for a local program. The local JSON contains `command`, `args` (a string array), and `env` (a string-to-string object). Enter credentials only in the form, never in chat.
- HTTP / Streamable HTTP servers work with both Claude and Codex; **SSE works with Claude only**. Codex only supports Bearer-token authentication, so custom headers apply to Claude.
- Use the edit or delete button on a server's row to change or remove it. New sessions load saved servers right away and skip deleted ones. Supported running sessions automatically sync additions, edits, and removals when idle or on the next turn. You can stay in the same session.
- These shared configurations work with Claude Code, Codex and Pi through Cindy's host connection, including SSE and custom HTTP headers. Local programs run on the Desktop where you save the configuration, under your account and from your home folder, even when an agent accesses the tools through a remote bridge. Saving authorizes this execution; it does not test the connection or install missing runtimes.
- Teammates can add the saved server using their capability tools and load it on the next turn in the same chat.
- Native engine configuration files remain separate: writing a Pi, Claude Code or Codex configuration does not register a shared Cindy connection. Existing native entries, credentials and project scopes are not imported, overwritten or copied to another computer. Check for an existing native connection before adding the same service here to avoid loading it twice.
- An absent live tool is not proof that the program is uninstalled. Check whether it is configured in Cindy or only in one engine, whether this session has loaded it, and whether startup succeeded. A device-offline result is different from MCP startup failure. Verify the live tool list and a successful call before reporting the tool as connected.
- Edit or delete saved configurations from this list. Local commands are not copied by the new-computer migration assistant; configure them explicitly on the destination computer.

**Notes:**

- Plugins add more tools on their own pages under **Settings > Plugins** (see the plugins topic).
- If a tool is missing, check its switch and the project scope. For a custom MCP server, check that it is saved and that your agent supports its transport. If the session supports automatic updates, let the current turn finish and check again on the next turn. Start a new session if yours does not support automatic updates.
