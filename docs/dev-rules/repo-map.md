# 仓库结构与核心入口速查

> **读取时机**：首次定位模块归属、跨端入口或不确定改动影响面之前
> **适用路径**：按主题

## 应用层（`apps/`）

- `apps/desktop`：Electron 桌面主应用。`src/main/` 为主进程（IPC、本地 SQLite `localDb/`、插件宿主、Agent/Orca 运行时、Device Link），`src/preload/` 为受控 bridge，`src/renderer/` 为 React UI，`src/shared/` 为主/渲染共享类型；`native/` 含 macOS/Windows/Linux 原生模块（`agent-island`、`desktop-widgets`、`menubar`、`remote-desktop` 等）。
- `apps/mobile`：React Native / Expo 移动端应用。`app/` 为路由页面，`src/session/` 为首页/对话/消息渲染，`src/components/` 为通用 UI，`src/theme/tokens.ts` 为语义 token 与动效常量，`src/device-link/` 为跨设备连接。
- `apps/host`：无头 Node Host 启动器，与 Desktop 共用 `*Core.ts` 业务主体（会话控制、任务与设备桥接）；修改共享主体端口时须同步更新。
- `apps/cindy-headless`：无头 CLI / 自动运行入口。
- `apps/remote-daemon`：远端守护进程。
- `apps/web`：Web 端界面；`apps/*-bin` 为随包分发的受控工具链封装包。

## 核心共享包（`packages/`）

- `packages/maker-core`：Agent 运行核心（内置引擎、Pi / ACP harness、工具与权限）。
- `packages/maker-shared`：跨 Desktop / Mobile / Host 共享的领域逻辑与纯函数（如 `liveTaskPriority.ts`、`mobileHome.ts`、`sessionActivity.ts`、`orcaTeam.ts`）。
- `packages/maker-scheduler`：定时任务与调度核心。
- `packages/model-providers`、`packages/model-compat`：模型供应商适配、能力表与兼容层（含 `anthropic-*-bridge`、`responses-*-bridge`）。
- `packages/device-link*`、`packages/agent-net*`：跨设备加密互联、协议与中转（含 `device-link-relay`）。
- `packages/design-tokens`：跨端设计 Token 正本（Desktop CSS 变量与 Mobile TS token 由本包驱动）。
- `packages/lizi-mcps`、`packages/lizi-im`、`packages/plugin-protocol`：内置 MCP 服务、IM 渠道适配与插件清单/协议定义。
- `packages/voice-input-core`：语音识别与转写精修核心。

## 高频跨模块关键入口

- **双启动器会话控制**：共享服务 `apps/desktop/src/main/maker-ipc/sessionControlService.ts`，分别由 Desktop（`apps/desktop/src/main/maker-ipc/register.ts`）与 Node Host（`apps/host/src/agent/session-control.ts`）装配。
- **Inbox / 首页会话分组真源**：`packages/maker-shared/src/liveTaskPriority.ts` 与 `packages/maker-shared/src/mobileHome.ts`，Desktop 侧栏与 Mobile `apps/mobile/src/session/HomeSurface.tsx` 共用。
- **Orca Worker 注意力状态**：`apps/desktop/src/renderer/features/cc-agent/lib/workerAttentionStore.ts`。
- **机械门禁与规则检索**：`scripts/check-engineering-guards.mjs`、`scripts/check-test-hygiene.mjs`、`scripts/rule-index.mjs`（`pnpm rules:for <路径…>`）。
- **安卓桌面入口组件**：原生模块 `apps/mobile/modules/cindy-entry-widget/`（`EntryWidgetProvider` 画卡片、`EntryConfigActivity` 选目标），JS 侧 `apps/mobile/src/device-link/{desktopEntryModel,desktopEntryScheme,useEntryWidgetSync,entryWidgetWriter,DesktopEntryHost}`（快照写入、合并补写与退登清空在 `entryWidgetWriter.ts`；回归 `desktopEntryModel.test.ts`、`entryWidgetWriter.test.ts`、`mobileNativeBoundaryContracts.test.ts`），深链拦截在 `apps/mobile/app/+native-intent.ts`；组件只读这份快照，不联网、不读登录态；不做系统固定快捷方式的原因见 [Mobile 开发 §安卓桌面不做固定快捷方式](mobile-development.md#安卓桌面不做固定快捷方式)。
