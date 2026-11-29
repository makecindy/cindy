# 与其他产品对比

[English](comparison.md)

核对日期：**2026-11-29**。依据是各产品公开的 README 与官方文档（来源见文末）。这些
产品更新很快，如有过时之处，欢迎提 issue 或 PR。

## 一句话版本

- **Codex、Claude Code 是 Agent Harness，Cindy 是运行它们的 AI Agent。** Cindy 自动装好并运行
  Claude Code、Codex 和 Pi，用你已经付费的订阅，再补上并行团队、PR 跟进、手机访问、
  聊天渠道、自动化和记忆。选 Cindy 不等于放弃 Codex 或 Claude Code。
- **T3 Code** 是编程 Agent 的开源控制台。Cindy 覆盖同样的编程流程，另外在没有现成
  订阅时也能用，并且能做编程以外的工作。
- **Orca**（Stably 出品）是带 Bot 的开源 Agent IDE。Cindy 有相当的并行团队与 PR 跟进
  能力，另外提供手机上的完整远程桌面、多台电脑间共享模型供应商、国内办公聊天渠道、
  内置模型服务和中国大陆版。

> 同名提醒：本仓库里 Cindy 自己的多 Agent 组件内部代号也叫 **Orca**（例如
> `docs/dev-rules/orca-team-architecture.md` 和 `cindy_orca` 工具）。它是 Cindy 的一部分，
> 与 Stably 的 Orca 无关。

## 并排对比

「未见文档」表示我们在该产品的公开文档里没找到，不代表一定没有。

| | Cindy | T3 Code | Orca（Stably） | Codex（OpenAI） |
| --- | --- | --- | --- | --- |
| **开源** | 桌面和移动客户端，Apache-2.0 | MIT | MIT | CLI 为 Apache-2.0；桌面应用并入 ChatGPT 应用 |
| **Agent Harness** | 自动装好 Claude Code、Codex、Pi，另可接 ACP 插件引擎；任务中途可切换引擎并交接 | Claude Code、Codex、Cursor、OpenCode、Pi 等；ACP Agent | 30 多种 CLI Agent | Codex |
| **没有自己的订阅也能用模型** | 可以：Cindy 模型服务，或本地模型（Cindy 可帮你装好 Ollama 或 llama.cpp，也能用 LM Studio） | 使用你安装的各 Agent 自己的账号 | 自带 | ChatGPT 订阅或 API key；CLI 可用本地模型 |
| **调用另一台电脑上的模型供应商** | 可以 | 未见文档 | 未见文档 | 未见文档 |
| **多个 Agent 在 Git worktree 里并行** | 可以。主 Agent 加多个 Worker，各有独立 worktree；可混用引擎；有审阅和测试角色；Worker 可在其他电脑或 SSH 主机上 | 可以。每个线程独立 worktree；`delegate_task` 子 Agent | 可以。协调者加多个各自独立工作区的 Worker | 可以。并行线程、worktree、子 Agent |
| **PR 跟进**（CI、评审意见、冲突） | 可以，支持 GitHub 和 GitLab | 可以（watch PR） | 可以 | GitHub 上用 `@codex` 审阅和修复；CI 自动修复 Action |
| **手机** | iOS 与安卓：接着做任务、浏览文件、发起目标，**完整远程桌面**操作电脑 | iOS 与安卓：线程与审批 | 配套应用：通知与回复 | ChatGPT 手机应用内（预览）：线程、审批、Diff |
| **Computer Use** | 桌面应用、内置浏览器或你自己的 Chrome、安卓设备 | 内置浏览器、模拟器 | 桌面应用与浏览器 | macOS 与 Windows |
| **聊天渠道** | 微信、飞书/Lark、钉钉、企业微信、Slack、Telegram、Discord | 未见文档 | Slack、Linear、GitHub | Slack、Linear、GitHub |
| **自动化** | Cron、定时间隔与 Webhook；长期目标 | 定时与 Webhook（Labs） | 定时与触发器 | 定时任务 |
| **记忆与伙伴** | 持久记忆；伙伴有自己的角色、Skill 和日常工作 | 未见文档 | Bot 记忆文件 | Memories |
| **中国大陆** | 独立的中国大陆版（cindy.cn） | 未见文档 | 未见文档 | 未见文档 |
| **价格** | 客户端免费；模型服务可选付费 | 免费 | 免费 | 包含在 ChatGPT 订阅中 |

## Cindy 还能做什么

- **文档与媒体：** 生成 Word、PPT、Excel，生成图片和视频，支持语音输入与实时语音对话。
- **回答：** 图表、表格和交互控件直接显示在对话里，桌面和手机都支持。
- **扩展：** Skill 与 SkillHub、沙箱运行的 `.cindy` 插件、自定义 MCP 服务器和 MCP Apps。
- **从其他工具迁移：** 可以从 Hermes、OpenClaw 导入伙伴。

## 怎么选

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
- Cindy：本仓库，见 [README](../README.zh-CN.md) 与[团队架构](dev-rules/orca-team-architecture.md)。
