# 规则索引：改哪些文件要读哪些规则

> 本文件由 `pnpm rules:index` 生成，不要手改。正本是各规则文档开头的「读取时机」与
> 「适用路径」；`pnpm check:dev-docs` 核对本文件是否最新、每条路径是否仍有文件。

第一张表是全部规则和它们的读取时机：判定为「路径」的，改到第二张表里对应的路径就要读；
判定为「主题」的无法由路径判定，按读取时机判断。动手前运行 `pnpm rules:for <路径…>`，
提交前运行 `pnpm rules:changed`，它们按路径列出要读的规则；没有 pnpm 时用
`node scripts/rule-index.mjs for <路径…>`。新增规则文档时在它自己的开头声明这两行，
不往根 `AGENTS.md` 加条目（[开发工作流](development-workflow.md) §4、§5）。

## 规则与读取时机

| 规则 | 读取时机 | 判定 |
| --- | --- | --- |
| [Cindy Design System（不可约简视觉裁决）](../design-rules/DESIGN.md) | 新增或修改任何 Desktop/Mobile UI 组件、样式、布局、动效或文案之前 | 路径 |
| [菜单栏与托盘的设备页及用量页](../design-rules/macos-menu-bar-quota.md) | 修改 macOS 菜单栏或 Windows 托盘额度面板的额度页签、设备入口、设备列表、远程控制状态或用量页之前 | 路径 |
| [ACP 插件执行引擎与插件模型不可约简契约](acp-plugin-harness.md) | 修改 `EngineKind` 分发、ACP 引擎、插件引擎准入/切换/收藏/账号池或插件路由模型之前 | 路径 |
| [架构原则与不变量](architecture-invariants.md) | 修改主界面布局树、双启动器端口装配、Orca 注意力状态或回报派发、跨端 Inbox 分组或自定义 `React.memo` 比较器之前；新增主进程 IPC 通道或本机能力之前；在 `apps/desktop/src/main` 改 Host 待迁通道的业务逻辑或新增持久化写入之前 | 路径 |
| [cindy-updater 高风险模块（红线）](cindy-updater.md) | 修改自动更新服务或统一下载器传输/重试/超时逻辑之前 | 路径 |
| [上下文预算、引擎能力矩阵与 Prompt Cache 守门](context-budget-and-capabilities.md) | 调整会话上下文注入、MCP 工具面门控、系统提示词分段、工具默认返回上限或新增上下文瘦身 PR 之前 | 路径 |
| [凭证与本地存储安全（红线）](credentials-and-local-storage.md) | 修改凭证存储、safeStorage、OAuth/CLI 登录、userData 落盘或临时目录之前 | 路径 |
| [Desktop 数据库与 Migration 安全](database-and-migrations.md) | 修改 `apps/desktop/src/main/localDb/`、schema 或 Drizzle migration 之前 | 路径 |
| [Desktop 开发与验证](desktop-development.md) | 修改 Desktop 渲染层（尤其是常驻视图与高频热路径）、启动/重启/调试 Desktop 或修改 `ui:check` 工具之前 | 路径 |
| [开发工作流与文档治理](development-workflow.md) | 评估改动必要性与范围、修 bug 或优化性能、调查代码现状或提改动建议、新建 worktree（含对照检出）、worktree 会话开发、准备提交 PR 或修改规则文档之前 | 路径 |
| [Electron 进程边界与 Renderer 安全](electron-security-and-process-boundaries.md) | 修改 Renderer、preload、BrowserWindow、WebView、IPC 授权、外链或新增独立辅助窗口之前 | 路径 |
| [通用工程规范（不可约简判断）](engineering-conventions.md) | 新增测试、设计 IPC 风格、优化读取/缓存/轮询性能或落地 i18n 术语之前 | 主题 |
| [开发环境与依赖准备](environment-setup.md) | 首次克隆、新 worktree 安装依赖、配置隔离测试环境或修改依赖配置之前 | 路径 |
| [统一执行策略控制器（Execution Policy Controller）](execution-policy-controller.md) | 修改任何任务权限判定、IM 渠道/官方 Hook/云群聊/Msg（Peer Inbox）/插件 IM/共享任务/远程供应商分享的准入或工具限制、跨会话派发授权或自动审核快捷放行之前 | 路径 |
| [原生鸿蒙手机开发与验收](harmony-development.md) | 开发、构建或验收原生鸿蒙手机端，修改供该端使用的跨端契约，或准备发布 HAP 时。 | 路径 |
| [IM 轮次与续接回传](im-turn-flow.md) | 修改 IM 任务派发、插话、轮次回传或宿主续接之前 | 路径 |
| [交互视图工程规则](interactive-views.md) | 改动交互视图隔离、授权、跨端兼容、作者契约或共享消息投影、设备通道、安装批准、权限展示前 | 路径 |
| [客户端日志上报与脱敏（红线）](log-upload-and-redaction.md) | 修改客户端日志采集、脱敏、上报、崩溃补传或手机诊断卡之前 | 路径 |
| [maker-core 与 Agent 行为边界](maker-core-and-agent-behavior.md) | 修改 `packages/maker-core/**` 或进入模型 system 段的提示词之前 | 路径 |
| [Mobile 开发与冷更边界](mobile-development.md) | 开发/调试 `apps/mobile` 或修改原生配置/插件/模块之前 | 路径 |
| [Orca 协同不可约简契约](orca-collaboration.md) | 修改 Orca 的派单、调用者身份、协同队列、回报结算或 Worker 运行态之前 | 路径 |
| [Pi Harness 集成红线](pi-harness.md) | 修改 Pi harness 集成、权限/配置/system prompt 桥接之前 | 路径 |
| [插件运行时安全与存量兼容（红线）](plugin-security-and-authoring.md) | 修改 `.cindy` 插件运行时、沙箱、权限、receipt、manifest 或安装布局之前 | 路径 |
| [跨端协议兼容](protocol-compatibility.md) | 修改 `packages/{device-link*,*-protocol}/**` 或跨端 wire payload / allowlist 之前 | 路径 |
| [托管听写润色提示词兼容](protocol-compatibility/voice-refinement-prompt.md) | 修改默认听写润色正文或 `scripts/check-voice-refinement-compat.mjs` 之前 | 路径 |
| [远程连接与手机端适配](remote-and-mobile-adaptation.md) | 修改 device-link 重试/超时/断链恢复或跨设备执行路径之前 | 路径 |
| [仓库结构与核心入口速查](repo-map.md) | 首次定位模块归属、跨端入口或不确定改动影响面之前 | 主题 |
| [服务器通道调用审查](server-channel-review.md) | 新增或修改直接/间接的服务器请求、订阅、推送、同步、轮询或重试之前 | 路径 |
| [共享设备执行边界](shared-execution.md) | 调整共享设备的工程根、执行位置、授权或工具投影之前 | 主题 |
| [伙伴工具装配](../product-rules/cindy-bots-runtime.md) | 修改伙伴的 MCP 挂载、工具权限、Codex 能力路由或 IM 连接之前 | 路径 |
| [Cindy 记忆（普通任务的长期记忆）](../product-rules/cindy-memory.md) | 改动 Cindy 记忆的作用域、索引、写入与读取工具、记忆页或保存回执前。 | 路径 |
| [Cindy 核心产品原则](../product-rules/core-product-principles.md) | 新增或调整产品功能、判断能力应进入 Core / Skill / 插件、设计人机交互或多端体验之前 | 主题 |
| [代输入与续接](../product-rules/input-handoff.md) | 修改代输入卡、宿主读页与执行、终端 askpass 或表单值传递之前 | 路径 |
| [插件交互视图](../product-rules/plugin-views.md) | 为插件或自定义 MCP 页面命名、设计新能力或调整跨设备体验之前 | 路径 |
| [区域与版本关系](../product-rules/region-and-editions.md) | 新增或修改区域分支逻辑、构建身份、端点选择、区域相关 UI 或对外 文案之前 | 路径 |
| [Telegram 任务结果回传](../product-rules/telegram-bot-parity.md) | 修改个人或官方 Telegram 的任务回复、后台轮次回传或群聊授权之前 | 路径 |

## 适用路径

| 规则 | 适用路径 |
| --- | --- |
| [Cindy Design System（不可约简视觉裁决）](../design-rules/DESIGN.md) | `apps/desktop/src/renderer/**`<br>`apps/mobile/app/**`<br>`apps/mobile/src/**/*.tsx`<br>`apps/mobile/src/theme/**`<br>`apps/harmony/entry/src/main/ets/pages/**`<br>`packages/design-tokens/**` |
| [菜单栏与托盘的设备页及用量页](../design-rules/macos-menu-bar-quota.md) | `apps/desktop/native/menubar/**`<br>`apps/desktop/src/main/menubar/**`<br>`apps/desktop/src/main/quota-overview/**`<br>`apps/desktop/src/renderer/quota-tray-*.tsx`<br>`apps/desktop/src/renderer/styles/quota-tray.css` |
| [ACP 插件执行引擎与插件模型不可约简契约](acp-plugin-harness.md) | `packages/maker-core/src/agents/acp/**`<br>`packages/maker-core/src/types/common.ts`<br>`packages/device-link/src/modelFavorites.ts`<br>`apps/desktop/src/main/cindy-brain/pluginHarnesses.ts`<br>`apps/desktop/src/main/plugin-engine-accounts/**`<br>`apps/desktop/src/main/maker-ipc/{pluginEngineSessionAdmission,sessionAgentSwitchHandler,pluginEnginesIpc}*`<br>`apps/desktop/src/shared/{agentKindConversion,pluginEngines,pluginModelPicker}.ts` |
| [架构原则与不变量](architecture-invariants.md) | `apps/host/**`<br>`apps/desktop/src/main/**/*.desktop.ts`<br>`apps/desktop/src/main/**/*Core.ts`<br>`apps/desktop/src/main/**`<br>`apps/desktop/src/main/maker-ipc/**`<br>`apps/desktop/src/main/layout/**`<br>`apps/desktop/src/shared/layoutTree.ts`<br>`apps/desktop/src/renderer/panels/registry.ts`<br>`apps/desktop/src/renderer/features/cc-agent/**`<br>`apps/desktop/src/renderer/features/right-sidebar/plugins/orca-workers/**`<br>`apps/mobile/src/session/HomeSurface.tsx`<br>`packages/maker-shared/src/liveTaskPriority.ts` |
| [cindy-updater 高风险模块（红线）](cindy-updater.md) | `apps/desktop/cindy-updater/**`<br>`apps/desktop/src/main/downloader/**`<br>`apps/desktop/src/main/update*.ts` |
| [上下文预算、引擎能力矩阵与 Prompt Cache 守门](context-budget-and-capabilities.md) | `packages/maker-core/src/agents/shared/context-{footprint,capability-matrix}.ts`<br>`apps/desktop/src/main/mcp-integrations/{codexEnvironment,piEnvironment,sessionMcpGating,ghost}.ts` |
| [凭证与本地存储安全（红线）](credentials-and-local-storage.md) | `apps/desktop/src/main/secrets/**`<br>`apps/desktop/src/main/**/*{C,c}redential*.ts`<br>`apps/desktop/src/main/{devKeychain,safeStorage,authManager}.ts`<br>`apps/mobile/src/auth/secureStorage.ts`<br>`apps/harmony/entry/src/main/ets/services/{platform,cache,workspace,sso}.js` |
| [Desktop 数据库与 Migration 安全](database-and-migrations.md) | `apps/desktop/src/main/localDb/**`<br>`apps/desktop/drizzle/**`<br>`apps/desktop/drizzle.config.ts` |
| [Desktop 开发与验证](desktop-development.md) | `apps/desktop/src/renderer/**`<br>`apps/desktop/scripts/ui-page/**`<br>`scripts/restart-desktop-remote.mjs`<br>`scripts/desktop-dev-runner.mjs`<br>`scripts/dev-terminal.mjs` |
| [开发工作流与文档治理](development-workflow.md) | `AGENTS.md`<br>`{apps,packages}/**/AGENTS.md`<br>`CONTRIBUTING.md`<br>`CONTRIBUTING.en.md`<br>`REVIEW.md`<br>`.github/PULL_REQUEST_TEMPLATE.md`<br>`docs/dev-rules/**`<br>`scripts/rule-index.mjs` |
| [Electron 进程边界与 Renderer 安全](electron-security-and-process-boundaries.md) | `apps/desktop/src/preload/**`<br>`apps/desktop/src/main/security/**`<br>`apps/desktop/src/main/webview-security.ts`<br>`apps/desktop/src/main/bootstrap-electron.ts`<br>`apps/desktop/src/main/secondary-windows.ts`<br>`apps/desktop/src/main/*-window/**`<br>`apps/desktop/src/main/**/window.ts`<br>`apps/desktop/src/main/**/*Ipc.ts`<br>`apps/desktop/src/main/maker-ipc/{register,channels}.ts` |
| [开发环境与依赖准备](environment-setup.md) | `pnpm-workspace.yaml`<br>`.npmrc`<br>`.nvmrc`<br>`scripts/ensure-deps.mjs`<br>`scripts/run-isolated-test.mjs` |
| [统一执行策略控制器（Execution Policy Controller）](execution-policy-controller.md) | `packages/maker-shared/src/executionPolicy.ts`<br>`apps/desktop/src/main/policy/**`<br>`apps/desktop/src/main/im/**/permissionPolicy.ts`<br>`apps/desktop/src/main/im/shared/{channelToolPolicy,turnRunner,messageHandler}.ts`<br>`apps/desktop/src/main/peer-inbox/peerInboxTurn.ts`<br>`apps/desktop/src/main/maker-ipc/{taskActionHost,taskActionInput,botGroupToolAuthorizationCore,queuedInputOrigin,messageSourceNote}.ts`<br>`apps/desktop/src/main/mcp-integrations/{imOutboundMcpServer,mcp-providers}.ts`<br>`apps/desktop/src/main/remote-agent/host/providerAccess.ts`<br>`packages/maker-core/src/agents/shared/auto-review-decision.ts`<br>`apps/desktop/src/main/maker-host/auto-permission-reviewer.ts` |
| [原生鸿蒙手机开发与验收](harmony-development.md) | `apps/harmony/**` |
| [IM 轮次与续接回传](im-turn-flow.md) | `apps/desktop/src/main/im/**`<br>`apps/desktop/src/main/hook-control/**`<br>`apps/desktop/src/main/maker-ipc/channelTurnSignal.ts`<br>`apps/desktop/src/main/input-handoff/**` |
| [交互视图工程规则](interactive-views.md) | `apps/desktop/src/main/mcp-apps/**`<br>`apps/desktop/src/main/mcp-integrations/pluginAppRegistryCore.ts`<br>`apps/desktop/src/main/device-link/{sharedTaskDispatch,sharedTaskMessageOrigin}.ts`<br>`apps/desktop/src/renderer/components/chat/McpAppCard.tsx`<br>`apps/desktop/src/renderer/cindy-brain/PluginUiView.tsx`<br>`apps/mobile/src/session/{McpAppCard,McpAppViews,NativeMcpAppSurface}.tsx`<br>`apps/mobile/src/session/{mcpAppView,mcpAppNativeDocument}.ts`<br>`apps/mobile/modules/cindy-html-preview/**`<br>`apps/host/src/plugins/gateway.ts`<br>`packages/maker-shared/src/{mcpApps,mcpAppSdk,mcpAppSdkCache,mcpAppController}.ts`<br>`packages/plugin-protocol/src/{toolUi,appCsp,hostUi,manifest}.ts`<br>`packages/plugin-protocol/scripts/authorManifest.mjs`<br>`packages/plugin-protocol/author/**` |
| [客户端日志上报与脱敏（红线）](log-upload-and-redaction.md) | `apps/desktop/src/main/log-upload/**`<br>`apps/desktop/src/main/{logger,lifecycle}.ts`<br>`apps/desktop/src/shared/{mainLogRecordFormat,logUpload,logRetention}.ts`<br>`apps/mobile/src/debug/{mobileDebugLog,mobileDebugRecord,mobileDebugFiles,diagnosticEvents}*`<br>`apps/mobile/src/session/PhoneDiagnosticCard.tsx`<br>`apps/desktop/src/renderer/lib/structuredDiagnostics.ts` |
| [maker-core 与 Agent 行为边界](maker-core-and-agent-behavior.md) | `packages/maker-core/**`<br>`apps/desktop/src/main/maker-host/*prompt*.md` |
| [Mobile 开发与冷更边界](mobile-development.md) | `apps/mobile/**` |
| [Orca 协同不可约简契约](orca-collaboration.md) | `packages/orca-workflow/**`<br>`packages/lizi-mcps/src/orca/**`<br>`packages/lizi-mcps/src/xdt-helper/{*worker*,*_queued_message*,start_team,end_team}.ts`<br>`packages/{device-link,maker-shared}/src/orca*.ts`<br>`packages/maker-core/src/agents/shared/orca-report-policy.ts`<br>`apps/desktop/src/main/maker-ipc/{orca*,agent-input-coordinator,queuedAcceptedCallbacks}.ts`<br>`apps/desktop/src/main/localDb/**/orca*.ts`<br>`apps/desktop/src/main/maker-host/orca*.ts`<br>`apps/desktop/src/main/device-link/orca*.ts`<br>`apps/desktop/src/shared/orca*.ts`<br>`apps/desktop/src/main/mcp-integrations/{codexHttpBridge,codexMcpThreadContextStore,codexEnvironment,piEnvironment}*.ts`<br>`apps/host/src/agent/orca*.ts`<br>`apps/mobile/src/session/orca*.ts` |
| [Pi Harness 集成红线](pi-harness.md) | `packages/maker-core/src/agents/pi/**`<br>`packages/maker-pi-manager/**`<br>`apps/desktop/src/main/maker-host/**/pi*` |
| [插件运行时安全与存量兼容（红线）](plugin-security-and-authoring.md) | `apps/desktop/src/main/cindy-brain/**`<br>`apps/desktop/src/main/plugin-*/**`<br>`packages/plugin-protocol/**` |
| [跨端协议兼容](protocol-compatibility.md) | `packages/{device-link*,*-protocol}/**`<br>`apps/{desktop/src/main,mobile/src}/device-link/**` |
| [托管听写润色提示词兼容](protocol-compatibility/voice-refinement-prompt.md) | `packages/voice-input-core/src/DictationRefiner.ts`<br>`scripts/check-voice-refinement-compat.mjs` |
| [远程连接与手机端适配](remote-and-mobile-adaptation.md) | `packages/{device-link,remote-file-service,maker-remote-ssh}/**`<br>`apps/desktop/src/main/device-link/**`<br>`apps/mobile/src/device-link/**`<br>`apps/harmony/entry/src/main/ets/services/{workspace,homeDevices,groupChats,companions,roomActions}.js` |
| [服务器通道调用审查](server-channel-review.md) | `packages/{device-link,device-link-relay,heartbeat-client}/**`<br>`apps/desktop/src/main/{heartbeatService,clientEndpointsService,serverApiClient*}.ts`<br>`apps/desktop/src/main/companion-cloud/**`<br>`apps/harmony/entry/src/main/ets/services/{platform,workspace,homeDevices,groupChats,companions,roomActions,nativeEntry}.js` |
| [伙伴工具装配](../product-rules/cindy-bots-runtime.md) | `packages/maker-core/src/agents/codex/capability-routing.ts`<br>`apps/desktop/src/main/maker-host/**/{botMcpCatalog,botToolsetAvailability}*` |
| [Cindy 记忆（普通任务的长期记忆）](../product-rules/cindy-memory.md) | `packages/maker-core/src/memory/**`<br>`packages/lizi-mcps/src/memory/**`<br>`apps/desktop/src/main/maker-ipc/makerMemoryEntriesService.ts`<br>`apps/desktop/src/renderer/components/memory/**` |
| [代输入与续接](../product-rules/input-handoff.md) | `apps/desktop/src/main/input-handoff/**`<br>`apps/desktop/src/renderer/features/input-handoff/**`<br>`apps/mobile/src/inputHandoff/**`<br>`packages/device-link/src/**/inputHandoff*` |
| [插件交互视图](../product-rules/plugin-views.md) | `apps/desktop/src/main/mcp-apps/**`<br>`packages/plugin-protocol/src/toolUi.ts`<br>`apps/desktop/src/renderer/cindy-brain/PluginUiView.tsx`<br>`apps/desktop/src/renderer/components/chat/McpAppCard.tsx`<br>`apps/mobile/src/session/McpAppCard.tsx` |
| [区域与版本关系](../product-rules/region-and-editions.md) | `apps/desktop/src/shared/{brandRegion,regionCode}.ts`<br>`packages/maker-shared/src/brandIdentity.ts`<br>`packages/maker-shared/src/{clientEndpoints,clientEndpointSchema}.ts`<br>`config/endpoint*.json`<br>`scripts/shared/{client-endpoint-build-env.cjs,desktop-dev-region.mjs}`<br>`apps/desktop/src/main/{clientEndpointsService,regionUserData}.ts`<br>`apps/desktop/scripts/package-desktop.mjs`<br>`apps/mobile/app.config.js`<br>`apps/mobile/src/config/clientEndpointStartup.ts`<br>`apps/mobile/scripts/lib/mobile-dev-region.mjs`<br>`scripts/brand-terminology-guard.mjs` |
| [Telegram 任务结果回传](../product-rules/telegram-bot-parity.md) | `packages/lizi-im/src/telegram/**`<br>`apps/desktop/src/main/im/telegram/**`<br>`apps/desktop/src/main/hook-control/**` |
