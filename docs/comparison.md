# How Cindy compares

[简体中文](comparison.zh-CN.md)

Last checked **2026-11-29** against each product's public README and official docs
(sources below). These products change quickly. If something here is out of date,
please open an issue or pull request.

## The short version

- **Codex and Claude Code are agent harnesses. Cindy is the AI agent that runs them.**
  Cindy installs and runs Claude Code, Codex and Pi, using the plans you already pay for, and adds
  parallel teams, PR follow-up, phone access, chat channels, automations and memory.
  Choosing Cindy doesn't mean giving up Codex or Claude Code.
- **T3 Code** is an open-source control plane for coding agents. Cindy covers the same
  coding loop, and also works without an existing subscription and does work beyond
  code.
- **Orca** (by Stably) is an open-source agent IDE with bots. Cindy offers a comparable
  parallel team and PR follow-up. It adds full remote desktop from your phone, sharing
  model providers between your computers, Chinese work chat apps, a built-in model
  service and a Mainland China edition.

> Name clash: Cindy's own multi-agent component is code-named **Orca** in this
> repository (for example `docs/dev-rules/orca-team-architecture.md` and the
> `cindy_orca` tools). It is part of Cindy and has nothing to do with Stably's Orca.

## Side by side

"Not documented" means we didn't find it in that product's public docs. It doesn't
prove the feature is missing.

| | Cindy | T3 Code | Orca (Stably) | Codex (OpenAI) |
| --- | --- | --- | --- | --- |
| **Open source** | Desktop and mobile clients, Apache-2.0 | MIT | MIT | CLI is Apache-2.0; the desktop app ships inside the ChatGPT app |
| **Agent harnesses** | Claude Code, Codex and Pi installed for you, plus ACP plugin engines; switch engines mid-task with a handoff | Claude Code, Codex, Cursor, OpenCode, Pi and others; ACP agents | 30+ CLI agents | Codex |
| **Models without your own subscription** | Yes: Cindy's model service, or local models (Cindy can set up Ollama or llama.cpp; LM Studio works too) | Uses the accounts of the agents you install | Bring your own | ChatGPT plan or API key; CLI can use local models |
| **Use a model provider from another of your computers** | Yes | Not documented | Not documented | Not documented |
| **Parallel agents in Git worktrees** | Yes. A lead with Workers, each in its own worktree; mixed engines; reviewer and tester roles; Workers on other computers or SSH hosts | Yes. Per-thread worktrees; `delegate_task` subagents | Yes. A coordinator with workers in their own workspaces | Yes. Parallel threads, worktrees, subagents |
| **PR follow-up** (CI, review comments, conflicts) | Yes, GitHub and GitLab | Yes ("watch PR") | Yes | `@codex` review and fix on GitHub; CI autofix action |
| **Phone** | iOS and Android: continue tasks, browse files, start goals, **full remote desktop** of your computer | iOS and Android: threads and approvals | Companion app: notifications and replies | In the ChatGPT mobile app (preview): threads, approvals, diffs |
| **Computer use** | Desktop apps, built-in browser or your own Chrome, Android devices | Built-in browser, simulators | Desktop apps and browsers | macOS and Windows |
| **Chat channels** | WeChat, Feishu/Lark, DingTalk, WeCom, Slack, Telegram, Discord | Not documented | Slack, Linear, GitHub | Slack, Linear, GitHub |
| **Automations** | Cron, interval and webhook schedules; long-running goals | Schedules and webhooks (Labs) | Schedules and triggers | Scheduled tasks |
| **Memory and companions** | Persistent memory; companions with their own role, skills and routines | Not documented | Bot memory files | Memories |
| **Mainland China** | Dedicated edition (cindy.cn) | Not documented | Not documented | Not documented |
| **Price** | Free client; optional paid model service | Free | Free | Included in ChatGPT plans |

## What else Cindy does

- **Documents and media:** create Word, PowerPoint and Excel files, generate images
  and video, and use voice input and real-time voice conversation.
- **Answers:** charts, tables and interactive controls rendered in the conversation,
  on desktop and mobile.
- **Extensions:** Skills and SkillHub, sandboxed `.cindy` plugins, custom MCP servers
  and an MCP Apps host.
- **Coming from other tools:** import companions from Hermes and OpenClaw.

## Which to pick

- **Pick Cindy** for one free, open-source app that does your coding work plus
  everyday work from desktop, phone and chat, especially if you use several
  computers, want to start without a subscription, or work in WeChat, Feishu or
  DingTalk.
- **Codex or Claude Code on its own** is enough if all you want is a single terminal
  agent. Inside Cindy you keep the same agent and gain the rest.
- **T3 Code or Orca** may suit you if you need a CLI agent that Cindy doesn't run
  yet. Both support a longer list of third-party coding agents.

## Sources

- T3 Code: <https://github.com/pingdotgg/t3code>, <https://t3.codes>,
  [source control](https://github.com/pingdotgg/t3code/blob/main/docs/user/source-control.md),
  [subagents](https://github.com/pingdotgg/t3code/blob/main/docs/user/subagents.md),
  [workflows](https://github.com/pingdotgg/t3code/blob/main/docs/user/workflows.md)
- Orca: <https://github.com/stablyai/orca>,
  [App Store](https://apps.apple.com/us/app/orca-ide/id6766130217)
- Codex: <https://github.com/openai/codex>, <https://learn.chatgpt.com/docs/features>,
  <https://learn.chatgpt.com/docs/pricing>,
  [mobile](https://openai.com/index/work-with-codex-from-anywhere/),
  [GitHub integration](https://developers.openai.com/codex/integrations/github)
- Cindy: this repository; see the [README](../README.md) and
  [team architecture](dev-rules/orca-team-architecture.md).
