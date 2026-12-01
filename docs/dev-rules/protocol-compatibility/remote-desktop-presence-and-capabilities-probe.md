# 远程桌面可用性标志位与只读探测（2026-11-30）

> 通用规则见[跨端协议兼容](../protocol-compatibility.md)。

## 字段与边界

- **可选 `remoteDesktopEnabled?: boolean` 标志位**：
  - `packages/device-link-protocol` 的 `HelloPayload`、`PresenceSetPayload`、`PresenceSnapshot`、
    `packages/device-link` 的 `DeviceView`、`packages/agent-net-protocol` 的 `DeviceMetadata` / `DeviceView`，
    以及 Desktop `DeviceLinkDeviceView` / `DeviceLinkPresenceSnapshot` 新增可选布尔字段 `remoteDesktopEnabled`。
  - Desktop 在 `hello` 上报本机 `settings.remoteDesktopEnabled`，切换「允许远程桌面」开关或跨实例检测到配置变更时即时发送 `presence-set`；
    Node Host（无头端）在 `hello` 上报 `remoteDesktopEnabled: false`。
  - Device Link 自建中转（`packages/device-link-relay`）与 Agent-Net 自建中转（`packages/agent-net-relay`）均将该字段作为在线会话的易失状态透传到 `presence-changed` 与设备目录；
    离线设备或未上报该字段的旧客户端**省略该字段**（不伪造 `false`），非法非布尔值由现有握手/控制帧校验拒绝。
  - 该字段仅用于控制端短路可用性提示，不构成授权依据；被控端仍以本机 `settings.remoteControlEnabled`、`settings.remoteDesktopEnabled` 与 `revokedControllers` 为最终权威。
- **被控端只读 `capabilities` 结构化回复**：
  - `apps/desktop/src/main/remote-desktop/index.ts` 的 `requestRemoteDesktop()` 对已开远控、未被撤销的对端经 `relay` 发来的只读 `{ op: 'capabilities' }` 探测，
    在仅 `!settings.remoteDesktopEnabled` 时返回 `{ version: 1, enabled: false, canControl: false, platform, displays: [] }`，不再抛出 `DESKTOP_UNAVAILABLE` 造成主进程错误风暴。
  - 所有非 `capabilities` 操作、`media` 通道请求、`!settings.remoteControlEnabled` 或已撤销控制端仍严格抛出 `DESKTOP_UNAVAILABLE`，权限边界不变。
- **控制端目录续期与短路**：
  - `useRemoteDesktopAvailability` 收到明确的 `device.remoteDesktopEnabled === false` 时直接返回 `remoteDesktop.disabled`（零 Wire RPC）；字段缺省（`undefined`）时平滑降级为既有按需 `capabilities` 探测。
  - 30 分钟 `displayBudget` 例行续期导致目录短暂 `list -> null/loading -> same list` 时保留已确认的探测结果，不再并发重探全部在线 peer；真实离线、版本/平台变更、撤权、连接断开或目录权威失效仍立即失效并重探。

## 混版本与发布

| 客户端 | 中转 / 服务端 | 结果 |
| --- | --- | --- |
| 新 | 新 | `hello` / `presence-set` / 目录透传 `remoteDesktopEnabled`；为 `false` 时零 Wire RPC 直接显示未开启 |
| 旧 | 新 | 旧端省略 `remoteDesktopEnabled`，中转/服务端不伪造 `false`；行为与旧版一致 |
| 新 | 旧 | 旧中转/旧服静默忽略可选字段并省略回传；新控制端收到 `undefined` 后平滑降级为首次探测，且新被控端返回 `{ version: 1, enabled: false, displays: [] }` 无报错 |
| 新控制端 | 旧被控端 | 目录续期不再触发 30 分钟全员重探，单次首次探测保持既有兼容处理 |

客户端、官方服务端与自建中转可独立升级，无强制升级窗口。

## 验证入口

- Desktop 主进程：`apps/desktop/src/main/remote-desktop/__tests__/captureBoundary.test.ts`（`capabilities` 结构化返回、非探测/未开远控/已撤销/media 仍拒、开关切换触发 presence）。
- Desktop 渲染进程：`apps/desktop/src/renderer/features/remote-desktop/__tests__/TaskRemoteDesktopButton.test.tsx`（30 分钟续期不重探、`remoteDesktopEnabled: false` 零 RPC 短路、真实状态变更/断连/失效正确重探）、
  `apps/desktop/src/renderer/features/device-link/__tests__/presenceRefreshRelevance.test.ts`（`remoteDesktopEnabled` 变更相关性）。
- 共享包与自建中转：`packages/device-link/src/__tests__/remoteDesktop.test.ts`（V1/V2 合并防离线覆盖）、
  `packages/device-link-relay/src/__tests__/relay.test.ts`（自建 Device Link 中转透传与旧端省略）、
  `packages/agent-net-relay/src/__tests__/relay.integration.test.ts`（自建 Agent-Net 中转透传与校验）、
  `pnpm --filter @cindy/device-link-relay run interop`。
