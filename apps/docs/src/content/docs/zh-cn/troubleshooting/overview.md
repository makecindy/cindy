---
title: "按报错查找解决办法"
description: "复制错误代码，检查模型或设备，再收集诊断信息。"
sidebar:
  order: 1
sources:
  - "apps/desktop/src/renderer/components/login/LoginPage.tsx"
  - "apps/desktop/src/main/bootstrap-electron.ts"
  - "apps/desktop/src/renderer/features/device-link/refreshRemoteSessions.ts"
  - "apps/desktop/src/renderer/features/cc-agent/CCAgentSidebarUpper.tsx"
  - "apps/remote-daemon/src/edge/daemonServer.ts"
  - "packages/lizi-mcps/src/xdt-helper/host_diagnostics.ts"
  - "apps/desktop/src/renderer/components/log-support/StartupRecoveryDialogs.tsx"
  - "apps/desktop/src/main/startup-diagnostics.ts"
  - "apps/desktop/src/renderer/components/settings/McpServersSection.tsx"
  - "apps/desktop/src/main/remote-agent/controller/service.ts"
  - "apps/desktop/src/main/remote-agent/host/groupRelayLimits.ts"
  - "apps/desktop/src/shared/remoteAgentLimits.ts"
  - "apps/mobile/src/session/agentErrorI18n.ts"
  - "apps/desktop/src/main/remote-agent/host/runHost.ts"
  - "apps/desktop/src/main/remote-agent/controller/proxyHandle.ts"
  - "apps/desktop/src/main/remote-agent/controller/startRemote.ts"
  - "apps/desktop/src/main/maker-ipc/chatServerAgentTools.ts"
  - "packages/lizi-mcps/src/xdt-helper/groups.ts"
  - "apps/desktop/src/renderer/components/new-chat/ModelSelector.tsx"
  - "apps/desktop/src/renderer/lib/catalogRecovery.ts"
  - "apps/desktop/src/renderer/features/cc-agent/CCAgentSidebarUpper.tsx"
  - "apps/desktop/src/renderer/features/cc-agent/sidebar/RemoteTaskReadDetails.tsx"
  - "apps/desktop/src/renderer/features/device-link/remoteTaskReads.ts"
  - "apps/desktop/src/renderer/components/chat/ErrorBanner.tsx"
  - "apps/desktop/src/main/maker-ipc/companionRequestTooLargeRecovery.ts"
  - "packages/maker-shared/src/contextOverflowError.ts"
  - "apps/desktop/src/renderer/components/chat/errorReasonI18n.ts"
  - "apps/desktop/src/renderer/components/settings/AboutSection.tsx"
  - "apps/desktop/src/renderer/components/settings/AddProviderWizard.tsx"
  - "apps/desktop/src/main/remote-ssh/connect-failure.ts"
  - "apps/desktop/src/main/maker-ipc/botCompactRuntimeRefresh.ts"
  - "apps/desktop/src/renderer/features/bots/BotGroupRuntimeFailureNotice.tsx"
  - "apps/mobile/src/session/BotGroupRuntimeFailureNotice.tsx"
  - "apps/mobile/src/session/InlineQueueSection.tsx"
  - "apps/mobile/src/session/inputProjectionError.ts"
  - "apps/desktop/src/renderer/features/bots/BotHomeComputerSetting.tsx"
  - "apps/desktop/src/renderer/features/bots/CompanionShadowBanner.tsx"
  - "apps/desktop/src/renderer/features/bots/CloudCompanionOfflineView.tsx"
  - "apps/desktop/src/main/companion-cloud/runtime.ts"
  - "apps/desktop/src/main/maker-ipc/contextOverflowRollover.ts"
verified: 2026-12-29
verifiedRevision: 02b3a2549530582f4da611e1c3deebbef7179afc
---

复制报错里的代码，用本站搜索或打开[错误代码速查](/docs/zh-cn/reference/errors/)。速查中的提示与当前仓库桌面版的文案一起更新。

- **本地数据暂时不可用。** 如果启动时提示另一个 Cindy 可能已无响应，请先退出占用本地数据的旧实例，再关闭提示框继续启动。如果已进入登录恢复页面，请在旧实例退出后点「重试」恢复原账号。未提示其他实例时，请稍后重试。也可以点「使用其他账号登录」。
- **任务启动时自定义 MCP 连接失败。** 在桌面设置中打开「外部工具」。遇到 HTTP 401，请检查凭据。如果该连接可使用 OAuth 且服务器要求 Bearer 授权，请检查 OAuth 令牌或重新登录。遇到 HTTP 5xx，请稍后重试。若提示连接失败，请检查网络和服务器地址。初始化成功后提示会消失。
- **桌面端读不到远程或共享模型**：打开任务输入框旁的模型选择器，选中原来的共享来源。连接恢复后，Cindy 会重新读取未加载成功的模型。暂时无法确认共享授权时，之前的模型名称可能仍然显示。你可以点 **重新读取模型**。对方电脑正忙时，新建任务可以直接发送：Cindy 会保留消息，读到模型后自动发出；最多等 2 分钟，期间可以取消。如果提示对方电脑离线，请等它上线。如果分享已移除，请换一个可用来源或请对方重新分享。
- **共享模型提示中继任务过多**。同一分享下，你的多台设备共用中继额度。如果提示同时运行的任务过多，可以结束暂时不用的任务。如果提示短时间内新建的任务过多，请稍后再试，已有任务可以继续使用。建议更新 Cindy，让新任务优先直连执行电脑。
- **切换主力电脑后提示本机没有可用的伙伴模型**。点击提示中的设置按钮，在**模型供应商 → 智能路由**中设置伙伴默认模型。Cindy 会自动重试。
- **任务因共享权限变更而中断**。先核对已经生成的文件、提交或发出的消息，避免重复操作。等共享恢复，或在原任务里切换到可用模型，再点错误提示中的 **重试**。使用智能模型或智能供应商时，如果消息还没送达对方电脑，Cindy 会自动换到其他可用来源；没有其他来源时会等对方恢复后再发送。
- **Codex 任务提示「这条消息可能已经执行」**。Cindy 已经把消息交给 Codex，但没有等到回音，所以不会自动再发，也不提供 **重试**。请先查看文件或提交有没有变化。需要再做一次时，复制原消息重新发送；原消息带附件时，附件需要重新添加。
- **Pi 或插件引擎启动时提示所选模型不可用**。如果桌面端显示 **换个模型**，点它为当前任务选择可用模型，再点 **重试** 发送队首的原消息。只打开选择器不会发送消息。
- 当 Codex 显示“本次请求超出可用预算。”时，可以等额度调整或重置后再试，也可以手动选择还有可用额度的模型连接。
- **Codex 提示当前账号无权访问此模型**。请核对任务所选的账号，向供应商确认该账号能否使用这个模型，或切换到有权限的模型后重试。仅凭 HTTP 403 无法判断模型是否下架。
- **Pi 伙伴读图后提示请求超过本机大小限制。** 在运行伙伴的电脑上打开原对话，点击 **压缩并恢复当前伙伴对话**。Cindy 会压缩上下文，必要时用文字进度重建上下文，保留伙伴身份和待发队列。如果仍提示超限，请精简当前消息或移除大附件后再试。
- **引擎无法读取对话中的文件或媒体**。先在运行任务的电脑上发送一条纯文字消息，例如「继续整理已完成的部分」。如果仍然报错，请新建任务，检查文件能否正常打开后再添加。
- **模型返回 400**：先在原任务中记下模型和来源。在模型连接设置核对服务地址、接口协议和模型 ID，然后在新任务里用一条纯文字消息重试。供应商返回的说明可以区分模型不支持某项输入和请求参数错误。
- **设备在线，但桌面端读不到远程任务**。在侧栏的任务读取失败提示中点击 **查看原因**，按设备查看读取结果、上次成功时间（如有）和排查建议。如果只提示超时，原因仍然未知。请检查两台电脑的网络，稍后再看。Cindy 成功读回任务列表后会提示已恢复。
- **手机找不到电脑**：核对账号和版本，检查电脑是否在线以及是否开启同账号设备控制。[手机连接步骤](/docs/zh-cn/devices/mobile/)
- **SSH 密钥代理不可用**：打开远端机器的 **管理密钥**，检查所选密钥对应的代理。[SSH 连接步骤](/docs/zh-cn/devices/ssh/)
- **`LAZY_CREATE_FAILED`**：任务会话启动失败。查看代码后面更具体的报错；如果提示账号额度受限，先检查该账号的可用额度，或选择其他可用连接后重试。手机提示「Pi 恢复任务超时。消息未发送，仍在队列」时，点 **重试发送** 可重试队首的原消息，无需重新输入。

在支持群头像的云端群聊中，群主或管理员可以引用一张图片，或选定刚生成的图片，告诉群助手或自己的伙伴“把这张设为群头像”。如果在 macOS 灵动岛收到提醒，点「查看」回到会话。核对居中裁剪的预览后，选择允许本次更换。任务页的 Work Louder 批准键和提交键也要等预览加载完成才能确认。取消或超时会保留原头像。其他成员的伙伴不能代你操作，旧本地群也不支持这个功能。

群自带的 Cindy 提示「当前没有可用模型」时，请发起请求的成员打开群设置，确认自己为群助手选择的**执行电脑**。在那台电脑的**新建任务**中选择可用模型或智能路由，然后在新话题里 @ 群助手验证。已有话题可能沿用原任务。若报错的是受邀伙伴，请其所属成员在伙伴设置中检查模型。

让伙伴在群里发消息并 @ 另一位伙伴时，“已发送”只表示群消息已发出。如果回执提示无法确认对方是否开始处理，请先在群里找到原消息，查看回复或失败提示。暂时没有回复时，先别重复发送。

在群里 @ 自己的伙伴后，如果它没能回复，请在运行该伙伴的电脑上点开原消息旁的失败提示。若提示模型不支持所选推理强度，在**伙伴设置**中重新选择模型或推理强度。如果为这个群单独选过模型，请改在**本群运行设置**中调整。保存后，在原话题再次 @ 这位伙伴。

群里点名的伙伴如果达到远程任务上限，点开原消息旁该伙伴的失败提示即可查看原因。请伙伴的所属成员归档暂时不用的远程任务，腾出名额后再点名。

## 设备在线但读取任务失败

「在线」反映设备列表最近一次收到的状态，「直连」说明连接路径。即使两者都显示正常，任务列表仍可能是上次加载的内容。

1. 在控制端记下失败时间、目标设备和两端 **设置 → 关于** 里的版本。核对 **设置 → 远程连接** 中的设备和链路状态。对端暂时无法查看的项目先记为未知。
2. 如果提示「这台电脑上的 Cindy 没有运行，请在那台电脑上打开。」，在目标电脑上打开 Cindy 即可。没有这条提示时，在目标电脑上确认 Cindy 主程序是否运行或正在升级。Windows 托盘里的 [Cindy Remote Desktop](/docs/zh-cn/devices/remote-desktop/) 可以独立待命，普通任务读取仍需主程序响应。重启或关闭远程桌面会中断当前远桌会话，请先确认影响再决定是否操作。
3. 从控制端 **设置 → 关于 → 日志目录** 开始，按同一设备和时间核对任务读取与连接记录。若该次读取报 `CINDY_UPSTREAM_DISCONNECTED`，待命服务与主程序的连接已断开。若报 `CINDY_APP_UPGRADING`，主程序正在升级。仅凭超时无法确定原因。
4. 主程序接入后，再从控制端读取该设备的任务，以新一次读取成功确认恢复。设备转离线、横幅消失或重启后状态变化都不足以确认恢复或定位原因。

请 AI 协助时，`list_machines` 可核对设备响应状态，并区分「应用未运行」和普通连不上。有权限时，`read_host_logs` 可读取本机或同账号在线电脑的脱敏主日志尾部，不含独立待命服务的完整记录。分享前只保留相关时段的错误码和时间，移除账号、凭据、路径和任务内容。

## Windows 提示上次意外退出

打开 Windows 事件查看器，查看「Windows 日志 → 应用程序」。用 Cindy 卡住或消失的时间核对记录。如果同一次退出有 Cindy 的 Application Hang 或 AppHangB1 记录，说明应用当时无响应。单凭上次退出前的最后一次心跳无法确定原因。

在启动提示中点 **诊断问题**，检查草稿中的退出信息和脱敏日志。可以补充卡住的时间和当时的操作，再决定是否发送。

## 反馈问题

在 **设置 → 关于** 查看版本和 **日志目录**。重现一次问题并记下时间。在[问题反馈](https://github.com/makecindy/cindy/issues/new/choose)中提供系统、版本、重现步骤、预期结果、实际报错，以及相应时段的日志片段。发送前移除密钥、账号和私人文件内容。
