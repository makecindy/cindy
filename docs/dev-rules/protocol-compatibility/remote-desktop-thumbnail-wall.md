# 多机低帧率监工墙与远控直连任务 AI 快捷介入

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录本项能力的协议约定。

## 1. 轻量单帧缩略通道（`device-link:remote-desktop:thumbnail:v1`）

- **通道位置**：`packages/device-link/src/remoteDesktopThumbnail.ts`（常量 `REMOTE_DESKTOP_THUMBNAIL_CHANNEL`），加入 `REMOTE_INVOKE_ALLOWLIST`（timeout 10s）与 `BACKGROUND_INVOKE_CHANNELS`（让位于交互式发送与实时远控）；不进入 `PUSH_FORWARD_ALLOWLIST`。
- **同账号硬边界**：仅同账号设备可调用。被控端在 `apps/desktop/src/main/device-link/dispatch.ts` 经 `isSameAccountController(src)` 再次校验，**严禁向共享任务访客（`sharedTaskPeer`）与供应商分享受邀者（`providerShareGuestPeer`）开放**；`apps/host` 保持 `requestRemoteDesktopThumbnail: 'unbound'`（无桌面环境）。
- **请求体（`RemoteDesktopThumbnailRequest`）**：
  - `{ version: 1, maxWidth?: number, format?: "jpeg" | "webp", displayId?: string }`
  - 被控端通过 `parseRemoteDesktopThumbnailRequest` 强制将 `maxWidth` 钳位在 `[160, 640]`，防止恶意请求超大图；
  - 显式传入 `displayId` 时仅抓该显示器（不存在时返回 `unavailable`，不静默回退主屏）；外部插件实时画面（`screen`）因插件协议未提供可核验的生产端采集代次边界，本通道明确拒收 `screen` 参数（`INVALID_REQUEST`）且绝不静默回退抓取电脑主屏。
- **响应体（`RemoteDesktopThumbnailResponse`）与零像素泄露保证**：
  - 成功：`{ version: 1, status: "ok", format: "jpeg" | "webp", dataBase64, width, height, capturedAt, displayId?, displayCount?, attention? }`
    - 尺寸上限：`width <= 640`、`height <= 480`；
    - 单帧原始字节上限：`<= 80 KiB`（base64 字符数 `<= 109,228`），单条回包稳定落在单个可靠分片内。
  - 阻断态：`{ version: 1, status: "disabled" | "locked" | "privacy-covered" | "sensitive-handoff" | "permission-required" | "unavailable", capturedAt, attention? }`
    - 宿主未开启远程桌面、处于锁屏或锁屏探测未知（非显式 `unlocked`）、防窥遮罩激活、存在敏感密码/验证码代输入或录屏权限缺失/未知时，**绝不触发截屏且不返回 `dataBase64`**（fail-closed）；
    - 异步抓帧与最后一轮锁屏/录屏权限异步探测完成后，返回像素前再次**同步**复核控制授权、开启态、防窥态、敏感代输入态与帧/租约代次（`readCaptureEpoch`），任一变化即丢弃旧帧并返回对应阻断状态码；
    - 传输层（`dispatch.ts`）对 `REMOTE_DESKTOP_THUMBNAIL_CHANNEL` 显式退出通用去重缓存与发送背压延迟重发队列（outbox），防止背压恢复或重复 `requestId` 重试绕过实时隐私门禁重放旧像素；
    - 接收端 `parseRemoteDesktopThumbnailResponse` 对非 `ok` 响应携带 `dataBase64` 或 `ok` 响应超 640px / 80 KiB 的载荷一律拒收。
  - `attention` 仅包含不含秘密值的数量摘要（`pendingHandoffCount`、`pendingInteractionCount`、`activeHandoffPassword`），其中 `pendingInteractionCount` 汇总普通任务待处理权限确认/提问数量，严禁携带输入框文本、密码或窗口标题。

## 2. 控制端调度与旧宿主兼容

- Desktop 与 Mobile 共用 `packages/device-link/src/remoteDesktopThumbnailWall.ts` 的 `RemoteDesktopThumbnailWallController`：
  - 严格前台可见时按低频间隔（默认 8 秒，下限 6 秒）与受限并发（`<= 4`）刷新，相邻波次不重叠；手动刷新遇到在途波次时合并为至多一次尾随刷新；通过跨代次全局槽位计数确保即便隐藏后立刻重显或切换账号，任何时刻在途请求峰值仍严格 `<= 4`；
  - 切页签、关闭弹窗、页面失焦、App 退后台或切换账号时立刻取消定时器、使在途结果失效并**清空内存快照**，严禁后台轮询（遵守 `engineering-conventions.md` §8）；
  - 旧宿主返回 `CHANNEL_NOT_ALLOWED` 时，仅将该设备卡标记为 `upgrade-required` 并在本次可见会话内跳过重复探测，展示温和升级提示，不影响其他设备卡片。

## 3. 远控直连任务 AI 快捷介入与敏感代输入不留痕红线

- Desktop（`RemoteDesktopAiActionBar` + `REMOTE_VIEWER.SEND_FRAME_TO_TASK` / `HAND_BACK_TO_AGENT`）与 Mobile（`RemoteDesktopAiActionBar` + `composerAttachmentInbox`）在远程桌面视图中提供「截当前画面发给当前任务」与「人工操作完成，交还给 Agent」动作条。
- **单次原子授权取帧与 fail-closed**：Desktop 与 Mobile 的「截当前画面」仅面向电脑显示器视图，通过 `REMOTE_DESKTOP_THUMBNAIL_CHANNEL` 由宿主在同一次操作中完成隐私/锁屏/权限/敏感代输入校验与当前显示器抓帧；探测超时、报错、回包不可解析或任何非 `ok` 状态均拒绝落盘，绝不回退交付查看器缓存帧。插件实时画面视图（`target.screen`）在双端 UI 隐藏抓帧按钮并在 Desktop Main IPC `SEND_FRAME_TO_TASK` 硬拒绝（`FRAME_CAPTURE_UNSUPPORTED`），仅保留「人工操作完成，交还给 Agent」，绝不回退抓取宿主桌面。
- **任务重绑与账号代次隔离**：Desktop 复用同一设备已开窗口打开新任务时同步更新任务绑定并递增 `sessionBindingGen`，使旧任务在途动作失效；Mobile 异步取帧、附件信箱与返回导航均绑定发起操作的账号代次（`userId:accountGeneration`）与任务，切账号或离开查看器时丢弃迟到结果。
- 复用既有截图交接通路（Desktop 经 `handOffRemoteDesktopFrameToTask` / `applyScreenshotComposeRequest`，Mobile 经 `REMOTE_DESKTOP_THUMBNAIL_CHANNEL` + `queueComposerAnnotationSubmission`），不引入 Mobile 原生依赖（零冷更）。
- **敏感 `input-handoff` 密码输入态禁用抓帧**：当远程桌面处于 `handoff` 单窗口视图或宿主报告 `sensitive-handoff` / `activeHandoffPassword` 时，UI 按钮强制禁用，且 Desktop Main 进程 IPC `SEND_FRAME_TO_TASK` 与 Mobile 动作处理器二次硬拦截（`HANDOFF_SENSITIVE_BLOCKED`），严格守住 `docs/product-rules/input-handoff.md` 不留痕红线。

## 4. 自建中转（`packages/device-link-relay`）兼容说明

- `device-link:remote-desktop:thumbnail:v1` 完全复用既有 Device Link / Agent-Net 的 `invoke` / `invoke-result` 加密帧与通用转发，不新增 relay 帧类型、顶层 envelope 字段、握手能力位或中转路由规则，因此自建中转服务端无需修改或升级即可透传。
- 已部署的旧版自建中转与新版客户端直接互通；回归验证见 `pnpm --filter @cindy/device-link-relay test` 与 `pnpm --filter @cindy/device-link-relay run interop`。

## 5. 实现与回归测试入口

- 协议与调度器：`packages/device-link/src/remoteDesktopThumbnail.ts`、`packages/device-link/src/remoteDesktopThumbnailWall.ts`、`packages/device-link/src/__tests__/remoteDesktopThumbnail.test.ts`
- 宿主抓帧与门禁：`apps/desktop/src/main/remote-desktop/thumbnail.ts`、`apps/desktop/src/main/remote-desktop/index.ts`、`apps/desktop/src/main/device-link/dispatch.ts`、`apps/desktop/src/main/remote-desktop/__tests__/thumbnail.test.ts`
- Desktop UI 与主进程拦截：`apps/desktop/src/renderer/features/remote-device/MonitorWallPanel.tsx`、`apps/desktop/src/renderer/features/remote-desktop/RemoteDesktopAiActionBar.tsx`、`apps/desktop/src/renderer/features/remote-device/__tests__/MonitorWallPanel.test.tsx`、`apps/desktop/src/renderer/features/remote-desktop/__tests__/RemoteDesktopAiActionBar.test.tsx`、`apps/desktop/src/main/remote-desktop-viewer/__tests__/windows.test.ts`
- Mobile UI（纯 JS/TS）：`apps/mobile/src/remote-desktop/MobileMonitorWall.tsx`、`apps/mobile/src/remote-desktop/RemoteDesktopAiActionBar.tsx`、`apps/mobile/src/remote-desktop/__tests__/monitorWallAndAiBar.test.tsx`
