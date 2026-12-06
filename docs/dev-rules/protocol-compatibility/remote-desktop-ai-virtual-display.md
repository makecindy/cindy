# AI 独立虚拟屏（macOS / Linux 无头与不抢焦点画布）

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

## 通道与定位

- 通道名：`device-link:ai-virtual-display:v1`（`AI_VIRTUAL_DISPLAY_CHANNEL`），超时 `15_000 ms`（`AI_VIRTUAL_DISPLAY_TIMEOUT_MS`）。
- 登记位置：`packages/device-link/src/aiVirtualDisplay.ts` 与 `packages/device-link/src/allowlist.ts`（仅加入 `REMOTE_INVOKE_ALLOWLIST`，绝不加入 `PUSH_FORWARD_ALLOWLIST`）。
- 与既有 `device-link:remote-desktop:v1` 的 `fitViewerDisplay`（远控租约内的临时镜像与分辨率适配）完全解耦：本通道只负责持久、独立的 AI 专属工作画布生命周期与不抢焦点窗口迁移，不承载像素流或键鼠输入；查看该虚拟屏继续复用既有 `device-link:remote-desktop:v1`。

## 请求与响应形状

请求为单对象参数（由 `parseAiVirtualDisplayRequest` 严格校验边界）：

- `{ op: "status" }` → `{ ok: true, op: "status", status: AiVirtualDisplayStatus }`
- `{ op: "create", width?: 640..4096, height?: 480..4096, label?: string(<=64) }` → `{ ok: true, op: "create", status, created: boolean }`
- `{ op: "destroy" }` → `{ ok: true, op: "destroy", status, destroyed: boolean }`
- `{ op: "route-window", target: "browser" }` 或 `{ op: "route-window", target: "window", pid?, windowId?, title? }` → `{ ok: true, op: "route-window", result: AiVirtualDisplayRouteResult }`

远控查看该虚拟屏直接复用既有 `device-link:remote-desktop:v1`，通过 `AiVirtualDisplayInfo.remoteDesktopDisplayId` 选择目标显示器，不在本通道重复定义切屏操作。

失败统一返回 `{ ok: false, errorCode: AiVirtualDisplayErrorCode, message: string }`，错误码固定枚举：
`VIRTUAL_DISPLAY_UNSUPPORTED_PLATFORM`、`VIRTUAL_DISPLAY_DEPENDENCY_MISSING`、`VIRTUAL_DISPLAY_PERMISSION_REQUIRED`、`VIRTUAL_DISPLAY_UNAVAILABLE`、`VIRTUAL_DISPLAY_NOT_ACTIVE`、`VIRTUAL_DISPLAY_BUSY`、`VIRTUAL_DISPLAY_INVALID_PARAMS`、`VIRTUAL_DISPLAY_WINDOW_NOT_FOUND`、`VIRTUAL_DISPLAY_ROUTE_FAILED`、`UNSUPPORTED_BY_HOST`。

## 安全与权限边界

- **仅限同账号授权设备**：被控端 `dispatch.ts` 在入口显式校验 `isSameAccountController(src)`，共享任务访客与供应商分享受邀者一律返回 `CHANNEL_NOT_ALLOWED`；通道绝不加入 `sharedTaskDispatch.ts`。
- **被控端二次门禁**：`requestAiVirtualDisplay` 核对本机 `remoteControlEnabled` 与 `revokedControllers`，未开启或已撤销返回 `VIRTUAL_DISPLAY_PERMISSION_REQUIRED`。
- **平台 fail-closed**：Windows 当前未纳入本协议能力（需签名虚拟显示驱动），统一返回 `VIRTUAL_DISPLAY_UNSUPPORTED_PLATFORM`；Linux 缺少 Hyprland / Xvfb 依赖时返回 `VIRTUAL_DISPLAY_DEPENDENCY_MISSING`。
- **Agent 同权入口**：`cindy_helper` 通过 `devices.ai-virtual-display` 暴露 `get_ai_virtual_display` / `start_ai_virtual_display` / `stop_ai_virtual_display` / `move_window_to_ai_virtual_display`，写操作纳入 `TASK_ACTION_TOOLS` 由任务权限档位控制，且在共享任务中拒绝执行。

## 旧端降级与发布顺序

- **纯追加兼容**：控制端与被控端可独立升级，建议先发被控端。
- **旧宿主降级**：控制端调用未升级的宿主收到 `CHANNEL_NOT_ALLOWED` 时，由 `degradeLegacyHostAiVirtualDisplayError` 映射为 `{ ok: false, errorCode: "UNSUPPORTED_BY_HOST", message }`，优雅提示升级，不触发连接重置或崩溃。

## 自建中转（`packages/device-link-relay`）影响

- 本能力完全复用既有加密 `invoke` / `invoke-result` 通用转发帧，不新增 relay 帧类型、握手字段或路由规则，自建中转无需修改源码，兼容全部已部署版本。
- 仍须在同一次改动中运行 `@cindy/device-link`、`@cindy/device-link-relay` 单测及 `pnpm --filter @cindy/device-link-relay run interop` 验证端到端互通。

## 实现与回归入口

- 协议与白名单：`packages/device-link/src/aiVirtualDisplay.ts`、`packages/device-link/src/allowlist.ts`、`packages/device-link/src/__tests__/aiVirtualDisplay.test.ts`
- Desktop 后端与分发：`apps/desktop/src/main/ai-virtual-display/`、`apps/desktop/src/main/device-link/dispatch.ts`、`apps/desktop/src/main/ai-virtual-display/__tests__/aiVirtualDisplay.test.ts`
- Agent 工具：`packages/lizi-mcps/src/xdt-helper/ai_virtual_display.ts`、`packages/lizi-mcps/src/__tests__/aiVirtualDisplayTool.test.ts`
