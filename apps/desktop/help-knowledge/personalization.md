---
id: personalization
title: Custom instructions and the Personalization page
summary: Settings > Personalization covers custom instructions for new sessions, Memory, context compaction, the default terminal shell, link handling, and Tips. Find Subagents and Auxiliary models in Settings > Providers > Smart routing.
tab: personalization
---
Personalization is where you give the agents standing instructions that apply to **every** new session — tone, language, conventions, things you want the agent to always keep in mind. The same page also holds several agent-behavior settings.

**Custom instructions:**

- Open **Settings > Personalization**. The first section (**Personalization · Custom Prompts**) has a text box for your instructions.
- Write your instructions, then click **Save**. The limit is 8,000 characters; a counter shows how much you've used.
- They're appended to the end of the agent's system prompt in Cindy's own sessions.
- Useful examples: "respond in Chinese", "default to TypeScript", "prefer pnpm over npm", "always check tests before reporting done".

**Other sections on this page:**

- **Memory** — long-term memory across sessions (see the Memory topic).
- **Context compaction** — enable **Codex server compaction** to prefer server-side summaries where supported. With it off, Codex summarizes locally and still calls the current model. The change applies when Codex next starts or resumes a session on this computer.
  - To adjust when a chat model compacts automatically, go to **Settings > Providers**, open the model's **Advanced settings**, and expand **Automatic Compaction** under **Context limit** if available. The percentage applies to that model and provider.
- **Default terminal shell** — the shell used for new terminal tabs in the right sidebar (existing tabs aren't affected).
- **Open Links** — whether links in messages open in Cindy's **Built-In Browser** or your **System Default Browser**, set separately for web pages and local pages. Right-click a link to pick another option just for that link.
- **Tips** — a few functional toggles: **Input Suggestions** (suggests your next message after a reply; press Tab to insert it), **Silently drop protocol-encrypted content and retry** (helps when switching providers mid-session; on by default), **Enable chat semantic indexing** (not available in local mode), and **Show question navigation rail** (tick marks beside the chat to jump between your questions).

**Model settings in Smart routing**

On this computer, open **Settings > Providers > Smart routing** and scroll down. Both sections below are hidden when **Hide account info** is on.

- **Subagents** — the default model Claude Code uses for subagents, and **Codex smart routing** (lets Codex pick from more connected models per subtask; off uses Codex's native assignment).
- **Auxiliary models** — the small models used for background chores such as automatic session naming, composer input suggestions, the Help assistant, pinned-session summaries, and IM titles. Keep **Automatic recommendation**, or choose **Custom** to set a **Preferred** model and up to two fallbacks.

**Notes:**

- Custom instructions apply to **new sessions**; sessions that are already running keep the instructions they started with and don't rewrite earlier messages.
- They apply only to Cindy's built-in sessions, not to Claude Code, Codex, or Pi you run yourself in a terminal or another IDE.
- Custom instructions are saved on this computer for your signed-in account; they don't sync to other devices.
- For a stricter rule in one specific session, put it in that session's first message instead.
- Don't put secrets here — the instructions are sent to the model with every session.
