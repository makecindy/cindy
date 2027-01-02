---
title: "接入模型"
description: "用 Cindy AI、订阅账号、API Key 或本机服务发出第一条消息。"
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/components/new-chat/SessionModelQuota.tsx"
  - "apps/desktop/src/renderer/components/new-chat/ModelSelector.tsx"
  - "apps/desktop/src/renderer/components/new-chat/UnifiedModelPanel.tsx"
  - "apps/desktop/src/renderer/components/new-chat/ByokGroupQuota.tsx"
  - "apps/desktop/src/renderer/components/new-chat/useByokGroupQuota.ts"
  - "apps/desktop/src/renderer/components/settings/AddProviderWizard.tsx"
  - "apps/desktop/src/main/maker-host/pi-google-ai-ultra.desktop.ts"
  - "apps/desktop/src/main/maker-host/pi-host.ts"
  - "apps/desktop/src/main/maker-host/pi-native-catalog.ts"
  - "apps/desktop/src/main/maker-host/model-plane/localCatalogOverrides.ts"
  - "packages/maker-core/src/agents/pi/index.ts"
  - "apps/desktop/src/renderer/components/settings/ProviderConnectionDialog.tsx"
  - "packages/model-providers/src/providerPresetOAuth.ts"
  - "apps/desktop/src/main/local-model-runtime/localConnectDetect.ts"
  - "apps/desktop/src/renderer/components/settings/ProvidersSection.tsx"
  - "apps/desktop/src/renderer/components/settings/OwnRemoteProviders.tsx"
  - "apps/desktop/src/renderer/components/settings/ReadOnlyProviderModels.tsx"
  - "apps/desktop/src/renderer/components/settings/SubscriptionAccountsSection.tsx"
  - "apps/desktop/src/renderer/components/settings/subscriptionAccountErrors.ts"
  - "apps/desktop/src/renderer/components/settings/ExistingSubscriptionLogins.tsx"
  - "apps/desktop/src/main/subscription-accounts/"
  - "apps/desktop/src/main/maker-ipc/agent-input-coordinator.ts"
  - "apps/desktop/src/main/maker-ipc/makerSendTransaction.ts"
  - "apps/desktop/src/main/plugin-engine-accounts/runtime.ts"
  - "apps/desktop/src/main/plugin-engine-accounts/agent.ts"
  - "apps/desktop/src/renderer/i18n/locales/en/common.json"
  - "apps/desktop/src/renderer/i18n/locales/zh-CN/common.json"
  - "packages/maker-core/src/agents/codex/env-builder.ts"
  - "packages/maker-core/src/agents/codex/index.ts"
  - "apps/desktop/src/main/maker-host/auth-adapters.ts"
  - "apps/desktop/src/main/maker-host/codex-global-rules.ts"
  - "apps/desktop/src/renderer/components/settings/SettingsView.tsx"
  - "apps/desktop/src/renderer/components/settings/UserPromptSection.tsx"
  - "apps/desktop/src/renderer/components/settings/PersonalizationDetails.settings-search.ts"
  - "apps/desktop/src/renderer/components/settings/usage/YearRecapButton.tsx"
  - "apps/desktop/src/renderer/components/settings/usage/recapStory.ts"
  - "apps/desktop/src/renderer/assets/recapStoryArt.ts"
  - "apps/desktop/src/renderer/assets/recapCharts.ts"
  - "apps/desktop/src/main/usage/recapProviderYears.ts"
  - "packages/maker-shared/src/recapConnections.ts"
  - "packages/maker-shared/src/recapInvitation.ts"
  - "apps/mobile/src/recap/RecapTicket.tsx"
verified: 2026-12-31
verifiedRevision: 2bb40f5e5674cda18a1cfd6fa954832faaeeef2d
---

打开 **设置 → 模型供应商**，选择你已经有权限使用的来源。

- **Cindy AI**：登录 Cindy 后查看该连接的状态、可用模型和余额。企业账号可用的模型取决于组织开通的服务。
- **已有订阅**：点 **添加供应商**，在 **订阅账号** 中选择服务，依提示在浏览器登录或输入一次性设备码。授权后回到 Cindy 选择模型。
- **API Key**：在 **添加供应商** 中搜索服务名称，把供应商签发的密钥填入连接表单，选择账号可用的模型并保存。
- **本机或自托管服务**：先启动模型服务并加载模型。在向导里选择检测到的服务，或点 **没找到？添加自定义**，填写服务实际提供的接口地址和模型 ID。

回到新任务，用模型选择器选择刚连接的模型，发送「回复一个‘好’」。如果连接已保存但模型未出现，检查它是否已启用，以及当前任务选择的引擎是否支持该模型。[模型错误排查](/docs/zh-cn/troubleshooting/overview/)

要查看同账号另一台电脑上的最新模型，在 **设置 → 模型供应商** 中选择那台电脑的供应商，再到 **可用的模型** 区域点 **刷新模型列表**。如果刷新失败，点提示里的 **重试**。

如果添加或刷新 Google Vertex AI 连接时无法获取模型列表，请检查 API Key 和权限。即使对话可用，密钥也可能没有列出模型的权限。你可以在添加或编辑连接时手动填写模型 ID。

## 限制自建 vLLM 模型的思考长度

如果模型用完输出额度却没有返回正文，先确认服务支持 `thinking_token_budget`。不支持时，服务可能拒绝请求。此设置适用于 Pi 通过 Chat Completions 使用的自定义模型。即使模型没有声明推理档位，或你把推理强度设为「不指定」，Pi 也会发送你设置的预算。明确不支持推理的模型除外。

退出 Cindy，在当前账号数据目录的 `model-catalog-overrides.json` 中找到 `patches` 下的 `供应商 ID:模型 ID`。在该条目的 `perAgent.pi` 中加入 `"thinkingTokenBudget": 8192`，保留其他设置。供应商 ID 使用连接的内部 ID，需要 URL 编码。模型 ID 保留原文。新文件示例如下。

```json
{
  "version": 1,
  "patches": {
    "local-reasoner:qwen/test": {
      "perAgent": { "pi": { "thinkingTokenBudget": 8192 } }
    }
  }
}
```

保存后重启 Cindy。各推理档位共用这个正整数上限。输出空间不足时，Pi 会缩小预算，为正文预留 1024 个 token。输出上限不超过 1024 时省略预算。删除 `thinkingTokenBudget` 后重启即可恢复默认行为，通用自定义连接默认不发送预算，vLLM 预设按档位自动计算。

## 在电脑上查看伙伴当前账号的剩余额度

打开伙伴对话，查看输入框里模型名旁的百分比。它表示当前会话所用 OpenAI 或 Claude 订阅账号的可用额度。切换来源后，等新账号确认再看读数。

有多个额度周期时，通常显示周额度。如果短周期额度已经用完，会显示 0%。打开模型选择器可以核对来源。账号未确认或没有可用读数时，模型名旁不显示百分比。

## 在电脑上查看企业模型组额度

登录企业账号，在新任务里打开模型选择器，点击模型旁的剩余额度或用尽提示。详情会列出你的已用金额、上限、剩余额度和可用的重置时间。

企业里的 Cindy AI 模型和企业自带密钥（BYOK）模型都支持查看额度，包括只能通过插件使用的模型。如果模型还需申请、可通过不限额组使用，或使用的是你的个人 API Key，模型旁不会显示企业组额度。

同一模型同时受日限额和月限额约束时，列表显示较小的余额，并标明是今日还是本月。点击可查看两个周期的明细。两项额度都用尽时，列表优先提示较晚重置的一项。两项都有余额后才能继续使用该模型。

## 为什么没看到年度回顾卡片？

每年 12 月 15 日至次年 1 月 7 日，桌面端新任务页和手机首页会向当年累计使用满 7 天的用户显示邀请。只统计回顾年度内产生过 Token 用量的日期，无需连续，同一天使用多台电脑只算一天。

只用过一天也能在 **设置 → 用量历史** 手动查看年度回顾。看过回顾或关掉卡片后，仍可从这里打开。

## 年度回顾里的订阅账号为什么比预期少？

打开 **设置 → 用量历史**，选择要查看的电脑或 **所有设备**，点相应年份的 **年度回顾**，查看 **我的工作台**。

- **年内使用的供应商** 根据所选年份保留下来的用量记录统计。记录里无法确认来源时，Cindy 不会根据模型名猜测供应商。
- **当前已连接** 统计打开回顾时能读取的连接。同一订阅账号登录多台电脑只计一次，同一供应商下可区分的多个账号分别计数。这里也包括 xAI 和通过 Antigravity 连接的 Google Gemini 账号。仅通过 API Key 连接的供应商不增加订阅账号数。

如果看到 **数据不完整**，先让相关电脑上线，确认 Cindy 可以访问它们，再重新打开回顾。旧版电脑或早期记录可能缺少供应商信息。回顾图片和视频只展示统计数字，不显示账号身份。

## 怎么看各模型的用量增长？

在年度回顾的 **每日模型前三** 或 **近 7 天模型前三** 里，沿曲线拖动就能查看选定日期的排名。每个点表示该模型当天或截至当天近 7 天的 Token 用量。所有模型共用从零开始的固定刻度。点 **明细** 可查看准确数量和同期占比。

例如，某个模型从 400 万涨到 800 万 Token，即使它的占比从 80% 降到 40%，曲线仍会上升到原来高度的两倍。

## 断网后，Antigravity 账号暂时不可用

在执行任务的电脑上打开 **设置 → 模型供应商 → Antigravity**。如果账号旁有 **重试**，点它重新读取登录状态。查询超时或读不到邮箱时，先检查网络，无需先退出 Google 账号。

如果任务已在等待网络恢复，Cindy 会在恢复时复查需要核对的账号。确认是原账号后，任务才能继续。如果任务已停下，回到任务点 **重试**。若显示的邮箱与原账号不同，请先核对绑定，再决定是否切换。

## Codex 断线后，怎样继续发送排队中的消息？

如果只是暂时连不上账号服务，已有任务中正在等待重试的消息会留在原来的来源，恢复连接后自动发出，不会自动换到其他来源。

如果 Cindy 无法确认原来的 Codex 订阅账号，消息会留在队列中。要沿用这个账号，请在执行任务的电脑上打开 **设置 → 模型供应商 → OpenAI**，确认原账号已登录，再回到任务点 **重试**。

要换个来源继续，请在原任务中选择其他供应商、供应电脑或引擎，再点 **重试**。切换生效后，Cindy 会用新来源发送你排队的消息。只调整同一来源的模型或推理强度，仍需核对原账号。无需重复发送同一条消息。

## 在本机连接 OpenAI 订阅时遇到问题

- **Codex 组件不可用**：重启 Cindy，再到 **设置 → 模型供应商 → OpenAI** 重试。
- **未能确认 ChatGPT 登录状态**：核对 Codex 是否使用目标 ChatGPT 账号登录。仅配置 API Key 不能确认 ChatGPT 登录；这条提示也不代表订阅已过期。
- **Codex 正在使用 API Key**：请改用 ChatGPT 登录 Codex，或选择**登录另一个账号**来使用独立配置。
- **Codex 配置或账号请求错误**：检查 Codex 配置和 ChatGPT 登录状态后重试。如果 Codex 进程退出了，请重启 Cindy 后重试。
- **无法连接账号服务**：检查网络连接后重试。

## 复用已有的 Codex 登录

如果这台电脑的 Codex 已经登录，可以打开 **设置 → 模型供应商**，在供应商列表中先选择 **OpenAI**，再打开订阅账号添加按钮旁的 **更多添加方式**，选择 **连接已有登录…**。连接前先核对弹窗中的账号和目录。若要使用其他配置目录，先点 **选择其他目录…**，再核对选出的账号和目录；确认是目标账号后才点 **连接**，连接后弹窗会关闭。

这会让 Cindy 与终端共用所选账号的配置，不是只复制一次登录凭据。在没有单独历史目录的执行路径中，Cindy 创建的任务可能写入同一个 Codex 历史目录，并出现在原生 Codex 的最近会话（Recents）中。任务的工作目录与历史存储目录不同；使用远程工作区或换一个项目目录，并不保证历史隔离。

如果发现任务出现在原生 Recents 中：

1. 先核对订阅账号的接入方式，区分手动连接已有登录与升级后沿用的账号；无法确认时如实说明，不仅凭账号名判断。
2. 用一条不含敏感内容的新任务检查新增写入。若该任务出现在原生 Codex Recents 中，可以确认新增历史仍在共用；未出现则不能证明已隔离：存在多个订阅账号时，Cindy 可能按账号池策略将任务分配给其他账号。连接已有登录只是将其加入账号池，不会强制新任务使用该账号。
3. 若希望复用登录但隔离历史，请在反馈中说明这一需求。不要为清除 Recents 手动删除或搬移 Codex 状态库、会话文件或整个配置目录，以免影响原生任务和旧会话恢复。

反馈只需包含 Cindy 版本、接入经过和新任务是否可见；无需提交凭据、完整目录或会话正文。

## 切换 OpenAI 订阅账号后，为什么 Codex 没有沿用个人规则？

本机 Codex 任务可以同时使用项目规则和账号目录中的个人规则。切换账号后，即使项目里的 `AGENTS.md` 仍然生效，也要单独核对个人规则。

- **Cindy 创建的独立订阅账号**使用各自的配置目录（如 `~/.codex-cindy-…`）。这类目录不会自动同步 `~/.codex/AGENTS.md`。只给某个账号使用的规则，可以在确认该账号实际使用的目录后，维护其中的 `AGENTS.md`。
- **连接已有登录**时，个人规则来自连接时选定的 Codex 目录。如果 Cindy 使用独立的历史目录，会从所选目录准备规则副本。请在源目录维护规则，已有的自管文件会保留。

如果想在 Cindy 内的多个账号间沿用同一条偏好，打开 **设置 → 个性化**，找到 **自定义提示词**，输入偏好并点 **保存**。这项设置也适用于 Cindy 内的 Claude 会话。新建一个本机 Codex 任务验证效果，例如先设置“回答开头用一句话概括结论”，再提出一个普通问题。

若结果与预期不符，核对这次任务实际使用的账号，并检查对应目录中是否另有 `AGENTS.override.md`。反馈时只需说明账号接入方式和相关文件是否存在，省略完整路径、规则正文和登录凭据。

## 在 Pi 中使用 Google AI Ultra

在 **设置 → 模型供应商** 中点 **添加供应商**，选择 **Google AI Ultra (Pi)**。如果 Cindy 检测到本机 Pi 已有 Ultra 登录，点 **使用本机 Pi 登录**。否则点 **登录**，在浏览器完成 Google 授权。新建 Pi 任务后即可选择 Ultra 订阅模型。

Google AI Ultra 依赖 Pi 的本机登录。如果跨电脑调用或通过 SSH 启动任务时提示无法使用此供应商，请换用其他供应商，或在已登录的电脑上新建本机 Pi 任务。

Cindy 从 `PI_CODING_AGENT_DIR` 指定的 Pi 目录读取 Ultra 登录，默认目录为 `~/.pi/agent`。导入后，Cindy 会为当前用户保存一份独立副本，供 Cindy 的 Pi 运行时自行刷新。授权失效或在命令行切换账号后，可以重新打开连接页并导入目标账号。
