# 手机端原生轻量远程终端（2026-12-03，未发布）

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

允许同账号设备（典型为手机端）在不拉取远程桌面视频流的前提下，直接经现有 Device Link 打开目标电脑的轻量交互式终端，用于弱网应急排障与配合 AI 任务在工作目录中操作。协议定义与校验逻辑位于 `packages/device-link/src/remoteTerminal.ts`。

## invoke `device-link:remote-terminal:v1`（控制端 → 被控端）

- **准入**：登记在 `packages/device-link/src/allowlist.ts` 的 `REMOTE_INVOKE_ALLOWLIST`（`CORE_INVOKE_CHANNELS`）；
  互动类操作（`open` / `write` / `resize` / `read` / `ping` / `restart` / `close`）在 `invokePolicy.ts` 标为交互优先级，
  `ping` 与 `close` 绕过业务队列调度（`bypassInvokeScheduling`）。
- **权限边界**：
  - 仅限同账号控制端：共享任务访客在外层 `assertSharedTaskInvoke` 封闭白名单即被 `[PERMISSION_DENIED]` 拦截，供应商分享受邀者与任何非同账号控制端在 `dispatch.ts` 由 `isSameAccountController(src)` 再次以 `CHANNEL_NOT_ALLOWED` 拒绝（双层纵深防御）。
  - 双开关显式 opt-in：必须同时开启被控端「允许同账号设备控制本机」（`remoteControlEnabled`）与「允许远程终端」（`remoteTerminalEnabled`，默认 `false`）且控制端未被撤销。`remoteTerminalEnabled` 关闭时，`status` 返回 `{ version: 1, enabled: false }`（不暴露 `defaultCwd`），其余非 `close` 操作一律返回 `[REMOTE_TERMINAL_DISABLED]`；在设置页关闭该开关会立即终止全部活跃远程终端并向控制端发送 `closed(disabled)`。
  - 绝不放行通用本地 `terminal:*` Electron IPC；被控端直接复用 `HostTerminalService` / `PtyManager` 与 `terminal-bridge` 类型，以 `remote-cli:<sessionId>` 隔离远程会话 ID，避免与本地终端 tab 冲突。
- **请求**：
  - `{ op: 'status' }`（只读探测）
  - `{ op: 'open', sessionId?, cwd?, cols?, rows?, shellPref? }`（创建或幂等重连；`cols` 限 `1..400`，`rows` 限 `1..200`，`sessionId` 限 `^[A-Za-z0-9_-]{8,64}$`，`cwd` 拒绝含 `\0` 或非绝对路径）
  - `{ op: 'write', sessionId, data }`（单次输入上限 `16 KiB`）
  - `{ op: 'resize', sessionId, cols, rows }`
  - `{ op: 'read', sessionId, cursor, generation? }`（断线重连后按游标从每会话 `128 KiB` 环形缓冲补拉尾部输出）
  - `{ op: 'ping', sessionId }`（控制端每 `15s` 保活；宿主 `60s` 无活动自动回收 PTY）
  - `{ op: 'restart', sessionId, cols?, rows? }`（仅允许重启已退出且归属本控制端的会话）
  - `{ op: 'close', sessionId }`（幂等关闭；手机端作为 best-effort teardown，断链时不重开链路）
- **错误码**（经既有 `IPC_ERROR` 的 `[CODE] message` 承载）：`REMOTE_TERMINAL_DISABLED`、`REMOTE_TERMINAL_UNAVAILABLE`、`REMOTE_TERMINAL_INVALID`、`REMOTE_TERMINAL_NOT_FOUND`、`REMOTE_TERMINAL_LIMIT`、`REMOTE_TERMINAL_INPUT_TOO_LARGE`、`REMOTE_TERMINAL_SPAWN_FAILED`。

## push `device-link:remote-terminal:event`（被控端 → 归属控制端）

- **点对点定向推送与传输边界**：不进入 `REMOTE_INVOKE_ALLOWLIST` 与 `PUSH_FORWARD_ALLOWLIST`，仅由 `dispatch.ts` 通过 `sendPushBestEffort(src, DL_REMOTE_TERMINAL_EVENT_CHANNEL, payload)` 发给会话归属控制端，绝不广播给其他设备或访客。远程终端请求与事件推送固定走 Device Link 传输层（`sessionRouting.ts` / `sessionLinks.ts` 拒绝并绕开 Agent-Net 会话承载），统一由 `DeviceLinkClient` 可靠队列与认证队列在写线前执行 `OutboundSendGuard` 撤权门禁。
- **输出背压与截断**：被控端以 `40ms` 合并窗口、单帧上限 `8 KiB` 推送输出，待发队列上限 `32 KiB`、重连环形缓冲上限 `128 KiB`；刷屏超限时按 UTF-16 代理对安全边界丢弃较旧分片，并在事件中附带 `truncated: true` 与 `droppedBytes`。
- **事件类型**：`data`（`seq`、`chunk`、合并多片时附带逐片序号 `chunks?: Array<{ seq, data }>`、`truncated?`、`droppedBytes?`）、`exit`（`code`、`signal`、可选宿主最终游标 `cursor?`）、`closed`（`reason`）。
- **日志与隐私边界**：两端均严禁将终端输入、输出或工作目录写入日志或日志上传链路；Desktop 侧使用独立 `remote-terminal` logger（不在 `sourceAllowlist.ts`），Mobile 侧在 `routeFrame` 中于 `recordDeviceLinkPush` 之前截获并分发该推送。

## 旧端降级与混用

- **新手机连旧电脑**：旧电脑的 `REMOTE_INVOKE_ALLOWLIST` 不含 `device-link:remote-terminal:v1`，直接返回 `CHANNEL_NOT_ALLOWED`。手机端识别后明确提示用户升级电脑端 Cindy，不静默失败或反复重试。
- **旧手机连新电脑**：不调用新通道，无影响。
- **移动端零冷更边界**：纯现有依赖实现，不新增任何 iOS/Android 原生模块或更改 Expo runtime fingerprint。

## 中转（含自建）

不新增 relay 帧类型、能力位或中转路由规则：请求与回包复用既有 `invoke` / `invoke-result` 帧，实时输出复用既有定向 `push` 帧，官方中转与自建中转（`packages/device-link-relay`）均透明转发，无需修改中转程序。

## 实现与回归

- 协议与白名单：`packages/device-link/src/remoteTerminal.ts`、`packages/device-link/src/allowlist.ts`、`packages/device-link/src/invokePolicy.ts`、`packages/device-link/src/__tests__/remoteTerminal.test.ts`
- Desktop 被控端与设置：`apps/desktop/src/main/terminal/remoteTerminalService.ts`、`apps/desktop/src/main/device-link/dispatch.ts`、`apps/desktop/src/main/device-link/settings-store.ts`、`apps/desktop/src/renderer/components/settings/RemoteTerminalSetting.tsx`、`apps/desktop/src/main/terminal/__tests__/remoteTerminalService.test.ts`、`apps/desktop/src/main/device-link/__tests__/cloudPrivateInvoke.test.ts`、`apps/desktop/src/renderer/components/settings/__tests__/remoteTerminalSetting.test.tsx`
- Mobile 控制端：`apps/mobile/src/remote-terminal/RemoteTerminalScreen.tsx`、`apps/mobile/src/remote-terminal/terminalBuffer.ts`、`apps/mobile/src/remote-terminal/errorClassifier.ts`、`apps/mobile/src/remote-terminal/__tests__/remoteTerminal.test.tsx`
