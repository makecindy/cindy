<p align="center">
  <a href="https://cindy.app"><img src=".github/assets/hero-en.webp" width="100%" alt="CINDY — Consider it done. The open-source AI agent that works out of the box, doing real work on your own computer."></a>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License" /></a>
  <a href="https://github.com/makecindy/cindy/actions/workflows/ci.yml"><img src="https://github.com/makecindy/cindy/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
</p>

<p align="center">
  <strong><a href="https://cindy.app/download">Download Cindy</a></strong> &nbsp;·&nbsp; <a href="https://cindy.app">Website</a> &nbsp;·&nbsp; <a href="CONTRIBUTING.en.md">Build with us</a> &nbsp;·&nbsp; <a href="SUPPORT.en.md">Get help</a>
</p>

<p align="center">
  <a href=".github/assets/star-history/trending-2026-10-26.png">★ GitHub Trending #1 · 2026.10.26</a>
</p>

Cindy is a **free, open-source (Apache-2.0) AI agent app for desktop and phone**.
It runs **Claude Code, Codex and Pi** for you — on your existing subscriptions,
your own API keys, local models or Cindy's model service — and adds what a single
agent doesn't: **parallel agent teams in isolated Git worktrees, PR follow-up,
computer and browser control, chat-app access, automations, memory, and full
remote control of your computers from your phone**.

## At a glance

| | What Cindy does |
| --- | --- |
| **Agent harnesses** | Claude Code, Codex and Pi are installed for you; more engines through ACP plugins. Switch engines within a task — the new engine receives a handoff. |
| **Models** | Existing Claude and ChatGPT/Codex plans, your own API keys, local models (Cindy can set up Ollama or llama.cpp, or use LM Studio), or Cindy's model service. **Use a provider configured on another of your computers.** |
| **Parallel coding** | A lead agent splits the work across Workers, each in **its own Git worktree**, with mixed engines and models, and reviewer and tester roles. Workers can also run on your other computers or SSH hosts. See [team architecture](docs/dev-rules/orca-team-architecture.md). |
| **Pull requests** | Open a PR, then let Cindy follow it in the background: failing CI, review comments, merge conflicts and merge state. GitHub and GitLab. |
| **Developer tools** | Diff review, terminal and file editor in the app; per-task worktrees cleaned up when the task is archived. |
| **Beyond code** | Operate desktop apps (computer use), a built-in browser or your own Chrome, and Android devices. Create Word, PowerPoint and Excel files, generate images and video, and talk by voice. |
| **Reach it from chat** | WeChat, Feishu/Lark, DingTalk, WeCom, Slack, Telegram and Discord. |
| **Phone** | iOS and Android apps: continue any task, browse its files, start long-running goals, and use **built-in remote desktop** to operate a connected computer. |
| **Automations** | Cron, interval and webhook schedules; long-running goals that keep working toward an outcome. |
| **Memory & extensions** | Persistent memory, reusable Skills, SkillHub, sandboxed plugins, MCP and [MCP Apps](docs/mcp-apps.md). Companions with their own role, skills and routines. |
| **Answers** | Charts, tables and interactive controls rendered in the conversation, on desktop and mobile. |
| **Availability** | macOS · Windows · Linux · iOS · Android. Free client, with global and Mainland China editions. |

## How Cindy compares

**Cindy vs Codex or Claude Code.** Cindy doesn't replace them — it runs them.
Sign in with the plan you already have, keep their native agent loop, and get
parallel teams, PR follow-up, phone access, chat channels, automations and memory
around them. Use both in the same project, or switch engines mid-task.

**Cindy vs T3 Code.** Both are open-source apps that drive coding agents from
desktop and phone, with worktrees and PR follow-up. Cindy also works without an
existing subscription (Cindy's model service or local models), does non-coding work
— desktop apps, your own Chrome, Office documents, images and video — takes tasks
from WeChat, Feishu, DingTalk, Slack, Telegram or Discord, and gives you full
remote desktop on your phone.

**Cindy vs Orca.** Both run parallel agents in isolated worktrees under a
coordinating lead and follow PRs. Cindy adds full remote desktop from your phone,
sharing a model provider between your computers, Chinese work chat (WeChat,
Feishu, DingTalk, WeCom) alongside Slack, Telegram and Discord, a built-in model
service, and a Mainland China edition.

**Is Cindy only for developers?** No. The same agent that writes code also
researches, edits documents, operates apps and runs routines, and companions
can take on roles such as reviewer, researcher or project partner.

Details, sources and the date each product was checked:
[How Cindy compares](docs/comparison.md).

## All your devices. One Cindy.

Your work computer, home desktop, laptop and phone belong together.

- **Pick up the same work.** Open a session from another device, continue the
  conversation, and access its files without copying everything into a new chat.
- **Share more than a screen.** Use model providers configured on another
  computer — including supported subscriptions, API providers and local models.
- **Reach your whole desktop.** Built-in remote desktop on your phone lets you
  open apps, type and operate a connected computer when a chat isn't enough.

Your computer becomes your server: **no server rental or self-hosting setup**.

<details>
<summary>How connections and data work</summary>

For remote access to your computers, keep them online, sign in with the same
account and enable the relevant permissions. Model sharing requires allowing
remote access to that provider; remote desktop also needs its own permissions.
Project files stay on their computer — remote access is not whole-disk sync.
Cloud companions sync their conversations, memory, skills and shared attachments
through Cindy's services; model providers process the requests sent to them.
Provider and service billing still apply.

</details>

## Keep your favorite agents. Get a better way to work.

Already using Claude Code or Codex? Cindy brings them together with **Pi**,
then adds a shared interface, multi-device access, tools and a companion of
your own.

| Harness | What it brings |
| --- | --- |
| **Claude Code** | Claude Code's agent workflow, with Cindy's interface and connected tools. |
| **Codex** | Codex's coding workflow, available alongside your other agents. |
| **Pi** | A lean, open-source, extensible agent with support for multiple model providers. |

Choose a supported harness and model combination, and change it as the work
evolves. Your session stays in Cindy; switching harnesses hands off or rebuilds
the engine context rather than making their internal states identical.

**One agent not enough? Let her lead a team.** A lead agent plans the work and
hands parts to Workers that build **in parallel, each in its own Git worktree**,
then sends the result to an independent reviewer — all toward a shared goal and
clear acceptance criteria. Mix Claude Code, Codex and Pi in the same team. When
the work becomes a pull request, Cindy keeps following it: fixing failing CI,
answering review comments and resolving merge conflicts until it's ready.

## Real work, in your actual tools

Work with your files, browser and apps. Ask for a change, inspect what happened,
and keep working from the result. Answers can include **charts, interactive
controls and rich HTML**, not just a wall of text.

Build a recurring routine with **automations**, or hand over work through
connected chat channels such as Slack and Telegram. Connect more tools through
**Skills, plugins and [MCP](docs/mcp-apps.md#接入)**.

## Ready from day one. Yours to shape over time.

- **Create your own companions.** Give them a role, instructions, skills and
  recurring work — a reviewer, researcher, project partner, or something of your own.
- **Make experience reusable.** Keep useful preferences and knowledge in memory;
  turn a good way of working into a Skill you can reuse and share.
- **Extend the product.** Discover Skills and plugins in SkillHub, connect your
  own tools, or build on the [official plugins](https://github.com/makecindy/cindy-official-plugins).
- **Help shape Cindy.** Audit the code, fork it, improve an interaction, fix a bug,
  or contribute a useful integration. The client is Apache-2.0 licensed.

Open source means more than visible — it means changeable.
[Build Cindy with us →](CONTRIBUTING.en.md)

## Start with what you already have

The **client is free**. Authorize a supported subscription you already pay for,
including Claude Code or Codex plans, connect your own API keys, or use a local
model. You can also use Cindy's managed model service. Provider limits and
billing still apply; the free client does not mean unlimited model usage.

**macOS · Windows · Linux · iOS · Android**

[Download Cindy](https://cindy.app/download) · [Service pricing](https://cindy.app/pricing)

Linux users: see the [Ubuntu, Arch Linux and Omarchy installation guide](docs/linux.md)
for installation, updates, keyring setup and migration from a manual install.

Setting up offline? See [offline buddy setup](docs/offline-buddy-setup.md).

<h3 align="center">A few people noticed.</h3>

<p align="center">
  <a href="https://github.com/makecindy/cindy/stargazers">
    <picture>
      <source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="https://raw.githubusercontent.com/makecindy/cindy/readme-star-history/stars-dark-mobile.svg">
      <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/makecindy/cindy/readme-star-history/stars-light-mobile.svg">
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/makecindy/cindy/readme-star-history/stars-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/makecindy/cindy/readme-star-history/stars-light.svg">
      <img src=".github/assets/star-history/stars-light.svg" width="100%" alt="Cindy GitHub star history">
    </picture>
  </a>
</p>
<p align="center"><sub>Every star means something.</sub></p>

---

## For developers

This repository contains Cindy's open-source **desktop and mobile clients** and
their shared packages, organized as a pnpm monorepo.

### What's in this repo

| Path | Description |
| --- | --- |
| `apps/desktop` | Electron desktop client |
| `apps/mobile` | Expo / React Native mobile client |
| `packages/*` | Shared client capabilities (auth, device-link, agent orchestration, model providers, …) |
| `apps/*-bin` | Tool binaries shipped with the desktop app; none are committed — claude-code, codex, ripgrep, and pi are downloaded per platform by `pnpm install`, and the Android platform-tools binaries are fetched (pinned version, sha256-verified) before Windows packaging |

**Not in this repo:** the backend service lives in a separate
repository and is not part of this monorepo.

| Mode | Account requirement | Availability |
| --- | --- | --- |
| Hosted service | Cindy cloud account | Use Cindy's full hosted service. See [pricing](https://cindy.app/pricing). |
| Skip Sign-In | No Cindy sign-in required | Choose “Skip Sign-In” on the login screen to use local agents; the app then shows the account state as “Not signed in”. Server-backed capabilities are unavailable in this state. |

### Prerequisites

- **Node.js** >= 22.13 (see `engines.node` in `package.json`)
- **pnpm** 11.x (`>=11.25 <12`, see `engines.pnpm` and `packageManager` in `package.json`)
- **Git LFS**

### Getting started

Contributor setup, Git LFS, dependency updates, and access requirements are maintained in
[`CONTRIBUTING.en.md`](CONTRIBUTING.en.md).
Plugins are installed through SkillHub or manually.

Minimal entry point:

```bash
git clone https://github.com/makecindy/cindy.git
cd cindy
git lfs pull
pnpm install
```

### Development entry points

```bash
# Mainland China Cindy account
pnpm restart:desktop:remote --region=cn

# Global Cindy account
pnpm restart:desktop:remote --region=global
```

Remote development uses your own Cindy cloud account and existing login state, so
you can continue existing sessions and work while developing the client. Use `cn`
for Mainland China accounts and `global` for everyone else; do not rely
on the internal default. Full desktop, mobile, data-isolation, and validation
workflows are in [`CONTRIBUTING.en.md`](CONTRIBUTING.en.md).

“Skip Sign-In” on the login screen runs local agents without a Cindy account
(shown in the app as “Not signed in”), not a connection to a local server.
Server-backed capabilities are unavailable in this state.

**About the default servers:** the client connects to Cindy's official cloud
services by default (endpoint manifests in
[`config/endpoint.json`](config/endpoint.json) and
[`config/endpoint.global.json`](config/endpoint.global.json); desktop
auto-updates also come from the official CDN). This is intentional — external
developers don't need to self-host a server: sign in with your own Cindy
account in a dev build and develop / test directly against the official
servers.

Skill Hub migration uses two separate manifest fields: released clients keep
using `skillhubApiBaseUrl` (the deprecated XD proxy), while current clients use
`cindySkillHubApiBaseUrl`. The current client deliberately does not fall back to
the legacy field when the new endpoint is absent.

### Architecture

- [`DESIGN.md`](DESIGN.md) — visual design system, color tokens, and UI conventions
- [`docs/README.md`](docs/README.md) — complete documentation and rules index
- [`docs/auth-realm-routing.md`](docs/auth-realm-routing.md) — organization SSO region discovery and session endpoint routing
- [`CONTRIBUTING.en.md`](CONTRIBUTING.en.md) — contributor setup, validation, and submission workflow
- [`AGENTS.md`](AGENTS.md) — engineering rules, launch/runtime contracts, and module boundaries
- [`docs/dev-rules/`](docs/dev-rules/) — deep-dive architecture docs (e.g. multi-agent team orchestration, code-named Orca internally; unrelated to the Orca IDE by Stably)

## Contributing

The [contributor wall](CONTRIBUTORS.md) credits people whose bug reports and suggestions helped shape a release.

Contributions go through pull requests into `main`. Read
[`CONTRIBUTING.en.md`](CONTRIBUTING.en.md) first, then use
[`.github/PULL_REQUEST_TEMPLATE.md`](.github/PULL_REQUEST_TEMPLATE.md).
Every commit needs a [Developer Certificate of Origin](DCO) sign-off
(`git commit -s`); a DCO check on each pull request enforces it, and no CLA is
required.
Please also follow [`CODE_OF_CONDUCT.en.md`](CODE_OF_CONDUCT.en.md). For ordinary
usage questions, see [`SUPPORT.en.md`](SUPPORT.en.md); report security issues
privately through [`SECURITY.en.md`](SECURITY.en.md).

## Security

Never commit credentials or authorization files to the working tree. If you
discover a security issue, follow [`SECURITY.en.md`](SECURITY.en.md) to report it
privately rather than opening a public issue.

## Privacy & telemetry

- **Official builds** include [TapDB](https://www.taptap.io/tapdb) usage analytics
  (launches, return visits, device identifier, OS and app version; after sign-in, a
  regional account alias with daily model choices and token totals). They **exclude
  chats, prompts, files and working-directory data**.
- **Turn it off without editing code:** Settings → About → Usage statistics on
  Desktop, or Usage statistics in Settings on Mobile. Local mode (Skip sign-in)
  does not report to TapDB, and Desktop development builds don't initialize it by default.
- Online heartbeats and diagnostic logs are separate. Native crash dumps stay
  local; log upload is manual unless you turn on the default-off automatic option.
- **Known Mobile exception:** when an enterprise SSO sign-in is restored after a
  restart, analytics can start without explicit policy acceptance. Turning off
  Usage statistics prevents this.

Full details, the known exception, source-build behavior and implementation links:
[Privacy & telemetry](docs/privacy-and-telemetry.md).

## License / 许可证

Except as otherwise noted, the source code in this repository is licensed under
the [Apache License, Version 2.0](LICENSE). Individual source files do not
carry per-file license headers; the repository-root `LICENSE` governs.

Model weights, datasets, prompts, trademarks, and other separately identified
materials may be subject to their own license terms and are not automatically
covered by the repository-level Apache-2.0 grant. Third-party open-source
components retain their own copyright and license. Their attribution notices and
SPDX SBOMs are managed under [`docs/legal/`](docs/legal/), with artifact-specific
outputs in [`docs/legal/notices/`](docs/legal/notices/). See [`NOTICE`](NOTICE)
for this project's copyright and attribution information.
