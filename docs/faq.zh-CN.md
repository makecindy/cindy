# Cindy 常见问题

[English](faq.md)

这里回答常见问题，也包括 Cindy 和其他工具的对比。对比部分的核对日期是
**2026-11-29**，依据各产品公开的 README 与官方文档（来源见文末）。这些产品更新很快，
如有过时之处，欢迎提 issue 或 PR。

## Cindy 是什么？

一个免费、开源（Apache-2.0）的 AI Agent，电脑和手机都能用。在电脑上开始，在手机上
接着干，需要时用内置远程桌面接管整个屏幕；活干到一半，可以从 Claude Code 换到 Codex
或 Pi 接着做，用已有的订阅、自己的 API key、本地模型或 Cindy 模型服务都可以。她还能
带多个 Agent 并行开发、跟进 PR、操作电脑和浏览器、从聊天软件接活、跑自动化、保留记忆。
见
[一眼看懂 Cindy](../README.zh-CN.md#一眼看懂-cindy)。

## Cindy 和 Codex、Claude Code 有什么不同？

Codex、Claude Code 是 Agent Harness，Cindy 是运行它们的 AI Agent，所以选 Cindy 不等于
放弃它们。用你已有的订阅登录，保留它们原生的 Agent 工作方式。在此之外，你还能用上
并行团队、PR 跟进、手机访问、聊天渠道、自动化，记忆和 Skill 也在所有 Harness 之间
共享。同一个项目里可以都用，任务中途也能切换 Harness，新的 Harness 会拿到交接摘要。

## Cindy 和 T3 Code 有什么不同？

两者都是开源应用，都能在桌面和手机上驱动编程 Agent，支持 worktree 和 PR 跟进。
Cindy 另外还能：

- 在没有现成订阅时直接用，走 Cindy 模型服务或本地模型；
- 做编程以外的工作：操作桌面应用、你自己的 Chrome、Office 文档、图片和视频；
- 从微信、飞书、钉钉、企业微信、Slack、Telegram、Discord 接收任务；
- 在手机上用完整的远程桌面操作电脑。

## Cindy 和 Orca 有什么不同？

两者都支持主 Agent 协调多个 Agent 并行工作，也支持独立 worktree 和 PR 跟进。
Cindy 另外提供：

- 手机上的完整远程桌面；
- 调用你另一台电脑上配置好的模型供应商；
- 微信、飞书、钉钉、企业微信等国内办公聊天渠道，同时支持 Slack、Telegram、Discord；
- 内置模型服务；
- 中国版。

> 同名提醒：本仓库里 Cindy 自己的多 Agent 组件内部代号也叫 **Orca**（例如
> `docs/dev-rules/orca-team-architecture.md` 和 `cindy_orca` 工具）。它是 Cindy 的一部分，
> 与 Stably 的 Orca 无关。

## 能让多个 Agent 并行写代码，并跟进 PR 吗？

可以。主 Agent 先规划，把工作拆给多个 Worker 并行开发，再交给独立的审阅者。
本机 Worker 默认使用主任务的工作目录。需要隔离改动时，可以让 Cindy 为本机 Worker
分别创建独立 Git worktree，或在桌面端创建时勾选「为 Worker 新建 worktree」。

每个角色可以用不同的 Harness 和模型，Worker 也能跑在你的其他电脑或 SSH 主机上。
PR 开出后，Cindy 可以在后台跟进 GitHub 或 GitLab 上的 PR：
修复失败的检查、处理评审意见、解决合并冲突。

## 能从聊天软件给 Cindy 派活吗？

可以，支持微信、飞书/Lark、钉钉、企业微信、Slack、Telegram 和 Discord。任务在你的
电脑上执行，结果回到同一个对话里。

## 需要订阅才能用吗？

不需要。客户端免费。可以用已有的 Claude、ChatGPT/Codex 订阅，自己的 API key，本地
模型，或 Cindy 模型服务。各供应商的额度和计费规则照常适用。

## Cindy 用的是我本机装的 Claude Code 和 Codex 吗？

Cindy 运行自带的 Claude Code、Codex 和 Pi，不依赖你 PATH 里的版本，但会沿用你已有的
配置：

- **Claude Code** 会读取你的 `~/.claude` 设置、`CLAUDE.md`、hooks、commands 和 MCP
  服务器，并继续使用你已有的 Claude 订阅登录。
- **Codex** 会带上 `~/.codex` 里的 Skill、全局 `AGENTS.md` 和插件，也可以用本机的
  Codex 账号登录。
- **中转和自定义 Base URL** 如果是通过环境变量设置的（比如 cc-switch），不会自动生效。
  可以在 **设置 → 模型供应商**，在添加向导的「检测到本机服务」里导入（支持 cc-switch、Claude Code、
  Codex、OpenCode 等），或手动添加自定义端点。
- **已有记录**：Claude Code 和 Codex 的历史记录可以在 **设置 → 任务导入** 中导入，
  并在 Cindy 里接着做。若分组显示「目录状态尚未确认」，点「重新扫描」。确认目录可读后，
  「仅选目录仍在的」会选中该组的任务。空首页和首次引导会列出目录已确认的项目任务，以及无需项目目录的对话。
  同一台电脑上装过另一个版本（国际版或中国版）时，它用 Codex 和内置引擎跑过的任务与对话也会列出来；
  它用 Claude Code 跑过的任务在右上角「已隐藏」里勾选「Cindy 自己运行过的任务」后可见。只读取本机记录，两个版本的账号仍不互通。
  同一版本里用另一个身份（个人或企业）跑过的任务与对话，也在勾选「Cindy 自己运行过的任务」后可见；导入的是独立的一份，
  原身份下的任务不受影响，其中 Codex 任务只带入对话内容。
- **插件引擎里的原会话**：已安装并启用的插件引擎如果提供会话列表，可以在 **设置 → 任务导入** 下方展开它，
  选「打开原会话」接着聊。这和导入不同：在 Cindy 中继续对话会写回原引擎会话。只在展开或刷新时读取，
  列出的是该引擎默认账号下的会话。引擎没有提供历史记录时，之前的消息在 Cindy 里看不到，但仍可继续；
  引擎只提供列表时不能打开。以前导入过的副本保持独立，不会改为写回原会话。

## 为什么手机看不到我的电脑？

Cindy 有国际版（cindy.app）和中国版（cindy.cn）两个版本，账号和数据不互通。手机和电脑
要用同一个版本、登录同一个账号，并在电脑上允许设备控制；远程桌面还要单独打开，macOS 上
还需要屏幕录制和辅助功能权限。用哪个版本取决于你装的是哪个安装包，设置里没有切换开关。
如果手机扫了另一个版本电脑上显示的登录二维码，手机会提示切换到那个版本。

## Cindy 只给开发者用吗？

不是。写代码的同一个 Agent，也能查资料、改文档、操作应用、跑日常例行工作；伙伴可以
担任代码审阅、资料研究、项目跟进等角色。

## 并排对比

「未见文档」表示我们在该产品的公开文档里没找到，不代表一定没有。

| | Cindy | T3 Code | Orca（Stably） | Codex（OpenAI） |
| --- | --- | --- | --- | --- |
| **开源** | 桌面和移动客户端，Apache-2.0 | MIT | MIT | CLI 为 Apache-2.0；桌面应用并入 ChatGPT 应用 |
| **Agent Harness** | 自动装好 Claude Code、Codex、Pi，另可接 ACP 插件引擎；任务中途可切换引擎并交接 | Claude Code、Codex、Cursor、OpenCode、Pi 等；ACP Agent | 30 多种 CLI Agent | Codex |
| **没有自己的订阅也能用模型** | 可以：Cindy 模型服务，或本地模型（Cindy 可帮你装好 Ollama 或 llama.cpp，也能用 LM Studio） | 使用你安装的各 Agent 自己的账号 | 自带 | ChatGPT 订阅或 API key；CLI 可用本地模型 |
| **调用另一台电脑上的模型供应商** | 可以 | 未见文档 | 未见文档 | 未见文档 |
| **多个 Agent 在 Git worktree 里并行** | 可以。主 Agent 加多个 Worker，可为本机 Worker 分别新建 worktree；可混用引擎；有审阅和测试角色；Worker 可在其他电脑或 SSH 主机上 | 可以。每个线程独立 worktree；`delegate_task` 子 Agent | 可以。协调者加多个各自独立工作区的 Worker | 可以。并行线程、worktree、子 Agent |
| **PR 跟进**（CI、评审意见、冲突） | 可以，支持 GitHub 和 GitLab | 可以（watch PR） | 可以 | GitHub 上用 `@codex` 审阅和修复；CI 自动修复 Action |
| **手机** | iOS 与安卓：接着做任务、浏览文件、发起目标，**完整远程桌面**操作电脑 | iOS 与安卓：线程与审批 | 配套应用：通知与回复 | ChatGPT 手机应用内（预览）：线程、审批、Diff |
| **Computer Use** | 桌面应用、内置浏览器或你自己的 Chrome、安卓设备 | 内置浏览器、模拟器 | 桌面应用与浏览器 | macOS 与 Windows |
| **聊天渠道** | 微信、飞书/Lark、钉钉、企业微信、Slack、Telegram、Discord | 未见文档 | Slack、Linear、GitHub | Slack、Linear、GitHub |
| **自动化** | Cron、定时间隔与 Webhook；长期目标 | 定时与 Webhook（Labs） | 定时与触发器 | 定时任务 |
| **记忆与伙伴** | 持久记忆；伙伴有自己的角色、Skill 和日常工作 | 未见文档 | Bot 记忆文件 | Memories |
| **中国版** | 有（cindy.cn） | 未见文档 | 未见文档 | 未见文档 |
| **价格** | 客户端免费；模型服务可选付费 | 免费 | 免费 | 包含在 ChatGPT 订阅中 |

## Cindy 还能做什么

- **文档与媒体：** 生成 Word、PPT、Excel，生成图片和视频，支持语音输入与实时语音对话。
- **回答：** 图表、表格和交互控件直接显示在对话里，桌面和手机都支持。
- **扩展：** Skill 与 SkillHub、沙箱运行的 `.cindy` 插件、自定义 MCP 服务器和 交互视图。
- **从其他工具迁移：** 可以从 Hermes、OpenClaw 导入伙伴。

## 该怎么选？

- **选 Cindy**：想要一个免费开源的应用，在桌面、手机和聊天软件里同时处理编程和日常
  工作；尤其适合有多台电脑、想不买订阅先用起来，或日常在微信、飞书、钉钉里工作的人。
- **单独用 Codex 或 Claude Code**：如果只需要一个终端里的 Agent，就够了。在 Cindy 里
  用的还是同一个 Agent，只是多了其余能力。
- **T3 Code 或 Orca**：如果你需要 Cindy 还没接入的某个 CLI Agent，它们支持的第三方
  编程 Agent 更多。

## 来源

- T3 Code：<https://github.com/pingdotgg/t3code>、<https://t3.codes>、
  [source control](https://github.com/pingdotgg/t3code/blob/main/docs/user/source-control.md)、
  [subagents](https://github.com/pingdotgg/t3code/blob/main/docs/user/subagents.md)、
  [workflows](https://github.com/pingdotgg/t3code/blob/main/docs/user/workflows.md)
- Orca：<https://github.com/stablyai/orca>、
  [App Store](https://apps.apple.com/us/app/orca-ide/id6766130217)
- Codex：<https://github.com/openai/codex>、<https://learn.chatgpt.com/docs/features>、
  <https://learn.chatgpt.com/docs/pricing>、
  [移动端](https://openai.com/index/work-with-codex-from-anywhere/)、
  [GitHub 集成](https://developers.openai.com/codex/integrations/github)
- Cindy：本仓库，见 [README](../README.zh-CN.md)。
