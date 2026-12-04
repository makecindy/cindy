# 跨端双向大文件断点续传与文件剪贴板交接（提案，待维护者确认）

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

同账号的 Desktop ↔ Desktop 与 Mobile ↔ Desktop 之间支持双向大文件分片断点续传，并在远程桌面两端均支持时把剪贴板中的文件引用协商为可续传传输，不再一概返回 `CLIPBOARD_UNSUPPORTED`。

## 1. 通道与动作契约

- **业务通道**：`RESUMABLE_FILE_TRANSFER_CHANNEL = 'device-link:file-transfer:v1'`（登记于 `packages/device-link/src/allowlist.ts` 的 `REMOTE_INVOKE_ALLOWLIST`，单次 invoke 超时覆写 `RESUMABLE_FILE_TRANSFER_TIMEOUT_MS = 120_000`）。
- **分片与限值**（`packages/device-link/src/resumableFileTransfer.ts`）：
  - 默认原始块大小 `RESUMABLE_FILE_CHUNK_BYTES = 256 KiB`（上限 `512 KiB`，下限 `16 KiB`），base64 编码后远低于 relay 单帧上限 `MAX_FRAME_BYTES = 2 MiB`。
  - 协议单文件上限 `10 GiB`，接收端同时按 `statfs` 实时校验可用磁盘空间；并发背压上限 `4` 块 / `2 MiB` 内存缓冲。
  - 超时语义复用 `packages/device-link/src/fileTransferPolicy.ts` 的 `createFileTransferWatchdog`：只按**无进展停滞**放弃，不按整文件总时长放弃。
- **六个核心动作 + 能力探测**：
  - `caps`：返回版本、最大文件体积、块大小范围、支持的冲突策略（`rename` / `reject` / `overwrite`）、方向与 `clipboardHandoff: true`。
  - `init`：按 `direction: 'upload' | 'download'` 创建或按既有 `transferId` 校验续传；上传携带 `fileName`、`size`、`sha256`、`target`、`conflictPolicy`（默认 `rename`）；下载携带 `source`。
  - `chunk`：上传按顺序写入指定 `offset` 的 base64 块（支持可选 `chunkSha256`；对已落盘且字节完全一致的重放块保持幂等）；下载按 `offset` + `length` 读取块并返回 `chunkSha256` 与 `eof`。`isResumableFileTransferChunk` 命中的块走 Agent-Net 后台通道且不进入主机去重缓存。
  - `resume`：查询并刷新当前 `transferId` 在接收端的权威已接收字节偏移 `receivedBytes` 与状态，用于暂停恢复或断链自动续传。
  - `finalize`：上传端完成全量接收后，接收端以 `O_NOFOLLOW` 全文件重算 SHA-256，校验通过后再次以 `realpath` 复核目标目录边界并原子落盘（默认 `rename` 自动编号，不静默覆盖）；校验失败立即拒绝 `FILE_TRANSFER_INTEGRITY` 并清理残片。下载端释放源文件句柄。
  - `cancel`：立即中止传输并删除暂存目录中的 `.part` 与 `.meta.json`。
  - `status`：查询单条或本控制端最近传输列表（上限 64 条）。

## 2. 安全与目录边界

- **严格同账号**：`dispatch.ts` 对 `device-link:file-transfer:v1` 执行 `!isSameAccountController(src)` 硬拦截，**共享任务访客（`shared-task:*`）与供应商分享受邀者（`provider-share:*`）一律返回 `CHANNEL_NOT_ALLOWED`**；撤销控制端或关闭远程控制立即触发 `FILE_TRANSFER_DENIED` 与句柄回收。所有 `transferId` 强绑定发起设备与当前账号归属，跨控制端访问返回 `FILE_TRANSFER_DENIED`。
- **目录与符号链接隔离**：
  - 不接受对端传入任意绝对落地路径。上传目标只允许已通过 `checkRemoteWorkingDir` 校验的任务 `workdir`（可选安全相对子路径）或接收端受管安全收件目录 `inbox` / `clipboard`；下载源只允许已校验 `workdir` 内的普通文件或绑定本控制端与远控租约的不透明剪贴板令牌。
  - 逐级 `lstat` + `realpath` 校验与 `O_NOFOLLOW` 打开，阻断 `..` 路径穿越、Windows 保留设备名及符号链接逃逸；落盘前二次复核目标目录防 TOCTOU。
  - 临时残片仅存于按账号隔离的受管暂存目录（`<userData>/owners/.../resumable-transfers/` 或 Mobile `Paths.cache/resumable-transfers/`），取消立即删除，过期（默认 24 小时）自动回收。

## 3. 文件剪贴板协商交接与旧端降级

- **能力位**：`RemoteDesktopCapabilities` 追加可选布尔字段 `clipboardFiles?: boolean`；`ClipboardContentRequest` 的 `copy` 动作追加可选 `acceptFiles?: boolean`；`RemoteClipboardContent` 追加可选 `files?: RemoteClipboardFileEntry[]`（仅含不透明 UUID `token`、净化后文件名 `name`、字节 `size` 与可选 `mimeType`/`sha256`，**绝不暴露宿主机绝对路径**）。
- **双向兼容**：
  - 新控制端仅在对端声明 `clipboardFiles: true` 时发送 `acceptFiles: true` 或触发本地剪贴板文件上传；连接旧被控端时行为与既有文本/图片同步完全一致，不发送新字段。
  - 旧控制端不会发送 `acceptFiles: true`，新被控端遇到纯文件剪贴板仍按既有语义返回 `CLIPBOARD_UNSUPPORTED`，既有文字/HTML/RTF/URL/PNG 同步零改动。
  - **独立 Remote Daemon 模式降级**：独立 daemon（`apps/remote-daemon/src/remoteDesktopService.ts`）当前在 `RemoteDesktopCapabilities` 中不声明 `clipboardFiles`，因此即使控制端与被控端均已升级，被控端处于独立 daemon 委托模式时，远控文件剪贴板仍按能力位降级，不触发剪贴板文件交接。
  - 剪贴板令牌绑定远控 `lease` 与同账号 `peer`，租约结束、切号或过期立即作废。

## 4. 自建中转同步维护与影响说明

- 本能力全部跑在既有 `invoke` / `invoke-result` 通用业务帧与 `device-link:remote-desktop:v1` 可选字段之上，不新增 relay 帧类型、握手字段或顶层协议能力位；默认单块 `256 KiB`（base64 约 `342 KiB`）远低于中转 `MAX_FRAME_BYTES = 2 MiB`。
- 因此**官方中转与已部署的自建中转（`packages/device-link-relay`）无需修改代码即可透明转发**；仍按规则完整验证 `@cindy/device-link`、`@cindy/device-link-relay` 单测与 `pnpm --filter @cindy/device-link-relay run interop`。

## 5. 发布顺序、Agent 同权与回归入口

- **发布顺序**：增量兼容，无强制同步窗口。两端任意一端先升级均自动按能力位或 `CHANNEL_NOT_ALLOWED` 降级；两端均升级后自动生效。Mobile 侧为纯 JS/TS（复用既有 `expo-file-system` / `expo-document-picker` / `expo-sharing` / `@noble/hashes`），不触发原生冷更。
- **Agent 同权**：`cindy_helper` 新增 `transfer_file_between_devices`（登记于 `devices.file-transfer` 索引），同账号有效，读写边界复用主机同一传输服务与 `workingDir` 校验，写操作（`send` / `receive` / `resume` / `cancel`）经任务权限档位门控。
- **实现与回归**：
  - 协议与客户端状态机：`packages/device-link/src/resumableFileTransfer.ts`、`packages/device-link/src/resumableFileTransferClient.ts`、`packages/device-link/src/__tests__/resumableFileTransfer.test.ts`
  - 主机与桌面/Host 接线：`apps/desktop/src/main/device-link/resumableFileTransferCore.ts`、`apps/desktop/src/main/device-link/resumableFileTransfer.desktop.ts`、`apps/desktop/src/main/device-link/__tests__/resumableFileTransfer.test.ts`
  - 剪贴板交接：`packages/device-link/src/remoteClipboard.ts`、`apps/desktop/src/main/remote-desktop/clipboard.ts`、`apps/desktop/src/main/remote-desktop/__tests__/clipboardTransfer.test.ts`
  - 移动端适配：`apps/mobile/src/device-link/resumableFileTransfer.ts`、`apps/mobile/src/__tests__/resumableFileTransfer.test.ts`
  - Agent 工具与审批门禁：`packages/lizi-mcps/src/xdt-helper/file_transfer.ts`、`packages/lizi-mcps/src/__tests__/lizi_xdtHelperMcpServer.test.ts`、`apps/desktop/src/main/maker-host/__tests__/mcpToolApprovalPolicy.test.ts`
