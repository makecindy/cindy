# 全设备远程设置与跨设备更新策略（2026-12-02）

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件记录同账号全设备远程设置与跨设备更新策略的协议约定。

## 1. 全设备远程设置（`device-link:remote-settings:v1`）

新增 invoke `device-link:remote-settings:v1`（`packages/device-link/src/deviceRemoteSettings.ts`），进入 `REMOTE_INVOKE_ALLOWLIST`（超时 30s），由被控端 `dispatch.ts` 拦截执行，**仅限同账号设备**：共享任务访客与供应商分享受邀者一律返回 `CHANNEL_NOT_ALLOWED`。准入复用远程控制三道门（同账号、被控端开启「允许同账号设备控制本机」、发起端未被撤销）。

- **请求**：
  - `{ op: 'open' }`：返回 `{ version: 1, runtimeId, ownerGeneration, domains, managementV1, resourceCpuCores?, runtimeKind?: 'desktop' | 'host' }`。
  - `{ op: 'command', command }`：复用 `settingsWebCommandSchema`（`readBatch` / `update` / `manage`），直接进入既有 `host-settings` 的域版本、幂等 `operationId` 与管理票据链路。`channel` / `desktop` 仅属于 CIS 网页通道，在 Device Link 路径显式拒绝。
- **被控端作用域围栏**：每次操作均绑定当前 `SettingsOwnerStamp`（`dataOwnerId + ownerGeneration`）以及实时 `assertAccessCurrent()`（检查远程控制总开关未关且发起端未被撤销）。账号切换或撤销会立即终止并拒绝后续读写。
- **无界面 Host**：`apps/host/src/device-link.ts` 返回 `domains: []`、`managementV1: false`、`runtimeKind: 'host'`，并开放既有的 `cloud:storage-usage:v1` 磁盘读取；控制端据此仅展示 Host 支持的页签（定时任务、插件与技能、Pi 内核、存储空间）。
- **定时任务页签**：控制端直接复用已进白名单的 `maker:schedule:list` / `maker:schedule:pause` / `maker:schedule:resume` / `maker:schedule:run-now`，无需新增定时任务协议。

## 2. 跨设备自动更新策略与强制检查（`device-link:peer-app-update:v1` 兼容扩展）

在既有 `device-link:peer-app-update:v1`（`packages/device-link/src/peerAppUpdate.ts`）上采用追加可选字段与新 action 的向后兼容方式扩展，不改版本号与帧格式：

- **请求扩展**：
  - `{ action: 'status', forceRefresh?: boolean }`：`forceRefresh: true` 跳过 30s 本地 manifest 缓存，用于更新弹窗的「重新检查」。
  - `{ action: 'set-policy', autoRelaunchOnIdle?: boolean, autoUpdateWindow?: AutoUpdateWindow | null }`：至少携带一个字段；校验 `startHour`（整数 `0..23`）与 `durationHours`（整数 `1..24`），在账号代次有效时写入目标设备的 `auto-update-settings.json` 并重新评估空闲自动重启策略，随后返回最新 `PeerAppUpdateStatus`。
- **响应扩展（全部可选）**：`PeerAppUpdateStatus` 追加 `autoRelaunchOnIdle?`、`autoUpdateWindow?`、`unattendedInstallSupported?`、`canManageAutoUpdate?`、`timeZone?`、`runtimeKind?`、`activeTaskCount?`（非负整数，统计目标设备上当前正在运行的普通与伙伴任务数，更新重启后可通过「继续任务」继续）与 `hasNonResumableBackgroundWork?`（布尔值，标识是否存在会被重启终止的后台 Bash / Ghost 生成 / 定时脚本 / 游离子任务等不可恢复后台工作）。
- **无界面 Host**：`apps/host/src/device-link.ts` 对 `status` 返回 `state: 'unsupported'`、`runtimeKind: 'host'`、`currentVersion`、`unattendedInstallSupported: false`、`canManageAutoUpdate: false`，对 `install` / `set-policy` 返回 `[PEER_APP_UPDATE_UNSUPPORTED]`，控制端更新弹窗据此清晰展示 Host 版本与升级指引。

## 3. 旧端与混用兼容性

- **新控制端 → 旧被控端**：
  - 远程设置：`device-link:remote-settings:v1` 返回 `CHANNEL_NOT_ALLOWED` 时，`deviceLinkClient.ts` 降级为空域列表（仍可打开「定时任务」与既有远程资源页签，不报错崩溃）。
  - 远程更新：`status` 缺少 `canManageAutoUpdate` 时，更新弹窗保留立即更新能力，并在策略区域提示升级目标设备 Cindy 后可远程配置自动更新时段；`status` 缺少 `activeTaskCount` / `hasNonResumableBackgroundWork` 时，回落到既有 `busy` 布尔提示，不报错也不误报 0 个任务。
- **旧控制端 → 新被控端**：新增响应字段均为可选，旧解析器自动忽略，不影响 Agent-Net 既有更新按钮。
- **中转（含自建）**：无新帧类型或能力位变更，官方与自建中转按普通 invoke 透传，`packages/device-link-relay` 无需修改。
