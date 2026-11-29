<p align="center">
  <a href="https://cindy.cn"><img src=".github/assets/hero-zh.webp" width="100%" alt="CINDY —— 想到，就能做到。开源、开箱即用的 AI Agent，在你自己的电脑上替你把真实工作做完。"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License" /></a>
  <a href="https://github.com/makecindy/cindy/actions/workflows/ci.yml"><img src="https://github.com/makecindy/cindy/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
</p>

<p align="center">
  <strong><a href="https://cindy.cn/download">下载中国大陆版</a></strong> &nbsp;·&nbsp; <strong><a href="https://cindy.app/download">下载国际版</a></strong> &nbsp;·&nbsp; <a href="CONTRIBUTING.md">一起共创</a> &nbsp;·&nbsp; <a href="SUPPORT.md">使用帮助</a>
</p>

<p align="center">
  <a href="https://cindy.cn">中国大陆官网</a> &nbsp;·&nbsp; <a href="https://cindy.app">国际版官网</a>
</p>

<p align="center">
  <a href=".github/assets/star-history/trending-2026-10-26.png">★ GitHub Trending #1 · 2026.10.26</a>
</p>

Cindy 是一个**免费、开源（Apache-2.0）的 AI Agent 应用，桌面和手机都能用**。
它替你装好并运行 **Claude Code、Codex 和 Pi**：用你已有的订阅、自己的 API key、
本地模型或 Cindy 模型服务都可以；再补上单个 Agent 没有的能力：**多个 Agent 在
各自独立的 Git worktree 里并行开发、跟进 PR、操作电脑和浏览器、从聊天软件交办、
自动化、记忆，以及在手机上完整远程控制你的电脑**。

## 一眼看懂 Cindy

| | Cindy 能做什么 |
| --- | --- |
| **Agent Harness** | 自动装好 Claude Code、Codex 和 Pi，还能通过 ACP 插件接入更多引擎。同一个任务里可以切换引擎，新引擎会拿到交接摘要。 |
| **模型** | 已有的 Claude、ChatGPT/Codex 订阅，自己的 API key，本地模型（Cindy 可帮你装好 Ollama 或 llama.cpp，也能用 LM Studio），或 Cindy 模型服务。**还能调用你另一台电脑上配置好的模型供应商。** |
| **并行开发** | 主 Agent 把工作拆给多个 Worker，**每个 Worker 在自己的 Git worktree 里**开发；可混用不同引擎和模型，有审阅、测试角色；Worker 也能跑在你的其他电脑或 SSH 主机上。见[团队架构](docs/dev-rules/orca-team-architecture.md)。 |
| **Pull Request** | 开 PR 后让 Cindy 在后台跟进：CI 失败、评审意见、合并冲突和合并状态。支持 GitHub 和 GitLab。 |
| **开发工具** | 应用内有 Diff 审阅、终端和文件编辑器；每个任务一个 worktree，任务归档后自动清理。 |
| **不只写代码** | 操作桌面应用（Computer Use）、内置浏览器或你自己的 Chrome、安卓设备；生成 Word、PPT、Excel，生成图片和视频，语音对话。 |
| **从聊天软件交办** | 微信、飞书/Lark、钉钉、企业微信、Slack、Telegram、Discord。 |
| **手机** | iOS 与安卓应用：接着做任何任务、浏览任务文件、发起长期目标，并用**内置远程桌面**直接操作已连接的电脑。 |
| **自动化** | Cron、定时间隔和 Webhook 触发；可持续推进的长期目标。 |
| **记忆与扩展** | 持久记忆、可复用的 Skill、SkillHub、沙箱插件、MCP 与 [MCP Apps](docs/mcp-apps.md)；伙伴可以有自己的角色、Skill 和日常工作。 |
| **回答** | 图表、表格和交互控件直接显示在对话里，桌面和手机都支持。 |
| **平台** | macOS · Windows · Linux · iOS · Android。客户端免费，有国际版和中国大陆版。 |

## 和其他产品有什么不同

**Cindy 和 Codex、Claude Code 比。** Cindy 不替代它们，而是运行它们。用你已有的
订阅登录，保留它们原生的 Agent 工作方式，同时获得并行团队、PR 跟进、手机访问、
聊天渠道、自动化和记忆。同一个项目里可以都用，任务中途也能切换引擎。

**Cindy 和 T3 Code 比。** 两者都是开源应用，都能在桌面和手机上驱动编程 Agent，
支持 worktree 和 PR 跟进。Cindy 另外还能在没有现成订阅时直接用（Cindy 模型服务或
本地模型），能做编程以外的工作：操作桌面应用、你自己的 Chrome、Office 文档、图片
和视频；能从微信、飞书、钉钉、Slack、Telegram、Discord 接收任务；手机上还有完整的
远程桌面。

**Cindy 和 Orca 比。** 两者都能由一个主 Agent 协调、让多个 Agent 在独立 worktree 里
并行工作，并跟进 PR。Cindy 另外提供手机上的完整远程桌面、在你的多台电脑之间共享
模型供应商、微信/飞书/钉钉/企业微信等国内办公聊天渠道（同时支持 Slack、Telegram、
Discord）、内置模型服务，以及中国大陆版。

**Cindy 只给开发者用吗？** 不是。写代码的同一个 Agent，也能查资料、改文档、操作
应用、跑日常例行工作；伙伴可以担任代码审阅、资料研究、项目跟进等角色。

详细对比、资料来源和核对日期见[与其他产品对比](docs/comparison.zh-CN.md)。

## 所有设备，同一个 Cindy。

办公室的电脑、家里的主机、随身笔记本和手机，连在一起用。

- **换屏幕，不换任务。** 在另一台设备打开同一个任务，继续对话、访问文件，不用重新搬运资料。
- **不只共享画面，也共享模型。** 其他电脑上配置好的订阅、API 供应商和本地模型，开启远程访问后也能调用。
- **手机，也是电脑的遥控器。** 内置远程桌面，需要时直接打开应用、输入和操作自己的电脑。

**你的电脑，变身免费的服务器，全球畅联。** 不用另租服务器，也不必自己搭服务。

<details>
<summary>连接与数据如何处理</summary>

远程访问自己的电脑，需要电脑在线、设备登录同一账号，并开启相应权限。
模型共享需要允许对应供应商被远程调用，远程桌面也有独立的授权与系统权限。
项目文件仍在原电脑上，可远程访问不等于整盘自动同步。云伙伴的对话、记忆、
自有 Skill 和共享附件会通过 Cindy 服务同步；模型供应商会处理发送给它的请求。
模型和服务费用仍按相应规则计费。

</details>

## 熟悉的 Agent，更顺手的体验。

已经在用 Claude Code 或 Codex？Cindy 把它们和 **Pi** 放在一起，再加入对交互、
多设备访问、工具协作的理解。

| Harness | 带来的能力 |
| --- | --- |
| **Claude Code** | 熟悉的 Claude Code 工作方式，接上 Cindy 的界面与工具。 |
| **Codex** | Codex 的代码工作流，与其他 Agent 在同一个产品里配合。 |
| **Pi** | 轻量、开源、可扩展，原生支持多种模型供应商。 |

在支持的组合中选择 Harness 和模型，随任务需要切换。任务仍留在 Cindy，
跨 Harness 时会交接或重建引擎上下文，并非把不同引擎的内部状态原样搬过去。

**一个不够？让她带队。** 主 Agent 负责规划，把任务拆给多个 Worker，**各自在
独立的 Git worktree 里并行开发**，再交给独立的审阅者把关，围绕同一个目标和验收
标准一起开工。同一个团队里可以混用 Claude Code、Codex 和 Pi。工作变成 PR 之后，
Cindy 会继续跟进：修 CI 失败、回应评审意见、解决合并冲突，直到可以合并。

## 在真实工具里，把工作做完。

使用你的文件、浏览器和软件，从交办到检查结果，都在工作的现场。
回答也不只有文字：**图表、交互控件和丰富的 HTML 内容**，都能出现在对话里。

把重复的事情设成**自动化**，或者从接入的 Slack、飞书等聊天渠道交办。
通过 **Skill、插件和 [MCP](docs/mcp-apps.md#接入)**，继续连接自己的工具与工作方法。

## 一开始就好用，任你打扮，任你培养。

- **培养自己的伙伴。** 给她角色、指令、Skill 和日常工作：代码审阅、资料研究、项目跟进，都可以有专门的搭档。
- **让经验留下来。** 把偏好和知识留在记忆中，把有效的方法写成可复用、可分享的 Skill。
- **把能力接进来。** 从 SkillHub 发现 Skill 和插件，连接自己的工具，也可以从[官方插件](https://github.com/makecindy/cindy-official-plugins)开始开发。
- **一起打磨 Cindy。** 审计、fork、改进交互、修复问题，或者贡献一个有用的集成。客户端以 Apache-2.0 开源。

开源，不只是看得见，更是改得动。[一起打造 Cindy →](CONTRIBUTING.md)

## 用你已经有的，开始就好。

**客户端免费。** 授权已有的 Claude Code、Codex 等受支持订阅，接自己的 API key，
或者使用本地模型；也可以选择 Cindy 官方模型服务。已有订阅仍按供应商的限额和
规则使用，软件免费不等于模型调用无限量。

**macOS · Windows · Linux · iOS · Android**

[下载中国大陆版](https://cindy.cn/download) · [下载国际版](https://cindy.app/download)
· [中国大陆定价](https://cindy.cn/pricing) · [国际版定价](https://cindy.app/pricing)

Linux 用户可参考 [Ubuntu、Arch Linux 与 Omarchy 安装指南](docs/linux.md)。

需要离线建立伙伴？见[离线建立伙伴](docs/offline-buddy-setup.zh-CN.md)。

<h3 align="center">好像，被一些人发现了。</h3>

<p align="center">
  <a href="https://github.com/makecindy/cindy/stargazers">
    <picture>
      <source media="(prefers-color-scheme: dark) and (max-width: 600px)" srcset="https://raw.githubusercontent.com/makecindy/cindy/readme-star-history/stars-dark-mobile.svg">
      <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/makecindy/cindy/readme-star-history/stars-light-mobile.svg">
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/makecindy/cindy/readme-star-history/stars-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/makecindy/cindy/readme-star-history/stars-light.svg">
      <img src=".github/assets/star-history/stars-light.svg" width="100%" alt="Cindy 的 GitHub Star 趋势">
    </picture>
  </a>
</p>
<p align="center"><sub>每一颗星，都有好好记着。</sub></p>

---

## 给开发者

本仓库包含 Cindy 的开源**桌面端、手机端及其共享 packages**，以 pnpm monorepo 组织。

### 本仓包含什么

| 路径 | 说明 |
| --- | --- |
| `apps/desktop` | Electron 桌面客户端 |
| `apps/mobile` | Expo / React Native 手机客户端 |
| `packages/*` | 客户端共享能力（鉴权、device-link、agent 编排、模型供应商等） |
| `apps/*-bin` | 桌面端附带的工具二进制，均不入库；claude-code / codex / ripgrep / pi 由 `pnpm install` 按平台自动下载，Android platform-tools 在 Windows 打包前按 pin 版本下载并校验 sha256 |

**服务端不在本仓库：** 服务端位于独立仓库，不属于本 monorepo。

| 使用方式 | 账号要求 | 可用范围 |
| --- | --- | --- |
| 远程托管 | Cindy 云端账号 | 使用 Cindy 的完整托管服务；[中国大陆定价](https://cindy.cn/pricing) · [国际版定价](https://cindy.app/pricing)。 |
| 跳过登录 | 无需登录 Cindy 账号 | 在登录页选择「跳过登录」即可使用本机 agent 功能，应用内显示为「未登录」。依赖服务端的能力在该状态下不可用。 |

### 前置要求

- **Node.js** >= 22.13（以根 `package.json` 的 `engines.node` 为准）
- **pnpm** 11.x（`>=11.25 <12`，以根 `package.json` 的 `engines.pnpm` 与 `packageManager` 为准）
- **Git LFS**

### 开始开发

开发者安装、Git LFS、依赖更新和权限说明统一见
[`CONTRIBUTING.md`](CONTRIBUTING.md)。插件通过 SkillHub 或手动安装。

最短入口：

```bash
git clone https://github.com/makecindy/cindy.git
cd cindy
git lfs pull
pnpm install
```

### 开发入口

```bash
# 中国大陆版 Cindy 账号
pnpm restart:desktop:remote --region=cn

# 国际版 Cindy 账号
pnpm restart:desktop:remote --region=global
```

Remote 开发会使用你自己的 Cindy 云端账号和现有登录态，因此可以继续已有的会话与工作。
中国大陆账号必须使用 `cn`，国际版账号必须使用 `global`，不要依赖内部默认值。完整的
桌面端、手机端、数据隔离和验证流程见 [`CONTRIBUTING.md`](CONTRIBUTING.md)。

登录页的「跳过登录」不是连接本地服务端，而是无需登录 Cindy 账号即可使用本机
agent；进入后应用内的账号状态显示为「未登录」。依赖服务端的能力在该状态下不可用。

**关于默认服务器：** 客户端默认连接 Cindy 官方云服务（端点清单见
[`config/endpoint.json`](config/endpoint.json) 与
[`config/endpoint.global.json`](config/endpoint.global.json)，桌面端自动更新
同样来自官方 CDN）。这是有意的设计——外部开发者不需要自建服务端，用 dev
构建登录自己的 Cindy 账号即可直接对着官方服务器开发和测试。

### 架构

- [`DESIGN.md`](DESIGN.md) —— 视觉设计系统、颜色 token 与 UI 规范
- [`docs/README.md`](docs/README.md) —— 完整文档与规则索引
- [`CONTRIBUTING.md`](CONTRIBUTING.md) —— 面向社区贡献者的环境、验证与提交流程
- [`AGENTS.md`](AGENTS.md) —— 工程规范、启动 / 运行时契约、模块边界
- [`docs/dev-rules/`](docs/dev-rules/) —— 架构深度文档（如多 Agent 团队协同，内部代号 Orca，与 Stably 的 Orca IDE 无关）

## 贡献

在[贡献墙](CONTRIBUTORS.md)上可以看到哪些改动来自社区的问题反馈和建议。

改动通过 pull request 合入 `main`。请先阅读
[`CONTRIBUTING.md`](CONTRIBUTING.md)，再按
[`.github/PULL_REQUEST_TEMPLATE.md`](.github/PULL_REQUEST_TEMPLATE.md) 提交。
每个 commit 需带 [DCO](DCO) 签名（`git commit -s`），由 PR 上的 DCO check 校验；
不需要签 CLA。
同时请遵守 [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)；普通使用问题见
[`SUPPORT.md`](SUPPORT.md)，安全问题仍按 [`SECURITY.md`](SECURITY.md) 私下报告。

## 安全

任何凭证 / 授权文件都不得提交进工作区。发现安全问题请按照
[`SECURITY.md`](SECURITY.md) 的说明私下报告，不要开公开 issue。

## 隐私与遥测

- **官方发行版**集成了 [TapDB](https://www.taptap.cn/tapdb) 使用统计（启动、回访、
  设备标识、系统与应用版本；登录后还有分区账号代号，以及每日模型选择和 Token 总量），
  **不包含对话、提示词、文件和工作目录数据**。
- **不改代码也能关闭：** 桌面端在「设置 → 关于 → 使用统计」，移动端在设置里的
  「使用统计」。本地模式（跳过登录）不向 TapDB 上报；桌面端开发构建默认不初始化。
- 在线心跳和诊断日志是独立机制。桌面端原生崩溃转储只留在本地；日志默认手动上传，
  另有默认关闭的自动上传选项。
- **移动端已知例外：** 企业 SSO 在重启后恢复登录时，可能在用户未明确接受隐私政策的
  情况下开始统计上报；关闭「使用统计」可避免。

完整说明、已知例外、源码构建行为和实现链接见[隐私与遥测](docs/privacy-and-telemetry.zh-CN.md)。

## 许可证 / License

除非另有说明，本仓库的源代码依据 [Apache License 2.0](LICENSE) 授权。
源文件不单独携带许可证头，统一以仓库根目录的 `LICENSE` 为准。

模型权重、数据集、提示词、商标，以及其他单独标识的材料，可能适用各自的许可条款，
不因根目录的 Apache-2.0 而被自动覆盖。第三方开源组件保留各自的版权与许可，其归属
声明与 SPDX SBOM 统一收口在 [`docs/legal/`](docs/legal/)；各分发产物的精确清单
见 [`docs/legal/notices/`](docs/legal/notices/)。本项目的版权与归属信息见
[`NOTICE`](NOTICE)。
